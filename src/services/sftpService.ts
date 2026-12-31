import { Channel, invoke } from '@tauri-apps/api/core';

export interface RemoteFileItem {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink?: boolean;
  size: string;
  modified_at: number;
  permissions: number;
  owner?: string;
  group?: string;
  /** 是否可编辑（后端 text_detect 判定：文本扩展名 / 常见点文件名 / .env 家族 + ≤5MB） */
  editable?: boolean;
}

export interface TransferProgress {
  task_id: number; // 严格对应 Rust 的 usize
  transferred: string;
  total: string;
  speed_bps: number;
  percent: number;
  is_finished: boolean;
}

export interface TransferHandle {
  taskId: number;
  cancel: () => void;
  done: Promise<void>;
}

/**
 * 读取远程 SFTP 目录列表
 */
export async function listRemoteDirectory(
  sessionId: string,
  path: string,
): Promise<RemoteFileItem[]> {
  return trackSftpOp(sessionId, () =>
    invoke<RemoteFileItem[]>('sftp_list_dir', { sessionId, path }),
  );
}

/**
 * 建立与远程主机的 SFTP 连接句柄
 */
export async function connectSftp(sessionId: string, hostId: number): Promise<void> {
  return trackSftpOp(sessionId, () => invoke<void>('sftp_connect', { sessionId, hostId }));
}

/**
 * 关闭指定会话的 SFTP 连接
 */
export async function closeSftp(sessionId: string): Promise<void> {
  return invoke('sftp_close', { sessionId });
}

/**
 * 共享 SFTP 会话跟踪：后端会话以 `String(hostId)` 为键被 SFTP 面板 Tab、
 * 远程文件选择器、归档编辑器、预览、LiveTail / ServerOps 等复用。
 * 关闭 Tab 时不得直接关掉其他消费方仍在使用的连接——这里统计每个会话的
 * 在途操作数，只有完全空闲时才允许关闭（后端 get_or_connect_sftp 会在
 * 下次调用按数字 hostId 按需重连）。
 */
const sessionInFlightCounts = new Map<string, number>();
/** 关闭请求发出时仍有在途操作：等在途归零后补关（期间若有新操作启动则取消补关） */
const sessionPendingClose = new Set<string>();

function beginSftpOp(sessionIds: string | readonly string[]): () => void {
  const ids = typeof sessionIds === 'string' ? [sessionIds] : sessionIds;
  for (const id of ids) {
    // 有新操作启动说明该会话仍被使用，取消待关闭
    sessionPendingClose.delete(id);
    sessionInFlightCounts.set(id, (sessionInFlightCounts.get(id) ?? 0) + 1);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const id of ids) {
      const next = (sessionInFlightCounts.get(id) ?? 1) - 1;
      if (next > 0) {
        sessionInFlightCounts.set(id, next);
        continue;
      }
      sessionInFlightCounts.delete(id);
      if (sessionPendingClose.delete(id)) {
        void closeSftp(id).catch((err) => {
          console.warn('[SFTP] Failed to close idle backend session:', err);
        });
      }
    }
  };
}

async function trackSftpOp<T>(
  sessionIds: string | readonly string[],
  run: () => Promise<T>,
): Promise<T> {
  const release = beginSftpOp(sessionIds);
  try {
    return await run();
  } finally {
    release();
  }
}

/** 仅在会话无在途操作（无其他持有者）时关闭后端连接；返回是否实际关闭 */
export async function closeSftpIfUnused(sessionId: string): Promise<boolean> {
  if ((sessionInFlightCounts.get(sessionId) ?? 0) > 0) {
    // 仍有操作在途（可能是其他功能使用共享会话）：标记待关闭，等操作全部结束后再关
    sessionPendingClose.add(sessionId);
    return false;
  }
  sessionPendingClose.delete(sessionId);
  await closeSftp(sessionId);
  return true;
}

/**
 * 异步流式下载远程文件到本地磁盘
 * - 二进制数据流在 Rust 后端直接落盘，不经由 IPC 回传前端
 * - 进度通过 Tauri 2.0 Channel 以 100ms 间隔节流上报
 * - `resumeOffset > 0` 时从断点续传（后端会校验本地现存长度后幂等续写）
 */
export async function downloadRemoteFile(
  sessionId: string,
  remotePath: string,
  localPath: string,
  onUpdate: (progress: TransferProgress) => void,
  speedLimitBps = 0,
  resumeOffset = 0,
): Promise<TransferHandle> {
  const taskId = await invoke<number>('sftp_next_task_id');
  const onProgress = new Channel<TransferProgress>();

  onProgress.onmessage = (progress) => {
    onUpdate(progress);
  };

  const cancel = () => {
    void invoke('sftp_cancel_transfer', { taskId });
  };

  const done = trackSftpOp(sessionId, () =>
    invoke<void>('sftp_download_file', {
      sessionId,
      taskId,
      remotePath,
      localPath,
      resumeOffset: resumeOffset > 0 ? resumeOffset : null,
      speedLimitBps: speedLimitBps > 0 ? speedLimitBps : null,
      onProgress,
    }),
  );

  return { taskId, cancel, done };
}

/**
 * 异步流式上传本地文件到远程 SFTP 服务器
 * - 后端写远端同目录临时文件，成功后 rename 原子覆盖
 * - `resumeOffset > 0` 时从远端临时断点续传（失败/取消均保留断点）
 */
export async function uploadLocalFile(
  sessionId: string,
  localPath: string,
  remotePath: string,
  onUpdate: (progress: TransferProgress) => void,
  speedLimitBps = 0,
  resumeOffset = 0,
): Promise<TransferHandle> {
  const taskId = await invoke<number>('sftp_next_task_id');
  const onProgress = new Channel<TransferProgress>();

  onProgress.onmessage = (progress) => {
    onUpdate(progress);
  };

  const cancel = () => {
    void invoke('sftp_cancel_transfer', { taskId });
  };

  const done = trackSftpOp(sessionId, () =>
    invoke<void>('sftp_upload_file', {
      sessionId,
      taskId,
      localPath,
      remotePath,
      resumeOffset: resumeOffset > 0 ? resumeOffset : null,
      speedLimitBps: speedLimitBps > 0 ? speedLimitBps : null,
      onProgress,
    }),
  );

  return { taskId, cancel, done };
}

/**
 * 远端到远端流式复制（同会话 = 同主机复制；不同会话 = 跨主机经本机内存管道中转，不落盘）
 * - Rust 后端 reader→writer 直连两条 SFTP 会话，512KB 块流水线转发（在途 ~6MB 有界）
 * - `resumeOffset > 0` 时从目标端临时断点续传（失败/取消均保留断点）
 */
export async function copyRemoteFile(
  sourceSessionId: string,
  sourceRemotePath: string,
  targetSessionId: string,
  targetRemotePath: string,
  onUpdate: (progress: TransferProgress) => void,
  speedLimitBps = 0,
  resumeOffset = 0,
): Promise<TransferHandle> {
  const taskId = await invoke<number>('sftp_next_task_id');
  const onProgress = new Channel<TransferProgress>();

  onProgress.onmessage = (progress) => {
    onUpdate(progress);
  };

  const cancel = () => {
    void invoke('sftp_cancel_transfer', { taskId });
  };

  const done = trackSftpOp([sourceSessionId, targetSessionId], () =>
    invoke<void>('sftp_copy_file', {
      taskId,
      sourceSessionId,
      sourcePath: sourceRemotePath,
      targetSessionId,
      targetPath: targetRemotePath,
      resumeOffset: resumeOffset > 0 ? resumeOffset : null,
      speedLimitBps: speedLimitBps > 0 ? speedLimitBps : null,
      onProgress,
    }),
  );

  return { taskId, cancel, done };
}

/**
 * 弹出原生文件选择器选择要上传的本地文件（多选；取消返回 null）
 */
export async function pickUploadFiles(): Promise<string[] | null> {
  return invoke<string[] | null>('sftp_pick_upload_files');
}

/**
 * 弹出原生文件保存对话框选择下载目标保存路径
 */
export async function pickDownloadPath(suggestedName: string): Promise<string | null> {
  return invoke<string | null>('sftp_pick_download_path', { suggestedName });
}

/**
 * 弹出原生目录选择器选择批量下载的目标目录（取消返回 null）
 */
export async function pickDownloadDir(): Promise<string | null> {
  return invoke<string | null>('sftp_pick_download_dir');
}

/**
 * 删除远程文件或目录
 */
export async function removeRemoteItem(
  sessionId: string,
  path: string,
  isDir: boolean,
): Promise<void> {
  return trackSftpOp(sessionId, () => invoke<void>('sftp_remove', { sessionId, path, isDir }));
}

/** 目录递归删除的扫描结果（truncated=true 表示触计数上限，显示「N+」） */
export interface TreeScanResult {
  nodeCount: number;
  truncated: boolean;
}

/** Shell 极速删除预览：command 为后端与执行同一函数构造的完整命令串 */
export interface FastRemovePreview {
  command: string;
  timeoutSecs: number;
}

/** 纯 SFTP 递归删除进度事件 */
export interface RemoveProgress {
  taskId: number;
  deleted: number;
  failed: number;
  total: number | null;
  isFinished: boolean;
}

/** 纯 SFTP 递归删除结果 */
export interface RemoveTreeOutcome {
  deleted: number;
  failed: number;
}

/**
 * 扫描目录节点数（含根；上限 2000、超时 8s，超限 truncated=true）——
 * 由前端决定是否走「极速删除」询问流程
 */
export async function scanRemoteTree(sessionId: string, path: string): Promise<TreeScanResult> {
  return trackSftpOp(sessionId, () =>
    invoke<TreeScanResult>('sftp_scan_tree', { sessionId, path }),
  );
}

/**
 * 极速删除预览：取将与执行完全一致的命令串（红字审批框展示用）。
 * 服务器无 POSIX shell（exec_disabled）时抛错——调用方静默转纯 SFTP 路径
 */
export async function previewFastRemove(
  sessionId: string,
  path: string,
  nodeCount: number | null,
): Promise<FastRemovePreview> {
  return trackSftpOp(sessionId, () =>
    invoke<FastRemovePreview>('sftp_preview_fast_remove', {
      sessionId,
      path,
      nodeCount,
    }),
  );
}

/** Shell 极速删除（sh -c 'rm -rf -- "$1"' 形态；失败自动回退由调用方编排） */
export async function removeRemoteFast(
  sessionId: string,
  path: string,
  nodeCount: number | null,
): Promise<void> {
  return trackSftpOp(sessionId, () =>
    invoke<void>('sftp_remove_fast', { sessionId, path, nodeCount }),
  );
}

/**
 * 纯 SFTP 逐文件递归删除（进度 + 可取消）：
 * - taskId 与传输任务同一命名空间，cancelTransfer(taskId) 即取消
 * - 取消后后端返回 Err("CANCELLED:<已删数>")——已删不恢复，如实提示
 */
export async function removeRemoteTree(
  sessionId: string,
  path: string,
  totalHint: number | null,
  onUpdate: (progress: RemoveProgress) => void,
): Promise<TransferHandle> {
  const taskId = await invoke<number>('sftp_next_task_id');
  const onProgress = new Channel<RemoveProgress>();
  onProgress.onmessage = (progress) => {
    onUpdate(progress);
  };
  const cancel = () => {
    void invoke('sftp_cancel_transfer', { taskId });
  };
  const done = trackSftpOp(sessionId, () =>
    invoke<RemoveTreeOutcome>('sftp_remove_tree', {
      sessionId,
      path,
      taskId,
      totalHint,
      onProgress,
    }),
  ).then(() => undefined);
  return { taskId, cancel, done };
}

/**
 * 目录大小（远端 du：SFTP 递归 stat 大目录既慢又费流量；返回字节数）
 */
export async function dirSizeRemote(sessionId: string, path: string): Promise<number> {
  return trackSftpOp(sessionId, () => invoke<number>('sftp_dir_size', { sessionId, path }));
}

/* ── 文件属性（权限 / 属主 / 属组）── */

/** 远端用户/组清单条目（属性弹窗下拉；getent 解析，会话级缓存） */
export interface RemoteIdName {
  id: number;
  name: string;
}

/**
 * 修改权限。mode 为 0o7777 全量（含 SUID/SGID/Sticky 高位）；
 * smart 仅 recursive 时生效（X 符号模式，防裸 -R 抹掉子目录执行位）。
 * 错误为稳定前缀码：EXEC_*（通道不可用）/ PERMISSION / INVALID_ID / REMOTE:<原文>
 */
export async function chmodRemote(
  sessionId: string,
  path: string,
  mode: number,
  recursive: boolean,
  smart: boolean,
): Promise<void> {
  await trackSftpOp(sessionId, () =>
    invoke('sftp_chmod', { sessionId, path, mode, recursive, smart }),
  );
}

/** 修改属主/属组（名字或数字 id 均可，远端 chown 自行解析；null = 不改） */
export async function chownRemote(
  sessionId: string,
  path: string,
  owner: string | null,
  group: string | null,
  recursive: boolean,
): Promise<void> {
  await trackSftpOp(sessionId, () =>
    invoke('sftp_chown', { sessionId, path, owner, group, recursive }),
  );
}

/** 远端用户/组全量清单（下拉提示；exec 被禁的会话 reject EXEC_DISABLED） */
export async function listUsersGroupsRemote(
  sessionId: string,
): Promise<[RemoteIdName[], RemoteIdName[]]> {
  return trackSftpOp(sessionId, () =>
    invoke<[RemoteIdName[], RemoteIdName[]]>('sftp_list_users_groups', { sessionId }),
  );
}

/** 会话的旁路 exec 通道是否可用（属性等 shell 功能的入口门控） */
export async function execAvailableRemote(sessionId: string): Promise<boolean> {
  return trackSftpOp(sessionId, () => invoke<boolean>('sftp_exec_available', { sessionId }));
}



