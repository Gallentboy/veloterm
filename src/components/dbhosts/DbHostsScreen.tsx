/**
 * 数据库主机管理页（ZkHostsScreen 同型）：连接库列表 + 表单 Modal（引擎/
 * 主机/凭证/SSL/环境级别/只读）+ 测试连接 + 复制/删除。行内「连接」经
 * onConnectConnection 派发 window 事件跳数据库工作台页自动开 tab。
 * 页头另有「Oracle 客户端」设置弹层：Oracle 引擎运行期 dlopen Instant
 * Client，用户可指定库目录（进程级一次初始化，改目录需重启生效）。
 * SQLite 引擎表单以数据库文件路径 + 加密方式（SQLCipher）取代主机/端口/SSL。
 * SSH 隧道（P1）未接入。
 */

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  CircleCheck,
  CircleX,
  Cylinder,
  Database,
  FolderOpen,
  Landmark,
  Pencil,
  Play,
  Plug,
  Plus,
  Trash2,
  Waves,
  Zap,
} from 'lucide-react';
import type { ComponentType } from 'react';

import {
  MysqlBrandIcon,
  PostgresqlBrandIcon,
  RedisBrandIcon,
  SqliteBrandIcon,
} from '@/components/dbhosts/engineIcons';

import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { SelectMenu } from '@/components/ui/SelectMenu';
import { Spinner } from '@/components/ui/spinner';
import { FormField, PasswordInput, TextInput } from '@/components/hosts/formFields';import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { useAnchoredPanel } from '@/hooks/useAnchoredPanel';
import { useDismissOnOutsidePointer } from '@/hooks/useDismissOnOutsidePointer';
import {
  dbConnectionDelete,
  dbConnectionList,
  dbConnectionSave,
  dbConnectionTest,
  dbListDatabasesForRecord,
  dbOdbcDataSources,
  dbOdbcDrivers,
  sqliteFilePick,
  type DbConnectionRecord,
  type DbConnectionTestResult,
  type DbEngineKind,
  type OdbcExtraOptions,
  type RedisExtraOptions,
  type SqliteEncryptionMode,
} from '@/services/dbConnectionsService';
import { cn } from '@/lib/utils';

const ENGINE_DEFAULT_PORTS: Record<DbEngineKind, number> = {
  mysql: 3306,
  postgres: 5432,
  oracle: 1521,
  redis: 6379,
  oceanbase: 2881,
  sqlite: 0,
  dameng: 5236,
  odbc: 0,
};

// 引擎名均为产品名（英文界面也保留原厂名），不走 i18n；达梦按产品代号显示 DM8
const ENGINE_LABELS: Record<DbEngineKind, string> = {
  mysql: 'MySQL',
  postgres: 'PostgreSQL',
  oracle: 'Oracle',
  redis: 'Redis',
  oceanbase: 'OceanBase',
  sqlite: 'SQLite',
  dameng: 'DM8',
  odbc: 'ODBC',
};

/** 各引擎的辨识图标：MySQL/PG/Redis/SQLite 用 simple-icons 的品牌官方
 *  logo（CC0，见 engineIcons.tsx）；Oracle/OceanBase/达梦 simple-icons
 *  未收录，取 lucide 意象代形（圆柱=Oracle 筒仓、海浪=OceanBase、
 *  殿堂柱式=达梦）。选择器与列表行共用（组件签名与 lucide 同构，
 *  只要求 className） */
const ENGINE_ICONS: Record<DbEngineKind, ComponentType<{ className?: string }>> = {
  mysql: MysqlBrandIcon,
  postgres: PostgresqlBrandIcon,
  oracle: Cylinder,
  redis: RedisBrandIcon,
  oceanbase: Waves,
  sqlite: SqliteBrandIcon,
  dameng: Landmark,
  odbc: Plug,
};

/** 各引擎的图标着色（终端色板，每引擎一色互不重复） */
const ENGINE_COLORS: Record<DbEngineKind, string> = {
  mysql: 'text-terminal-cyan',
  postgres: 'text-terminal-blue',
  oracle: 'text-terminal-red',
  redis: 'text-terminal-green',
  oceanbase: 'text-terminal-magenta',
  sqlite: 'text-terminal-yellow',
  dameng: 'text-terminal-white',
  odbc: 'text-terminal-black',
};

/** 连接条目的引擎显示名：OceanBase 附带租户模式后缀（如「OceanBase · Oracle 模式」） */
function engineDisplayLabel(
  record: Pick<DbConnectionRecord, 'engine' | 'mode'>,
  t: (key: string) => string,
): string {
  if (record.engine === 'oceanbase' && record.mode) {
    return `${ENGINE_LABELS.oceanbase} · ${t(
      record.mode === 'oracle' ? 'dbHosts.obModeOracle' : 'dbHosts.obModeMysql',
    )}`;
  }
  return ENGINE_LABELS[record.engine];
}

/** SQLite 加密方式（sqlcipher-raw 的 password 填 64 位十六进制原始密钥） */
const SQLITE_ENCRYPTION_MODES: Array<{ value: SqliteEncryptionMode; labelKey: string }> = [
  { value: 'none', labelKey: 'dbHosts.encryption_none' },
  { value: 'sqlcipher4', labelKey: 'dbHosts.encryption_sqlcipher4' },
  { value: 'sqlcipher3', labelKey: 'dbHosts.encryption_sqlcipher3' },
  { value: 'sqlcipher2', labelKey: 'dbHosts.encryption_sqlcipher2' },
  { value: 'sqlcipher-raw', labelKey: 'dbHosts.encryption_sqlcipher_raw' },
];

const SSL_MODES: Array<{ value: DbConnectionRecord['sslMode']; labelKey: string }> = [
  { value: 'disable', labelKey: 'dbHosts.ssl_disable' },
  { value: 'prefer', labelKey: 'dbHosts.ssl_prefer' },
  { value: 'require', labelKey: 'dbHosts.ssl_require' },
  { value: 'verify-full', labelKey: 'dbHosts.ssl_verify_full' },
];

const ENV_LEVELS = ['dev', 'test', 'staging', 'prod'] as const;

export function DbHostsScreen({
  onConnectConnection,
}: {
  onConnectConnection: (record: DbConnectionRecord) => void;
}) {
  const { t } = useTranslation();
  const [records, setRecords] = useState<DbConnectionRecord[]>([]);
  const [editing, setEditing] = useState<DbConnectionRecord | null>(null);
  const [deleting, setDeleting] = useState<DbConnectionRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    try {
      setRecords(await dbConnectionList());
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const handleDelete = async () => {
    if (!deleting) return;
    try {
      await dbConnectionDelete(deleting.id);
      setDeleting(null);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  const newRecord = (): DbConnectionRecord => ({
    id: 0,
    name: '',
    engine: 'mysql',
    mode: null,
    host: '',
    port: 3306,
    database: null,
    serviceName: null,
    dbPath: null,
    extraOptions: null,
    encryptionMode: 'none',
    compatibleMode: null,
    username: null,
    password: null,
    sslMode: 'disable',
    sshHostId: null,
    envLevel: 'dev',
    readonly: true,
    color: null,
    createdAt: 0,
    updatedAt: 0,
  });

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between border-b border-border/50 px-4 py-2">
        <span className="text-ui-sm text-foreground-subtle select-none">
          {t('dbHosts.summary', { total: records.length })}
        </span>
        <div className="flex items-center gap-1.5">
          <Button size="lg" className="h-7 px-3 text-ui-xs" onClick={() => setEditing(newRecord())}>
            <Plus className="size-3.5" />
            {t('dbHosts.newConnection')}
          </Button>
        </div>
      </div>

      {error ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/20 bg-destructive/10 px-4 py-1.5 text-ui-xs text-destructive">
          <span className="min-w-0 flex-1 truncate">{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="opacity-70 hover:opacity-100"
          >
            ✕
          </button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-3">
        {loading ? (
          <span className="text-ui-sm text-foreground-subtlest">{t('dbHosts.loading')}</span>
        ) : records.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 select-none">
            <span className="text-ui-sm text-foreground-subtlest">{t('dbHosts.empty')}</span>
            <Button variant="outline" size="lg" onClick={() => setEditing(newRecord())}>
              {t('dbHosts.newConnection')}
            </Button>
          </div>
        ) : (
          records.map((record) => (
            <div
              key={record.id}
              className="group flex items-center gap-3 rounded-lg border border-border px-3 py-2 transition-colors hover:border-border-hover"
            >
              {(() => {
                const EngineIcon = ENGINE_ICONS[record.engine];
                return (
                  <EngineIcon
                    className={cn('size-4 shrink-0', ENGINE_COLORS[record.engine])}
                  />
                );
              })()}
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-center gap-1.5 truncate text-ui-sm font-medium text-foreground">
                  {record.name}
                  {record.envLevel === 'prod' || record.envLevel === 'staging' ? (
                    <span
                      className={cn(
                        'rounded px-1 py-px font-mono text-[9px] font-semibold uppercase',
                        record.envLevel === 'prod'
                          ? 'bg-destructive/15 text-destructive'
                          : 'bg-amber-500/15 text-amber-500',
                      )}
                    >
                      {record.envLevel}
                    </span>
                  ) : null}
                  {record.readonly ? (
                    <span className="rounded bg-surface px-1 py-px font-mono text-[9px] text-foreground-subtle uppercase">
                      {t('dbHosts.readonlyBadge')}
                    </span>
                  ) : null}
                  {/* 达梦的兼容模式决定客户端 SQL 方言，列表里值得一眼可见 */}
                  {record.engine === 'dameng' ? (
                    <span className="rounded bg-surface px-1 py-px font-mono text-[9px] text-foreground-subtle uppercase">
                      {record.compatibleMode === 'mysql'
                        ? t('dbHosts.compatBadgeMysql')
                        : t('dbHosts.compatBadgeOracle')}
                    </span>
                  ) : null}
                </span>
                <span className="truncate font-mono text-ui-xs text-foreground-subtle">
                  {record.engine === 'sqlite'
                    ? `${ENGINE_LABELS[record.engine]} · ${record.dbPath ?? ':memory:'}`
                    : `${engineDisplayLabel(record, t)} · ${record.host}:${record.port}${
                        record.database ? `/${record.database}` : ''
                      } · ${t(`dbHosts.ssl_${record.sslMode.replace('-', '_')}`)}`}
                </span>
              </div>
              <span className="flex shrink-0 items-center gap-0.5">
                <ControlHintTooltip title={t('dbHosts.connect')} side="bottom">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 rounded-lg text-foreground-subtle hover:text-primary"
                    onClick={() => onConnectConnection(record)}
                  >
                    <Play className="size-3.5" />
                  </Button>
                </ControlHintTooltip>
                <ControlHintTooltip title={t('common.edit')} side="bottom">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 rounded-lg text-foreground-subtle hover:text-foreground"
                    onClick={() => setEditing(record)}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                </ControlHintTooltip>
                <ControlHintTooltip title={t('common.delete')} side="bottom">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 rounded-lg text-foreground-subtle hover:text-destructive"
                    onClick={() => setDeleting(record)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </ControlHintTooltip>
              </span>
            </div>
          ))
        )}
      </div>

      {editing ? (
        <DbConnectionFormDialog
          node={editing.id > 0 ? editing : null}
          onSaved={() => {
            setEditing(null);
            void refresh();
          }}
          onClose={() => setEditing(null)}
        />
      ) : null}

      {deleting ? (
        <Modal
          title={t('dbHosts.deleteTitle')}
          onClose={() => setDeleting(null)}
          className="w-[420px]"
          footer={
            <>
              <Button
                variant="ghost"
                size="lg"
                className="h-8 px-3 text-ui-base"
                onClick={() => setDeleting(null)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                variant="destructive"
                size="lg"
                className="h-8 px-3 text-ui-base"
                onClick={() => void handleDelete()}
              >
                {t('common.delete')}
              </Button>
            </>
          }
        >
          <p className="text-ui-sm text-foreground">
            {t('dbHosts.deleteConfirm', { name: deleting.name })}
          </p>
        </Modal>
      ) : null}
    </div>
  );
}

/** 数据库字段：手输 + 右侧下拉按钮（用表单当前参数临时建连拉库清单，portal
 * 弹层选择回填；编辑态密码留空时后端自动从库补）——库清单选择器。 */
function DatabasePickerField({
  value,
  onChange,
  canLoad,
  buildRecord,
  connectionId,
  placeholder,
  pickLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  canLoad: boolean;
  buildRecord: () => DbConnectionRecord;
  connectionId: number | undefined;
  /** 输入占位 / 选择按钮 title（按引擎文案） */
  placeholder?: string;
  pickLabel?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [databases, setDatabases] = useState<string[]>([]);
  const { anchorRef, panelRef, position, measure } = useAnchoredPanel(open);
  useDismissOnOutsidePointer(open, [anchorRef, panelRef], () => setOpen(false));

  const load = async () => {
    if (loading || !canLoad) return;
    setLoading(true);
    setError(null);
    try {
      const list = await dbListDatabasesForRecord(buildRecord(), connectionId);
      setDatabases(list);
      if (list.length === 0) {
        setError(t('dbHosts.noDatabases'));
        return;
      }
      // 先量锚点再开面板（AnchoredPanel 按钮锚 + 视口夹取）
      measure();
      setOpen(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div ref={anchorRef} className="flex gap-1.5">
        <TextInput
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder ?? t('dbHosts.databasePlaceholder')}
          className="font-mono"
        />
        <ControlHintTooltip title={pickLabel ?? t('dbHosts.pickDatabase')} side="top">
          <Button
            variant="outline"
            size="icon-sm"
            className="size-8 shrink-0 rounded-md"
            disabled={!canLoad || loading}
            onClick={() => void load()}
            aria-label={pickLabel ?? t('dbHosts.pickDatabase')}
          >
            {loading ? (
              <Spinner className="size-3.5" />
            ) : (
              <Database className="size-3.5" />
            )}
          </Button>
        </ControlHintTooltip>
      </div>
      {error ? (
        <span className="break-all text-ui-xs text-destructive">{error}</span>
      ) : null}
      {open && position
        ? createPortal(
            <div
              ref={panelRef}
              role="listbox"
              style={{ position: 'fixed', top: position.top, left: position.left }}
              className="z-[110] max-h-64 min-w-44 overflow-y-auto rounded-lg border border-border bg-menu p-1 shadow-lg scrollbar-slim"
            >
              {databases.map((db) => (
                <button
                  key={db}
                  type="button"
                  role="option"
                  aria-selected={db === value}
                  onClick={() => {
                    onChange(db);
                    setOpen(false);
                  }}
                  className={cn(
                    'flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left font-mono text-ui-xs transition-colors',
                    db === value
                      ? 'bg-selected font-semibold text-foreground'
                      : 'text-foreground-subtle hover:bg-menu-hover hover:text-foreground',
                  )}
                >
                  <Database className="size-3 shrink-0 text-terminal-cyan" />
                  <span className="min-w-0 flex-1 truncate">{db}</span>
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

/** 解析记录的 ODBC extraOptions（engine 非 odbc / JSON 非法 → DSN 默认） */
function parseOdbcExtra(node: DbConnectionRecord | null): OdbcExtraOptions {
  if (node?.engine !== 'odbc' || !node.extraOptions) return { connectionType: 'dsn' };
  try {
    const parsed = JSON.parse(node.extraOptions) as Partial<OdbcExtraOptions>;
    const connectionType =
      parsed.connectionType === 'driver' || parsed.connectionType === 'raw'
        ? parsed.connectionType
        : 'dsn';
    return {
      connectionType,
      dsn: typeof parsed.dsn === 'string' ? parsed.dsn : undefined,
      driver: typeof parsed.driver === 'string' ? parsed.driver : undefined,
      connectionString:
        typeof parsed.connectionString === 'string' ? parsed.connectionString : undefined,
    };
  } catch {
    return { connectionType: 'dsn' };
  }
}

/** 解析记录的 Redis extraOptions（engine 非 redis / JSON 非法 → 单机默认） */
function parseRedisExtra(node: DbConnectionRecord | null): RedisExtraOptions {
  if (node?.engine !== 'redis' || !node.extraOptions) return { topology: 'single' };
  try {
    const parsed = JSON.parse(node.extraOptions) as Partial<RedisExtraOptions>;
    return {
      topology:
        parsed.topology === 'cluster' || parsed.topology === 'sentinel'
          ? parsed.topology
          : 'single',
      nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
      masterName: typeof parsed.masterName === 'string' ? parsed.masterName : undefined,
      clientCertPath:
        typeof parsed.clientCertPath === 'string' ? parsed.clientCertPath : undefined,
      clientKeyPath: typeof parsed.clientKeyPath === 'string' ? parsed.clientKeyPath : undefined,
    };
  } catch {
    return { topology: 'single' };
  }
}

function DbConnectionFormDialog({
  node,
  onSaved,
  onClose,
}: {
  node: DbConnectionRecord | null;
  onSaved: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(node?.name ?? '');
  const [engine, setEngine] = useState<DbEngineKind>(node?.engine ?? 'mysql');
  // OceanBase 专有：租户模式（MySQL / Oracle 二选一）；非 oceanbase 引擎恒 null
  const [mode, setMode] = useState<string | null>(
    node?.engine === 'oceanbase' ? (node.mode === 'oracle' ? 'oracle' : 'mysql') : null,
  );
  const [host, setHost] = useState(node?.host ?? '');
  const [port, setPort] = useState(String(node?.port ?? 3306));
  const [database, setDatabase] = useState(node?.database ?? '');
  const [serviceName, setServiceName] = useState(node?.serviceName ?? '');
  // SQLite：文件路径（留空 = 内存库）+ 加密方式
  const [dbPath, setDbPath] = useState(node?.dbPath ?? '');
  const [encryptionMode, setEncryptionMode] = useState<SqliteEncryptionMode>(
    node?.encryptionMode ?? 'none',
  );
  // 达梦兼容模式：空/未知一律回显 oracle（与后端 dameng_dialect 的默认一致）
  const [compatibleMode, setCompatibleMode] = useState<'oracle' | 'mysql'>(
    node?.compatibleMode === 'mysql' ? 'mysql' : 'oracle',
  );
  const [username, setUsername] = useState(node?.username ?? '');
  // 回显已存密码（默认掩码，点眼睛可查看明文——PasswordInput 自带切换）；
  // 用户不动它保存即原值写回；主动清空保存则保留库中旧值（后端 None=保留语义）
  const [password, setPassword] = useState(node?.password ?? '');
  const [sslMode, setSslMode] = useState<DbConnectionRecord['sslMode']>(node?.sslMode ?? 'disable');
  const [envLevel, setEnvLevel] = useState(node?.envLevel ?? 'dev');
  const [readonly, setReadonly] = useState(node?.readonly ?? true);
  // Redis：拓扑与扩展配置（extra_options JSON 持久化；集群/哨兵节点、
  // 哨兵 master 名、mTLS 证书路径）
  const redisExtraInitial = parseRedisExtra(node);
  const [redisTopology, setRedisTopology] = useState(redisExtraInitial.topology);
  const [redisNodes, setRedisNodes] = useState((redisExtraInitial.nodes ?? []).join('\n'));
  const [redisMasterName, setRedisMasterName] = useState(redisExtraInitial.masterName ?? '');
  const [redisCertPath, setRedisCertPath] = useState(redisExtraInitial.clientCertPath ?? '');
  const [redisKeyPath, setRedisKeyPath] = useState(redisExtraInitial.clientKeyPath ?? '');
  // ODBC：连接方式三态与扩展配置（extra_options JSON 持久化）；驱动/DSN
  // 清单在引擎切到 ODBC 时懒拉（管理器缺失时拿到带安装指引的错误文案）
  const odbcExtraInitial = parseOdbcExtra(node);
  const [odbcConnType, setOdbcConnType] = useState<'dsn' | 'driver' | 'raw'>(
    odbcExtraInitial.connectionType,
  );
  const [odbcDsn, setOdbcDsn] = useState(odbcExtraInitial.dsn ?? '');
  const [odbcDriver, setOdbcDriver] = useState(odbcExtraInitial.driver ?? '');
  const [odbcRaw, setOdbcRaw] = useState(odbcExtraInitial.connectionString ?? '');
  const [odbcDrivers, setOdbcDrivers] = useState<string[]>([]);
  const [odbcDataSources, setOdbcDataSources] = useState<string[]>([]);
  const [odbcListError, setOdbcListError] = useState<string | null>(null);
  useEffect(() => {
    if (engine !== 'odbc') return;
    let cancelled = false;
    setOdbcListError(null);
    Promise.all([dbOdbcDrivers(), dbOdbcDataSources()])
      .then(([drivers, sources]) => {
        if (cancelled) return;
        setOdbcDrivers(drivers);
        setOdbcDataSources(sources);
      })
      .catch((e) => {
        if (cancelled) return;
        setOdbcDrivers([]);
        setOdbcDataSources([]);
        setOdbcListError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [engine]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<DbConnectionTestResult | null>(null);
  const savingRef = useRef(false);

  const dbLabel =
    engine === 'mysql'
      ? t('dbHosts.databaseLabelMysql')
      : engine === 'postgres'
        ? t('dbHosts.databaseLabelPg')
        : engine === 'redis'
          ? t('dbHosts.databaseLabelRedis')
          : engine === 'oracle'
            ? t('dbHosts.databaseLabelOracle')
            : engine === 'dameng'
              ? t('dbHosts.databaseLabelDameng')
              : mode === 'oracle'
                ? t('dbHosts.databaseLabelObOracle')
                : t('dbHosts.databaseLabelObMysql');

  // Oracle / OB Oracle 租户模式按 Oracle 语义展示 database 字段（初始 Schema）
  const isOracleSemantics = engine === 'oracle' || (engine === 'oceanbase' && mode === 'oracle');
  // OB Oracle 租户模式后端 P0 仅支持非加密连接（disable）
  const obOracleTlsLocked = engine === 'oceanbase' && mode === 'oracle';

  const isSqlite = engine === 'sqlite';
  // 不支持 TLS 的引擎：SQLite 无网络链路、Oracle（含 OB Oracle 租户模式）
  // 的纯 Rust 驱动未实现 TCPS、达梦驱动无 TLS 链路、ODBC 的加密由
  // DSN/驱动自带配置决定。SSL 选项整体隐藏，保存时强制归一为 disable——
  // 不让用户选出一个后端会静默忽略的档位。
  const tlsUnsupported = isSqlite || isOracleSemantics || engine === 'dameng' || engine === 'odbc';
  // Redis 拓扑扩展校验：集群/哨兵至少一个节点、哨兵必填 master 名、
  // mTLS 证书与私钥成对（两者只填其一直接拒保存）
  const redisNodeLines = redisNodes
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const redisExtraOk =
    engine !== 'redis' ||
    (redisTopology === 'single' || redisNodeLines.length > 0) &&
      (redisTopology !== 'sentinel' || redisMasterName.trim().length > 0) &&
      (redisCertPath.trim().length === 0) === (redisKeyPath.trim().length === 0);

  // ODBC 连接方式校验：DSN 需填数据源名、驱动直连需驱动 + 主机、
  // 自定义连接串需非空
  const odbcExtraOk =
    engine !== 'odbc' ||
    (odbcConnType === 'dsn'
      ? odbcDsn.trim().length > 0
      : odbcConnType === 'driver'
        ? odbcDriver.trim().length > 0 && host.trim().length > 0
        : odbcRaw.trim().length > 0);

  // SQLite 原始密钥必须 64 位十六进制（前端先挡一层，后端仍会校验）
  const rawKeyOk =
    encryptionMode !== 'sqlcipher-raw' || /^[0-9a-fA-F]{64}$/.test(password.trim());
  // 编辑态留空 = 保留库中旧口令（后端 fill_password_from_store 会补）——
  // 但前提是旧记录本来就有口令（旧记录不加密时库里没有口令可保留，
  // 改成加密后必须重新填，否则保存成功、连接时才报「需要提供口令」）
  const hasStoredKey = node != null && node.encryptionMode !== 'none';
  const sqlitePasswordOk =
    encryptionMode === 'none' || password.length > 0 || (hasStoredKey && password.length === 0);

  // Oracle：服务名必填（连库必需）；database 降为可选的初始 schema。
  // SQLite 无主机/端口概念（dbPath 留空 = 内存库），校验走口令分支。
  const canSave =
    !saving &&
    name.trim().length > 0 &&
    redisExtraOk &&
    odbcExtraOk &&
    (isSqlite
      ? rawKeyOk && sqlitePasswordOk
      : // Redis 集群/哨兵拓扑的地址在节点列表里，host 可留空；单机仍需 host；
        // ODBC 仅驱动直连要 host（DSN/连接串自带地址）
        (engine === 'redis' && redisTopology !== 'single'
          ? redisNodeLines.length > 0
          : engine === 'odbc'
            ? odbcConnType !== 'driver' || host.trim().length > 0
            : host.trim().length > 0) && (engine !== 'oracle' || serviceName.trim().length > 0));

  // 测试连接：SQLite 允许内存库（不加密时 dbPath 可留空）；ODBC 按连接
  // 方式的完整性判定；其余引擎仍需主机
  const canTest = isSqlite
    ? dbPath.trim().length > 0 || encryptionMode === 'none'
    : engine === 'redis' && redisTopology !== 'single'
      ? redisNodeLines.length > 0
      : engine === 'odbc'
        ? odbcExtraOk
        : host.trim().length > 0;

  const buildRecord = (): DbConnectionRecord => ({
    id: node?.id ?? 0,
    name: name.trim(),
    engine,
    mode: engine === 'oceanbase' ? (mode === 'oracle' ? 'oracle' : 'mysql') : null,
    host: isSqlite ? '' : host.trim(),
    port: isSqlite ? 0 : Number.parseInt(port, 10) || ENGINE_DEFAULT_PORTS[engine],
    database: isSqlite || engine === 'odbc' ? null : database.trim() || null,
    serviceName: engine === 'oracle' ? serviceName.trim() || null : null,
    dbPath: isSqlite ? dbPath.trim() || null : null,
    encryptionMode: isSqlite ? encryptionMode : 'none',
    // 仅达梦有意义；其余引擎写 null（后端忽略该列）
    compatibleMode: engine === 'dameng' ? compatibleMode : null,
    // Redis：拓扑/节点/哨兵 master/mTLS 证书路径（JSON 文本）；证书路径
    // 仅 TLS 档位下携带（disable + 证书是配置矛盾，后端直接报错）。
    // OB Oracle 不再写 driver 字段——后端固定走纯 Rust 驱动（libobclient
    // 路径代码保留但不在分派路径上）
    extraOptions:
      engine === 'redis'
        ? JSON.stringify({
            topology: redisTopology,
            nodes: redisNodeLines,
            ...(redisTopology === 'sentinel' ? { masterName: redisMasterName.trim() } : {}),
            ...(sslMode !== 'disable' && redisCertPath.trim() && redisKeyPath.trim()
              ? { clientCertPath: redisCertPath.trim(), clientKeyPath: redisKeyPath.trim() }
              : {}),
          })
        : engine === 'odbc'
          ? JSON.stringify({
              connectionType: odbcConnType,
              ...(odbcConnType === 'dsn' ? { dsn: odbcDsn.trim() } : {}),
              ...(odbcConnType === 'driver' ? { driver: odbcDriver.trim() } : {}),
              ...(odbcConnType === 'raw' ? { connectionString: odbcRaw.trim() } : {}),
            })
          : null,
    username: isSqlite ? null : username.trim() || null,
    // 留空 = 更新时保留旧值（后端语义）；新建时空值即无密码。
    // 例外：SQLite 从加密改回不加密时必须显式清空——否则库里残留的旧口令
    // 会被带去打开明文库，SQLCipher 直接报 NOTADB（「口令错误或不是加密数据库」）
    password:
      isSqlite && encryptionMode === 'none'
        ? node != null
          ? ''
          : null
        : password.length > 0 || node == null
          ? password || null
          : null,
    // SQLite 无 TLS、Oracle/OB Oracle 的纯 Rust 驱动未实现 TCPS、达梦驱动
    // 无 TLS 链路——三者强制归一 disable
    sslMode: tlsUnsupported ? 'disable' : sslMode,
    sshHostId: null,
    envLevel,
    readonly,
    color: null,
    createdAt: 0,
    updatedAt: 0,
  });

  /** 切换 OB 租户模式：端口仍是任一引擎默认值（用户未自定义）时归位 2881；
   * Oracle 租户模式后端 P0 仅支持 disable，切入即强制回落 */
  const switchObMode = (next: 'mysql' | 'oracle') => {
    if (mode === next) return;
    setMode(next);
    const portNum = Number.parseInt(port, 10);
    if (Object.values(ENGINE_DEFAULT_PORTS).includes(portNum)) {
      setPort(String(ENGINE_DEFAULT_PORTS.oceanbase));
    }
    if (next === 'oracle') setSslMode('disable');
  };

  const handleTest = async () => {
    if (!canTest || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      // 编辑态密码被清空时传 connection_id：后端从库里补上已存密码再测，
      // 测试结果永远反映真实保存状态
      setTestResult(await dbConnectionTest(buildRecord(), node?.id));
    } catch (e) {
      setTestResult({
        ok: false,
        elapsedMs: 0,
        serverVersion: null,
        message: String(e),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (!canSave || savingRef.current) return;
    setSaving(true);
    savingRef.current = true;
    try {
      await dbConnectionSave(buildRecord());
      onSaved();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
      savingRef.current = false;
    }
  };

  return (
    <Modal
      title={node ? t('dbHosts.editTitle', { name: node.name }) : t('dbHosts.newTitle')}
      onClose={onClose}
      // 遮罩与居中都相对右侧主内容区（AppShell 的 <main>，已挂 relative）而非
      // 视口——左侧栏展开/折叠不影响弹框位置；窄窗下限 520px 保证表单不挤爆，
      // 超宽屏上限 1080px 避免表单行被拉得过长；Modal 基座 max-w-full 兜底
      containerSelector="main"
      className="w-2/3 min-w-[520px] max-w-[1080px]"
      footer={
        <>
          <Button
            variant="outline"
            size="lg"
            className="h-8 px-3 text-ui-base"
            disabled={!canTest || testing}
            onClick={() => void handleTest()}
          >
            {testing ? (
              <Spinner className="size-3.5" />
            ) : (
              <Zap className="size-3.5" />
            )}
            {t('dbHosts.testConnection')}
          </Button>
          <div className="flex-1" />
          <Button variant="ghost" size="lg" className="h-8 px-3 text-ui-base" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="lg"
            className="h-8 px-4 text-ui-base"
            disabled={!canSave}
            onClick={() => void handleSave()}
          >
            {t('common.save')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5">
        <FormField label={t('dbHosts.nameLabel')}>
          <TextInput
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('dbHosts.namePlaceholder')}
            autoFocus
          />
        </FormField>

        <FormField label={t('dbHosts.engineLabel')}>
          {/* 七引擎按钮不再等宽挤压：改自然宽度 + 横向滚动（scrollbar-hair
              3px 细条），窄窗下滑出选择，宽窗下天然铺开 */}
          <div className="scrollbar-hair flex gap-1.5 overflow-x-auto pb-0.5">
            {(
              [
                'mysql',
                'postgres',
                'oracle',
                'redis',
                'oceanbase',
                'sqlite',
                'dameng',
                'odbc',
              ] as const
            ).map((kind) => {
              const EngineIcon = ENGINE_ICONS[kind];
              return (
                <ControlHintTooltip key={kind} title={ENGINE_LABELS[kind]} side="top">
                  <button
                    type="button"
                    onClick={() => {
                      setEngine(kind);
                      setPort(String(ENGINE_DEFAULT_PORTS[kind]));
                      // SQLite 无 TLS、Oracle 纯 Rust 驱动未实现 TCPS、ODBC
                      // 加密由 DSN/驱动自带决定：切过去时把 SSL 归一为 disable，
                      // 避免把 require 存进库
                      if (kind === 'sqlite' || kind === 'oracle' || kind === 'odbc') setSslMode('disable');
                      // 切到 oceanbase 时归一化租户模式（null → 'mysql'，已选则保留）；
                      // 切离时不清空——buildRecord 按 engine 门控，非 oceanbase 恒 null
                      if (kind === 'oceanbase') {
                        setMode((cur) => (cur === 'oracle' ? 'oracle' : 'mysql'));
                      }
                    }}
                    className={cn(
                      'flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1.5 text-ui-xs transition-colors',
                      engine === kind
                        ? 'border-primary/60 bg-primary/10 font-semibold text-foreground'
                        : 'border-border/70 text-foreground-subtle hover:bg-hover hover:text-foreground',
                    )}
                  >
                    <EngineIcon
                      className={cn('size-3.5 shrink-0', ENGINE_COLORS[kind])}
                    />
                    {ENGINE_LABELS[kind]}
                  </button>
                </ControlHintTooltip>
              );
            })}
          </div>
        </FormField>

        {/* OceanBase：租户模式分段选择（MySQL / Oracle 二选一，决定方言与凭据格式）；
            引擎按钮组的缩小版形态 */}
        {engine === 'oceanbase' ? (
          <FormField label={t('dbHosts.obModeLabel')} hint={t('dbHosts.obModeHint')}>
            <div className="flex gap-1.5">
              {(['mysql', 'oracle'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => switchObMode(m)}
                  className={cn(
                    'flex flex-1 items-center justify-center rounded-md border px-2 py-1 text-ui-xs transition-colors',
                    (mode ?? 'mysql') === m
                      ? 'border-primary/60 bg-primary/10 font-semibold text-foreground'
                      : 'border-border/70 text-foreground-subtle hover:bg-hover hover:text-foreground',
                  )}
                >
                  {t(m === 'mysql' ? 'dbHosts.obModeMysql' : 'dbHosts.obModeOracle')}
                </button>
              ))}
            </div>
          </FormField>
        ) : null}

        {/* Redis：拓扑（单机/集群/哨兵）——地址存在 extra_options 的节点列表里，
            集群/哨兵下 host 可留空；集群仅 db0，哨兵连接时解析当前 master */}
        {engine === 'redis' ? (
          <div className="flex flex-col gap-1.5">
            <FormField
              label={t('dbHosts.redisTopologyLabel')}
              hint={
                redisTopology === 'cluster'
                  ? t('dbHosts.redisClusterHint')
                  : redisTopology === 'sentinel'
                    ? t('dbHosts.redisSentinelHint')
                    : undefined
              }
              className="w-36"
            >
              <SelectMenu
                value={redisTopology}
                onChange={(v) => setRedisTopology(v as 'single' | 'cluster' | 'sentinel')}
                options={[
                  { value: 'single', label: t('dbHosts.redisTopologySingle') },
                  { value: 'cluster', label: t('dbHosts.redisTopologyCluster') },
                  { value: 'sentinel', label: t('dbHosts.redisTopologySentinel') },
                ]}
              />
            </FormField>
            {redisTopology !== 'single' ? (
              <FormField label={t('dbHosts.redisNodesLabel')} hint={t('dbHosts.redisNodesHint')}>
                <textarea
                  value={redisNodes}
                  onChange={(e) => setRedisNodes(e.target.value)}
                  placeholder={'10.0.0.1:6379\n10.0.0.2:6379'}
                  rows={3}
                  spellCheck={false}
                  className="scrollbar-slim w-full resize-y rounded-md border border-border/60 bg-background px-2 py-1.5 font-mono text-ui-xs text-foreground outline-none placeholder:text-foreground-subtlest focus:border-border"
                />
              </FormField>
            ) : null}
            {redisTopology === 'sentinel' ? (
              <FormField label={t('dbHosts.redisMasterLabel')}>
                <TextInput
                  value={redisMasterName}
                  onChange={(e) => setRedisMasterName(e.target.value)}
                  placeholder="mymaster"
                  className="font-mono"
                />
              </FormField>
            ) : null}
            {!redisExtraOk ? (
              <span className="text-ui-xs text-destructive">
                {redisNodeLines.length === 0 && redisTopology !== 'single'
                  ? t('dbHosts.redisNodesRequired')
                  : redisTopology === 'sentinel' && redisMasterName.trim().length === 0
                    ? t('dbHosts.redisMasterRequired')
                    : t('dbHosts.redisCertsIncomplete')}
              </span>
            ) : null}
          </div>
        ) : null}

        {/* 达梦：兼容模式只影响客户端 SQL 方言，与 dm.ini 的 COMPATIBLE_MODE 无关 */}
        {engine === 'dameng' ? (
          <div className="flex flex-col gap-1.5">
            <FormField label={t('dbHosts.compatibleModeLabel')} className="w-36">
              <SelectMenu
                value={compatibleMode}
                onChange={(v) => setCompatibleMode(v as 'oracle' | 'mysql')}
                options={[
                  { value: 'oracle', label: t('dbHosts.compatibleModeOracle') },
                  { value: 'mysql', label: t('dbHosts.compatibleModeMysql') },
                ]}
              />
            </FormField>
            <p className="text-ui-xs text-foreground-subtlest">
              {t('dbHosts.compatibleModeHint')}
            </p>
          </div>
        ) : null}

        {/* ODBC：连接方式三态（DSN / 驱动直连 / 自定义连接串）；驱动与
            DSN 清单由驱动管理器运行时枚举（点击条目填入，也支持手输） */}
        {engine === 'odbc' ? (
          <div className="flex flex-col gap-1.5">
            <FormField label={t('dbHosts.odbcConnTypeLabel')} className="w-44">
              <SelectMenu
                value={odbcConnType}
                onChange={(v) => setOdbcConnType(v as 'dsn' | 'driver' | 'raw')}
                options={[
                  { value: 'dsn', label: t('dbHosts.odbcTypeDsn') },
                  { value: 'driver', label: t('dbHosts.odbcTypeDriver') },
                  { value: 'raw', label: t('dbHosts.odbcTypeRaw') },
                ]}
              />
            </FormField>
            {odbcListError != null ? (
              <span className="text-ui-xs text-destructive">{odbcListError}</span>
            ) : null}
            {odbcConnType === 'dsn' ? (
              <>
                <FormField label={t('dbHosts.odbcDsnLabel')} hint={t('dbHosts.odbcDsnHint')}>
                  <TextInput
                    value={odbcDsn}
                    onChange={(e) => setOdbcDsn(e.target.value)}
                    placeholder={t('dbHosts.odbcDsnPlaceholder')}
                    className="font-mono"
                  />
                </FormField>
                {odbcDataSources.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {odbcDataSources.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setOdbcDsn(s)}
                        className={cn(
                          'max-w-full truncate rounded border px-1.5 py-0.5 font-mono text-ui-xs transition-colors',
                          odbcDsn === s
                            ? 'border-primary/60 bg-primary/10 text-foreground'
                            : 'border-border/70 text-foreground-subtle hover:bg-hover hover:text-foreground',
                        )}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                ) : null}
              </>
            ) : odbcConnType === 'driver' ? (
              <>
                <FormField label={t('dbHosts.odbcDriverLabel')} hint={t('dbHosts.odbcDriverHint')}>
                  <TextInput
                    value={odbcDriver}
                    onChange={(e) => setOdbcDriver(e.target.value)}
                    placeholder="PostgreSQL Unicode"
                    className="font-mono"
                  />
                </FormField>
                {odbcDrivers.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {odbcDrivers.map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setOdbcDriver(d)}
                        className={cn(
                          'max-w-full truncate rounded border px-1.5 py-0.5 font-mono text-ui-xs transition-colors',
                          odbcDriver === d
                            ? 'border-primary/60 bg-primary/10 text-foreground'
                            : 'border-border/70 text-foreground-subtle hover:bg-hover hover:text-foreground',
                        )}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                ) : null}
              </>
            ) : (
              <FormField label={t('dbHosts.odbcRawLabel')} hint={t('dbHosts.odbcRawHint')}>
                <textarea
                  value={odbcRaw}
                  onChange={(e) => setOdbcRaw(e.target.value)}
                  placeholder="Driver={PostgreSQL Unicode};Server=10.0.0.5;Port=5432;Database=app"
                  rows={2}
                  spellCheck={false}
                  className="scrollbar-slim w-full resize-y rounded-md border border-border/60 bg-background px-2 py-1.5 font-mono text-ui-xs text-foreground outline-none placeholder:text-foreground-subtlest focus:border-border"
                />
              </FormField>
            )}
            {!odbcExtraOk ? (
              <span className="text-ui-xs text-destructive">{t('dbHosts.odbcRequired')}</span>
            ) : null}
            <p className="text-ui-xs text-foreground-subtlest select-none">
              {t('dbHosts.odbcHint')}
            </p>
          </div>
        ) : null}

        {isSqlite ? (
          <>
            <FormField label={t('dbHosts.dbPathLabel')} hint={t('dbHosts.dbPathMemoryHint')}>
              <div className="flex gap-1.5">
                <TextInput
                  value={dbPath}
                  onChange={(e) => setDbPath(e.target.value)}
                  placeholder={t('dbHosts.dbPathPlaceholder')}
                  className="font-mono"
                />
                <ControlHintTooltip title={t('dbHosts.dbPathPickTitle')} side="top">
                  <Button
                    variant="outline"
                    size="icon-sm"
                    className="size-8 shrink-0 rounded-md"
                    onClick={() => {
                      void sqliteFilePick()
                        .then((picked) => {
                          if (picked) setDbPath(picked);
                        })
                        .catch(() => undefined);
                    }}
                    aria-label={t('dbHosts.dbPathBrowse')}
                  >
                    <FolderOpen className="size-3.5" />
                  </Button>
                </ControlHintTooltip>
              </div>
            </FormField>

            <div className="flex gap-3">
              <div className="min-w-0 flex-1">
                <FormField label={t('dbHosts.encryptionLabel')}>
                  <SelectMenu
                    value={encryptionMode}
                    onChange={(v) => setEncryptionMode(v as SqliteEncryptionMode)}
                    options={SQLITE_ENCRYPTION_MODES.map((m) => ({
                      value: m.value,
                      label: t(m.labelKey),
                    }))}
                  />
                </FormField>
              </div>
              {/* 不加密时无需口令（条件渲染而非 disabled，语义更直接） */}
              {encryptionMode !== 'none' ? (
                <div className="min-w-0 flex-1">
                  <FormField
                    label={t('dbHosts.sqlitePasswordLabel')}
                    hint={
                      hasStoredKey && password.length === 0
                        ? t('dbHosts.sqlitePasswordKeepHint')
                        : t('dbHosts.sqlitePasswordHint')
                    }
                  >
                    <PasswordInput
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={
                        hasStoredKey && password.length === 0
                          ? t('dbHosts.passwordKeep')
                          : '••••••'
                      }
                    />
                  </FormField>
                </div>
              ) : null}
            </div>

            {/* 与 canSave 同一判定：加密但既没填、库里也没旧口令时提示 */}
            {encryptionMode !== 'none' && !sqlitePasswordOk ? (
              <span className="text-ui-xs text-destructive">
                {t('dbHosts.sqlitePasswordRequired')}
              </span>
            ) : null}
            {encryptionMode === 'sqlcipher-raw' && password.length > 0 && !rawKeyOk ? (
              <span className="text-ui-xs text-destructive">
                {t('dbHosts.sqliteRawKeyInvalid')}
              </span>
            ) : null}
            <p className="text-ui-xs text-foreground-subtlest">{t('dbHosts.sqliteFileHint')}</p>
          </>
        ) : (
          <>
            {engine !== 'odbc' || odbcConnType === 'driver' ? (
            <div className="flex gap-3">
              <div className="min-w-0 flex-[2]">
                <FormField label={t('dbHosts.hostLabel')}>
                  <TextInput
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="10.0.0.5"
                    className="font-mono"
                  />
                </FormField>
              </div>
              <div className={cn('shrink-0', engine === 'oceanbase' ? 'w-32' : 'w-24')}>
                <FormField label={t('dbHosts.portLabel')}>
                  <TextInput
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    placeholder={String(ENGINE_DEFAULT_PORTS[engine])}
                    className="font-mono"
                  />
                </FormField>
              </div>
            </div>
            ) : null}
            {/* OceanBase：直连 2881 / 经 obproxy 2883 的端口提示——窄端口列
                放不下整句，作整行提示置于 host/port 行下方（sqliteFileHint
                同型） */}
            {engine === 'oceanbase' ? (
              <p className="text-ui-xs text-foreground-subtlest select-none">
                {t('dbHosts.obPortHint')}
              </p>
            ) : null}
          </>
        )}

        {/* Oracle：服务名行（必填，连库必需）；MySQL/PG/Redis 无此行。
            无 SSL 列——纯 Rust 驱动未实现 TCPS，选项整体隐藏（见 tlsUnsupported） */}
        {engine === 'oracle' ? (
          <div className="flex gap-3">
            <div className="min-w-0 flex-1">
              <FormField label={t('dbHosts.serviceNameLabel')}>
                <TextInput
                  value={serviceName}
                  onChange={(e) => setServiceName(e.target.value)}
                  placeholder="ORCLPDB1"
                  className="font-mono"
                />
              </FormField>
            </div>
          </div>
        ) : null}

        {isSqlite || engine === 'odbc' ? null : (
          <div className="flex gap-3">
            <div className="min-w-0 flex-1">
              <FormField label={dbLabel}>
                <DatabasePickerField
                  value={database}
                  onChange={setDatabase}
                  canLoad={
                    engine === 'oracle'
                      ? host.trim().length > 0 && serviceName.trim().length > 0
                      : host.trim().length > 0
                  }
                  buildRecord={() => buildRecord()}
                  connectionId={node?.id}
                  placeholder={
                    isOracleSemantics || engine === 'dameng'
                      ? t('dbHosts.schemaPlaceholder')
                      : engine === 'redis'
                        ? t('dbHosts.redisDbPlaceholder')
                        : t('dbHosts.databasePlaceholder')
                  }
                  pickLabel={
                    isOracleSemantics || engine === 'dameng'
                      ? t('dbHosts.pickSchema')
                      : engine === 'redis'
                        ? t('dbHosts.pickRedisDb')
                        : t('dbHosts.pickDatabase')
                  }
                />
              </FormField>
            </div>
            {engine !== 'oracle' ? (
              <div className="w-36 shrink-0">
                {/* 达梦只有登录加密、没有 TLS 链路；OB Oracle 租户模式 P0 仅
                    disable——两者的下拉都禁用并固定 disable；提示作下拉下方
                    独立行（达梦同型）——不用 FormField 的 hint（长文案会把
                    label 行撑高折行，与左列错位） */}
                <FormField label={t('dbHosts.sslLabel')}>
                  <SelectMenu
                    value={obOracleTlsLocked || engine === 'dameng' ? 'disable' : sslMode}
                    onChange={(v) => setSslMode(v as DbConnectionRecord['sslMode'])}
                    options={SSL_MODES.map((m) => ({ value: m.value, label: t(m.labelKey) }))}
                    disabled={obOracleTlsLocked || engine === 'dameng'}
                  />
                </FormField>
                {obOracleTlsLocked || engine === 'dameng' ? (
                  <p className="mt-1 text-ui-xs text-foreground-subtlest">
                    {t(
                      obOracleTlsLocked
                        ? 'dbHosts.obOracleTlsHint'
                        : 'dbHosts.sslUnsupportedDameng',
                    )}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        )}

        {/* Redis mTLS：客户端证书/私钥 PEM 路径（仅 TLS 档位下有意义；两路径
            成对填写，留空不启用） */}
        {engine === 'redis' && sslMode !== 'disable' ? (
          <div className="flex gap-3">
            <div className="min-w-0 flex-1">
              <FormField label={t('dbHosts.redisCertLabel')} hint={t('dbHosts.redisCertHint')}>
                <TextInput
                  value={redisCertPath}
                  onChange={(e) => setRedisCertPath(e.target.value)}
                  placeholder="/path/to/client-cert.pem"
                  className="font-mono"
                />
              </FormField>
            </div>
            <div className="min-w-0 flex-1">
              <FormField label={t('dbHosts.redisKeyLabel')}>
                <TextInput
                  value={redisKeyPath}
                  onChange={(e) => setRedisKeyPath(e.target.value)}
                  placeholder="/path/to/client-key.pem"
                  className="font-mono"
                />
              </FormField>
            </div>
          </div>
        ) : null}

        {/* SQLite 无用户名/密码凭证：口令字段已在上面的加密区块接管 */}
        {isSqlite ? null : (
          <div className="flex gap-3">
            <div className="min-w-0 flex-1">
              <FormField label={t('dbHosts.userLabel')}>
                <TextInput
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder={engine === 'oceanbase' ? t('dbHosts.obUserPlaceholder') : 'root'}
                  className="font-mono"
                />
              </FormField>
            </div>
            <div className="min-w-0 flex-1">
              <FormField
                label={t('dbHosts.passwordLabel')}
                hint={
                  node != null && password.length === 0
                    ? t('dbHosts.passwordClearedHint')
                    : node != null
                      ? t('dbHosts.passwordSavedHint')
                      : undefined
                }
              >
                <PasswordInput
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={
                    node != null && password.length === 0 ? t('dbHosts.passwordKeep') : '••••••'
                  }
                />
              </FormField>
            </div>
          </div>
        )}

        <div className="flex gap-3">
          {/* 环境下拉按内容宽度收缩：选项是短的固定词（开发/测试/预发/生产），
              原固定 w-36 会留一大截空白。触发器 w-auto + min-w 兜底（太窄
              时箭头挤着文字），父层 shrink-0 不参与剩余空间分配 */}
          <div className="shrink-0">
            <FormField label={t('dbHosts.envLabel')}>
              <SelectMenu
                value={envLevel}
                onChange={setEnvLevel}
                triggerClassName="w-auto min-w-24"
                options={ENV_LEVELS.map((level) => ({
                  value: level,
                  label: t(`dbHosts.env_${level}`),
                }))}
              />
            </FormField>
          </div>
          <div className="flex min-w-0 flex-1 items-end pb-1.5">
            <button
              type="button"
              onClick={() => setReadonly((v) => !v)}
              className="flex items-center gap-2 text-ui-xs text-foreground-subtle select-none hover:text-foreground"
            >
              <span
                className={cn(
                  'relative h-4 w-7 rounded-full transition-colors',
                  readonly ? 'bg-primary' : 'bg-border',
                )}
              >
                <span
                  className={cn(
                    'absolute top-0.5 size-3 rounded-full bg-white transition-all',
                    readonly ? 'left-3.5' : 'left-0.5',
                  )}
                />
              </span>
              {t('dbHosts.readonlyToggle')}
            </button>
          </div>
        </div>

        {testResult ? (
          <div
            className={cn(
              'flex items-start gap-2 rounded-md border px-2.5 py-2 text-ui-xs',
              testResult.ok
                ? 'border-terminal-green/30 bg-terminal-green/10 text-terminal-green'
                : 'border-destructive/30 bg-destructive/10 text-destructive',
            )}
          >
            {testResult.ok ? (
              <CircleCheck className="mt-0.5 size-3.5 shrink-0" />
            ) : (
              <CircleX className="mt-0.5 size-3.5 shrink-0" />
            )}
            <div className="min-w-0 flex-1">
              {testResult.ok ? (
                <span className="break-all">
                  {t('dbHosts.testOk', { ms: testResult.elapsedMs })}
                  {testResult.serverVersion ? ` · ${testResult.serverVersion}` : ''}
                </span>
              ) : (
                <span className="break-all">{testResult.message}</span>
              )}
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-ui-xs text-destructive">
            <span className="break-all">{error}</span>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
