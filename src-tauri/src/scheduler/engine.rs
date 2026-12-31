//! tokio-cron-scheduler 包装：应用启动时从 DB 加载 enabled 任务注册 Job，
//! CRUD 时动态 add/remove。每个任务的执行在独立 tokio::spawn 里跑
//! （不阻塞调度循环），执行结果写库 + 事件推送前端。

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use tokio::sync::Mutex;
use tokio_cron_scheduler::{Job, JobScheduler};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

use super::{executor, store, ScheduledTask};
use crate::db::DbPool;

/// 任务执行锁池（单实例互斥控制：按 task_id 隔离）
static TASK_EXEC_LOCKS: OnceLock<StdMutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();

pub fn get_task_lock(task_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    let pool = TASK_EXEC_LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
    let mut guard = pool.lock().unwrap();
    guard
        .entry(task_id.to_string())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

pub struct SchedulerEngine {
    scheduler: JobScheduler,
    /// 运行中的 Job UUID 集合（防止重复注册；remove 后清理）
    active_jobs: Arc<Mutex<HashMap<String, Uuid>>>,
    pool: DbPool,
    app: AppHandle,
}

impl SchedulerEngine {
    /// 创建并启动引擎（不加载任务——start_from_db 由调用方在 DB 就绪后触发）
    pub async fn new(pool: DbPool, app: AppHandle) -> Result<Self, String> {
        let scheduler = JobScheduler::new()
            .await
            .map_err(|e| format!("创建调度器失败：{e}"))?;
        scheduler
            .start()
            .await
            .map_err(|e| format!("启动调度器失败：{e}"))?;
        Ok(Self {
            scheduler,
            active_jobs: Arc::new(Mutex::new(HashMap::new())),
            pool,
            app,
        })
    }

    /// 应用启动 / 任务变更后：从 DB 加载全部 enabled 任务注册 Job。
    /// 重复调用安全：先清理 active_jobs 里已有的
    pub async fn load_all(&self) -> Result<(), String> {
        let tasks = store::list_tasks(&self.pool)?;
        // 先移除旧的 Job，避免重载后旧 Job 残留在 scheduler 里继续触发
        let stale_jobs: Vec<Uuid> = {
            let mut active = self.active_jobs.lock().await;
            active.drain().map(|(_, uuid)| uuid).collect()
        };
        for uuid in stale_jobs {
            let _ = self.scheduler.remove(&uuid).await;
        }

        let mut active = self.active_jobs.lock().await;
        for task in tasks.iter().filter(|t| t.enabled) {
            if let Err(e) = self.add_job_inner(&mut active, task).await {
                log::warn!(
                    "[scheduler] 任务 {}（{}）注册失败，跳过：{e}",
                    task.name,
                    task.id
                );
            }
        }
        log::info!("[scheduler] 已加载 {}/{} 个定时任务", active.len(), tasks.len());

        // D5 历史保留策略清理（load_all 后执行一次）
        let _ = store::cleanup_expired_logs(&self.pool);

        // D4 一次性任务（run_at）：到期触发，不用 cron
        self.spawn_run_at_tasks(&tasks);

        // 错失触发补偿（开机/唤醒补跑）
        self.spawn_catchup_tasks(&tasks);

        Ok(())
    }

    /// D4 一次性延时任务：为每个有 run_at 且已到期的任务 spawn 执行
    /// （run_at 在未来的任务等到达后触发；引擎生命周期内有效）
    fn spawn_run_at_tasks(&self, tasks: &[ScheduledTask]) {
        for task in tasks.iter().filter(|t| t.enabled && t.run_at.is_some()) {
            let Some(run_at) = task.run_at else { continue };
            let now = chrono::Utc::now().timestamp();
            let delay = (run_at - now).max(0);
            let pool = self.pool.clone();
            let app = self.app.clone();
            let task_name = task.name.clone();
            let task = task.clone();
            tokio::spawn(async move {
                if delay > 0 {
                    tokio::time::sleep(Duration::from_secs(delay as u64)).await;
                }
                super::engine::run_task_internal(&task, &pool, &app).await;
            });
            log::info!(
                "[scheduler] 一次性任务「{task_name}」将在 {delay}s 后触发"
            );
        }
    }

    /// 错失触发补偿策略：开机/唤醒时检测在休眠期间错过的任务并补跑
    fn spawn_catchup_tasks(&self, tasks: &[ScheduledTask]) {
        let now_ts = chrono::Utc::now().timestamp();
        let mut delay_ms = 1000; // 启动 1s 后开始补跑，给系统初始化留足裕量

        for task in tasks.iter().filter(|t| t.enabled && t.run_at.is_none()) {
            let window = task.catchup_window_hours.unwrap_or(0);
            if window == 0 {
                continue;
            }
            let last_run = task.last_run_at.unwrap_or(task.created_at);
            if let Some(missed_ts) = check_missed_run(&task.cron_expr, last_run, window, now_ts) {
                let pool = self.pool.clone();
                let app = self.app.clone();
                let task = task.clone();
                let task_name = task.name.clone();
                let missed_dt = chrono::DateTime::from_timestamp(missed_ts, 0)
                    .map(|d| d.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M:%S").to_string())
                    .unwrap_or_else(|| missed_ts.to_string());

                log::info!(
                    "[scheduler] 任务「{task_name}」检测到错失触发（原定于 {missed_dt}），将在 {}ms 后执行补跑补偿",
                    delay_ms
                );

                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    super::engine::run_task_internal(&task, &pool, &app).await;
                });

                delay_ms += 1000; // 错开发起，避免瞬时并发
            }
        }
    }

    /// 单条任务注册 Job（CRUD create/update/toggle 后调用）
    pub async fn add_job(&self, _pool: &DbPool, task: &ScheduledTask) -> Result<(), String> {
        let mut active = self.active_jobs.lock().await;
        self.add_job_inner(&mut active, task).await
    }

    async fn add_job_inner(
        &self,
        active: &mut HashMap<String, Uuid>,
        task: &ScheduledTask,
    ) -> Result<(), String> {
        // 已注册的同 id 任务先删（幂等重挂）
        if let Some(old) = active.remove(&task.id) {
            let _ = self.scheduler.remove(&old).await;
        }

        let cron = task.cron_expr.clone();
        let pool = self.pool.clone();
        let app = self.app.clone();
        let task = task.clone();
        let task_for_active = task.id.clone();

        let job = Job::new_async_tz(cron.as_str(), chrono::Local, move |_uuid, _lock| {
            let pool = pool.clone();
            let app = app.clone();
            let task = task.clone();
            Box::pin(async move {
                run_task(&task, &pool, &app, &[]).await;
            })
        })
        .map_err(|e| format!("cron 表达式「{cron}」无效：{e}"))?;

        let job_uuid = job.guid();
        self.scheduler
            .add(job)
            .await
            .map_err(|e| format!("注册调度任务失败：{e}"))?;
        active.insert(task_for_active, job_uuid);
        Ok(())
    }

    /// 删除任务的 Job（CRUD delete / toggle off 后调用；不存在时静默）
    pub async fn remove_job(&self, id: &str) {
        let mut active = self.active_jobs.lock().await;
        if let Some(uuid) = active.remove(id) {
            let _ = self.scheduler.remove(&uuid).await;
        }
    }

    /// 立即执行一次（手动触发；不影响 cron 调度）
    pub async fn run_now(&self, id: &str) -> Result<(), String> {
        let task = store::get_task(&self.pool, id)?;
        let pool = self.pool.clone();
        let app = self.app.clone();
        tokio::spawn(async move {
            run_task(&task, &pool, &app, &[]).await;
        });
        Ok(())
    }
}

/// 任务链最大联动深度（环检测之外的纵深保护）
const MAX_CHAIN_DEPTH: usize = 32;

/// 执行一个任务（pub(crate) 供 spawn_run_at_tasks 调用）
pub(crate) async fn run_task_internal(task: &ScheduledTask, pool: &DbPool, app: &AppHandle) {
    run_task(task, pool, app, &[]).await;
}

/// 执行一个任务并记录结果 + 推送事件 + D1 通知 + D2 重试 + D4 一次性自动停用 + 单实例互斥控制 + 任务链式联动
fn run_task(
    task: &ScheduledTask,
    pool: &DbPool,
    app: &AppHandle,
    chain: &[String],
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    let task = task.clone();
    let pool = pool.clone();
    let app = app.clone();
    // 已执行过的上游任务链（用于跨任务环检测 A→B→A）
    let chain: Vec<String> = chain.to_vec();

    Box::pin(async move {
        let policy = task.concurrency_policy.as_deref().unwrap_or("allow");
        let _lock_guard = match policy {
            "skip" => {
                let lock = get_task_lock(&task.id);
                match lock.try_lock_owned() {
                    Ok(guard) => Some(guard),
                    Err(_) => {
                        let now = chrono::Utc::now().timestamp();
                        let reason = "已跳过：上一轮任务仍在运行中（单实例互斥）";
                        log::warn!(
                            "[scheduler] 任务「{}」（{}）跳过执行：上一轮实例仍在运行中（单实例互斥/skip 策略）",
                            task.name, task.id
                        );
                        let _ = store::record_skipped_run(&pool, &task.id, now, reason);
                        let _ = app.emit("scheduler-task-event", executor::skipped_event(&task, now, reason));
                        return;
                    }
                }
            }
            "queue" => {
                let lock = get_task_lock(&task.id);
                Some(lock.lock_owned().await)
            }
            _ => None,
        };

        let max_retries = task.max_retries.unwrap_or(0);
        let backoff = task.retry_backoff_secs.unwrap_or(30);
        let mut attempt: u32 = 0;
        let final_result;

        loop {
            let started_ts = chrono::Utc::now().timestamp();

            // 推送 started 事件
            let _ = app.emit("scheduler-task-event", executor::started_event(&task, started_ts));

            // 记录 running 状态
            let _ = store::record_run(&pool, &task.id, started_ts, None, None, None, None);

            let result = executor::execute(&task, &pool).await;
            let finished_ts = chrono::Utc::now().timestamp();

            // 更新日志 + 任务状态
            let _ = store::record_run_extra(
                &pool,
                &task.id,
                started_ts,
                finished_ts,
                result.exit_code,
                Some(&result.stdout_tail),
                Some(&result.stderr_tail),
            );

            // 推送 finished 事件
            let _ = app.emit(
                "scheduler-task-event",
                executor::finished_event(&task, started_ts, finished_ts, result.exit_code, &result.stderr_tail),
            );

            let is_failure = result.exit_code != Some(0);
            if !is_failure || attempt >= max_retries {
                final_result = result;
                break;
            }

            // D2 失败重试：等待 backoff 后重跑（最后一次重试的结果为最终结果）
            attempt += 1;
            log::info!(
                "[scheduler] 任务「{}」失败（attempt {}/{}），{}s 后重试",
                task.name, attempt, max_retries, backoff
            );
            tokio::time::sleep(Duration::from_secs(backoff)).await;
        }

        // D1 失败/成功通知
        executor::send_notification(&task, final_result.exit_code, &final_result.stderr_tail, &app).await;

        // D4 一次性任务触发后自动停用
        if task.run_at.is_some() {
            let _ = store::set_enabled(&pool, &task.id, false);
            log::info!("[scheduler] 一次性任务「{}」已执行完毕，自动停用", task.name);
        }

        // ── 任务链式联动（On-Success / On-Failure） ──
        let is_failure = final_result.exit_code != Some(0);
        let next_task_id = if !is_failure {
            task.on_success_task_id.as_deref()
        } else {
            task.on_failure_task_id.as_deref()
        };

        if let Some(next_id) = next_task_id {
            if next_id == task.id
                || chain.iter().any(|id| id == next_id)
                || chain.len() >= MAX_CHAIN_DEPTH
            {
                log::warn!(
                    "[scheduler] 任务「{}」链式联动的下游任务 {} 命中环检测/深度上限（已执行链路 {} 个任务），已忽略",
                    task.name,
                    next_id,
                    chain.len()
                );
            } else {
                match store::get_task(&pool, next_id) {
                    Ok(mut downstream_task) => {
                        log::info!(
                            "[scheduler] 任务「{}」执行完毕（{}），触发下游任务「{}」（{}）",
                            task.name,
                            if is_failure { "失败" } else { "成功" },
                            downstream_task.name,
                            downstream_task.id
                        );

                        // 传递上游上下文环境变量给下游
                        let mut env_map: std::collections::HashMap<String, String> = downstream_task
                            .env_vars
                            .as_deref()
                            .and_then(|s| serde_json::from_str(s).ok())
                            .unwrap_or_default();

                        env_map.insert("VELOTERM_UPSTREAM_TASK_ID".to_string(), task.id.clone());
                        env_map.insert("VELOTERM_UPSTREAM_TASK_NAME".to_string(), task.name.clone());
                        env_map.insert(
                            "VELOTERM_UPSTREAM_EXIT_CODE".to_string(),
                            final_result.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "-1".to_string()),
                        );
                        env_map.insert(
                            "VELOTERM_UPSTREAM_STATUS".to_string(),
                            if is_failure { "failed".to_string() } else { "success".to_string() },
                        );
                        if !final_result.stdout_tail.is_empty() {
                            env_map.insert("VELOTERM_UPSTREAM_STDOUT_TAIL".to_string(), final_result.stdout_tail.clone());
                        }
                        if !final_result.stderr_tail.is_empty() {
                            env_map.insert("VELOTERM_UPSTREAM_STDERR_TAIL".to_string(), final_result.stderr_tail.clone());
                        }

                        if let Ok(json_str) = serde_json::to_string(&env_map) {
                            downstream_task.env_vars = Some(json_str);
                        }

                        let pool_clone = pool.clone();
                        let app_clone = app.clone();
                        let mut next_chain = chain.clone();
                        next_chain.push(task.id.clone());
                        tokio::spawn(async move {
                            run_task(&downstream_task, &pool_clone, &app_clone, &next_chain).await;
                        });
                    }
                    Err(e) => {
                        log::warn!(
                            "[scheduler] 任务「{}」尝试触发下游任务 {next_id} 失败：{e}",
                            task.name
                        );
                    }
                }
            }
        }
    })
}

/// 检测 Cron 任务在关机或休眠期间是否错过了执行
///
/// - `cron_expr`: 标准 cron 表达式（5 字段或 6 字段）
/// - `last_run_at`: 上次触发时间（秒）
/// - `window_hours`: 允许补跑的最大时间窗口（小时；0 表示不补跑；u32::MAX 表示无限制）
/// - `now_ts`: 当前系统时间（秒）
///
/// 返回 `Some(missed_ts)` 表示在 `(last_run_at, now_ts)` 区间内原本应触发但错过的执行时间戳
pub fn check_missed_run(
    cron_expr: &str,
    last_run_at: i64,
    window_hours: u32,
    now_ts: i64,
) -> Option<i64> {
    if window_hours == 0 || last_run_at >= now_ts {
        return None;
    }

    let window_seconds = if window_hours == u32::MAX {
        i64::MAX
    } else {
        window_hours as i64 * 3600
    };
    let window_start = now_ts.saturating_sub(window_seconds);
    let start_ts = last_run_at.max(window_start);

    // 标准化 5 字段为带 0 秒位的 6 字段
    let expr = if cron_expr.split_whitespace().count() == 5 {
        format!("0 {}", cron_expr.trim())
    } else {
        cron_expr.trim().to_string()
    };

    use croner::parser::CronParser;
    let schedule = CronParser::builder()
        .seconds(croner::parser::Seconds::Required)
        .dom_and_dow(true)
        .build()
        .parse(&expr)
        .ok()?;

    let cursor_dt = chrono::DateTime::from_timestamp(start_ts, 0)?
        .with_timezone(&chrono::Local);

    if let Ok(next) = schedule.find_next_occurrence(&cursor_dt, false) {
        let missed_ts = next.timestamp();
        if missed_ts > last_run_at && missed_ts < now_ts {
            return Some(missed_ts);
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_check_missed_run_detection() {
        // 每小时整点触发
        let cron = "0 * * * *";
        let now = 1700000000; // 假设当前时间
        let last_run = now - 7200; // 2 小时前执行过

        // 窗口为 0：不补偿
        assert_eq!(check_missed_run(cron, last_run, 0, now), None);

        // 窗口为 1 小时：2 小时前的错失超出了 1 小时窗口，但窗口内的下一次触发仍可被捕获
        let missed = check_missed_run(cron, last_run, 3, now);
        assert!(missed.is_some());
        let missed_ts = missed.unwrap();
        assert!(missed_ts > last_run);
        assert!(missed_ts < now);

        // 如果 last_run 就是现在或未来，则没有错失
        assert_eq!(check_missed_run(cron, now, 24, now), None);
    }
}
