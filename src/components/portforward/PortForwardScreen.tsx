import {
  AlertCircle,
  ArrowLeftRight,
  Check,
  Copy,
  Edit2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { SelectMenu } from '@/components/ui/SelectMenu';
import { Spinner } from '@/components/ui/spinner';
import { useHostsStore } from '@/hosts/HostsProvider';
import { cn } from '@/lib/utils';
import {
  deletePortForward,
  fetchAllPortForwardStates,
  listAllPortForwards,
  listenForwardState,
  savePortForward,
  setPortForwardEnabled,
  type PortForwardKind,
  type PortForwardRule,
  type RuleRuntime,
} from '@/services/portForwardService';

interface TunnelPreset {
  id: string;
  label: string;
  kind: PortForwardKind;
  bindPort: number;
  targetHost: string;
  targetPort: number;
}

const TUNNEL_PRESETS: TunnelPreset[] = [
  { id: 'mysql', label: 'MySQL (3306)', kind: 'local', bindPort: 13306, targetHost: '127.0.0.1', targetPort: 3306 },
  { id: 'redis', label: 'Redis (6379)', kind: 'local', bindPort: 16379, targetHost: '127.0.0.1', targetPort: 6379 },
  { id: 'pg', label: 'PostgreSQL (5432)', kind: 'local', bindPort: 15432, targetHost: '127.0.0.1', targetPort: 5432 },
  { id: 'k8s', label: 'K8s API (6443)', kind: 'local', bindPort: 16443, targetHost: '127.0.0.1', targetPort: 6443 },
  { id: 'socks5', label: 'SOCKS5 (-D 1080)', kind: 'dynamic', bindPort: 1080, targetHost: '', targetPort: 0 },
];

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export const PortForwardScreen = memo(function PortForwardScreen() {
  const { t } = useTranslation();
  const { hosts } = useHostsStore();

  const [rules, setRules] = useState<PortForwardRule[]>([]);
  const [runtimeMap, setRuntimeMap] = useState<Map<number, RuleRuntime>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [filterHostId, setFilterHostId] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedId, setCopiedId] = useState<number | null>(null);

  // 表单状态（新建或编辑）
  const [editingRuleId, setEditingRuleId] = useState<number>(0);
  const [formHostId, setFormHostId] = useState<string>(() => (hosts[0] ? String(hosts[0].id) : ''));
  const [formKind, setFormKind] = useState<PortForwardKind>('local');
  const [formBindHost, setFormBindHost] = useState('127.0.0.1');
  const [formBindPort, setFormBindPort] = useState('13306');
  const [formTargetHost, setFormTargetHost] = useState('127.0.0.1');
  const [formTargetPort, setFormTargetPort] = useState('3306');
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<PortForwardRule | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  useEffect(() => {
    if (!formHostId && hosts[0]) {
      setFormHostId(String(hosts[0].id));
    }
  }, [hosts, formHostId]);

  const hostNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const h of hosts) {
      map.set(h.id, h.name);
    }
    return map;
  }, [hosts]);

  const hostSelectOptions = useMemo(
    () =>
      hosts.map((h) => ({
        value: String(h.id),
        label: h.name,
        description: `${h.username}@${h.host}:${h.port}`,
      })),
    [hosts],
  );

  const filterHostOptions = useMemo(
    () => [{ value: 'all', label: t('portForwardMgr.allHosts') }, ...hostSelectOptions],
    [hostSelectOptions, t],
  );

  const kindOptions = useMemo(
    () => [
      { value: 'local', label: `${t('portForward.kind.local')} (-L)` },
      { value: 'remote', label: `${t('portForward.kind.remote')} (-R)` },
      { value: 'dynamic', label: 'SOCKS5 (-D)' },
    ],
    [t],
  );

  const loadRulesAndStates = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [allRules, allStates] = await Promise.all([
        listAllPortForwards(),
        fetchAllPortForwardStates(),
      ]);
      setRules(allRules);
      const nextMap = new Map<number, RuleRuntime>();
      for (const msg of allStates) {
        for (const rt of msg.rules) {
          nextMap.set(rt.ruleId, rt);
        }
      }
      setRuntimeMap(nextMap);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRulesAndStates();
  }, [loadRulesAndStates]);

  // 订阅后端状态事件 + 2s 轮询实时流量/连接数
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenForwardState((msg) => {
      if (disposed) return;
      setRuntimeMap((prev) => {
        const next = new Map(prev);
        for (const rt of msg.rules) {
          next.set(rt.ruleId, rt);
        }
        return next;
      });
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    const timer = window.setInterval(() => {
      void fetchAllPortForwardStates()
        .then((allStates) => {
          if (disposed) return;
          const nextMap = new Map<number, RuleRuntime>();
          for (const msg of allStates) {
            for (const rt of msg.rules) {
              nextMap.set(rt.ruleId, rt);
            }
          }
          setRuntimeMap(nextMap);
        })
        .catch(() => {});
    }, 2000);

    return () => {
      disposed = true;
      unlisten?.();
      window.clearInterval(timer);
    };
  }, []);

  const resetForm = useCallback(() => {
    setEditingRuleId(0);
    setFormKind('local');
    setFormBindHost('127.0.0.1');
    setFormBindPort('13306');
    setFormTargetHost('127.0.0.1');
    setFormTargetPort('3306');
  }, []);

  const applyPreset = useCallback((preset: TunnelPreset) => {
    setEditingRuleId(0);
    setFormKind(preset.kind);
    setFormBindHost('127.0.0.1');
    setFormBindPort(String(preset.bindPort));
    setFormTargetHost(preset.targetHost);
    setFormTargetPort(preset.targetPort > 0 ? String(preset.targetPort) : '');
  }, []);

  const handleSaveRule = useCallback(async () => {
    const hostId = Number(formHostId);
    const bindPort = Number(formBindPort);
    const targetPort = formKind === 'dynamic' ? 0 : Number(formTargetPort);
    if (!formHostId || Number.isNaN(hostId)) return;
    if (Number.isNaN(bindPort) || bindPort < 0 || bindPort > 65535) return;

    setSaving(true);
    setError(null);
    try {
      const existing = rules.find((r) => r.id === editingRuleId);
      await savePortForward({
        id: editingRuleId,
        hostId,
        kind: formKind,
        bindHost: formBindHost.trim() || '127.0.0.1',
        bindPort,
        targetHost: formKind === 'dynamic' ? '' : formTargetHost.trim() || '127.0.0.1',
        targetPort: Number.isNaN(targetPort) ? 0 : targetPort,
        enabled: existing ? existing.enabled : true,
      });
      resetForm();
      await loadRulesAndStates();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [
    formHostId,
    formKind,
    formBindHost,
    formBindPort,
    formTargetHost,
    formTargetPort,
    editingRuleId,
    rules,
    resetForm,
    loadRulesAndStates,
  ]);

  const handleToggleRule = useCallback(
    async (rule: PortForwardRule) => {
      setError(null);
      try {
        await setPortForwardEnabled(rule.hostId, rule.id, !rule.enabled);
        await loadRulesAndStates();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [loadRulesAndStates],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    try {
      await deletePortForward(deleteTarget.hostId, deleteTarget.id);
      if (editingRuleId === deleteTarget.id) resetForm();
      setDeleteTarget(null);
      await loadRulesAndStates();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleteBusy(false);
    }
  }, [deleteTarget, editingRuleId, resetForm, loadRulesAndStates]);

  const handleEditRule = useCallback((rule: PortForwardRule) => {
    setEditingRuleId(rule.id);
    setFormHostId(String(rule.hostId));
    setFormKind(rule.kind);
    setFormBindHost(rule.bindHost);
    setFormBindPort(String(rule.bindPort));
    setFormTargetHost(rule.targetHost);
    setFormTargetPort(rule.targetPort > 0 ? String(rule.targetPort) : '');
  }, []);

  const handleCopyEndpoint = useCallback(async (rule: PortForwardRule, rt?: RuleRuntime) => {
    const port = rt?.effectivePort ?? rule.bindPort;
    const text = `${rule.bindHost}:${port}`;
    await navigator.clipboard.writeText(text);
    setCopiedId(rule.id);
    window.setTimeout(() => setCopiedId((cur) => (cur === rule.id ? null : cur)), 1400);
  }, []);

  const filteredRules = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rules.filter((r) => {
      if (filterHostId !== 'all' && String(r.hostId) !== filterHostId) return false;
      if (!q) return true;
      const hostName = (hostNameById.get(r.hostId) ?? '').toLowerCase();
      return (
        hostName.includes(q) ||
        r.bindHost.toLowerCase().includes(q) ||
        String(r.bindPort).includes(q) ||
        r.targetHost.toLowerCase().includes(q) ||
        String(r.targetPort).includes(q) ||
        r.kind.includes(q)
      );
    });
  }, [rules, filterHostId, searchQuery, hostNameById]);

  const summary = useMemo(() => {
    let activeCount = 0;
    let activeConns = 0;
    let totalBytes = 0;
    for (const r of rules) {
      const rt = runtimeMap.get(r.id);
      if (rt?.status === 'active') activeCount += 1;
      activeConns += rt?.activeConnections ?? 0;
      totalBytes += (rt?.bytesIn ?? 0) + (rt?.bytesOut ?? 0);
    }
    return {
      total: rules.length,
      activeCount,
      activeConns,
      totalBytes,
    };
  }, [rules, runtimeMap]);

  return (
    <section className="flex h-full min-h-0 flex-col gap-3 overflow-hidden bg-background p-3">
      {/* 顶部汇总 + 过滤栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-surface/50 px-2.5 py-1 text-ui-xs">
            <ArrowLeftRight className="size-3.5 text-terminal-blue" />
            <span className="text-foreground-subtle">{t('portForwardMgr.activeTunnels')}:</span>
            <span className="font-mono font-semibold text-terminal-green">
              {summary.activeCount}
            </span>
            <span className="text-foreground-subtlest">/ {summary.total}</span>
          </div>
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-surface/50 px-2.5 py-1 text-ui-xs">
            <span className="text-foreground-subtle">{t('portForwardMgr.activeConns')}:</span>
            <span className="font-mono font-semibold text-foreground">{summary.activeConns}</span>
          </div>
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-surface/50 px-2.5 py-1 text-ui-xs">
            <span className="text-foreground-subtle">{t('portForwardMgr.totalTraffic')}:</span>
            <span className="font-mono font-semibold text-terminal-blue">
              {formatBytes(summary.totalBytes)}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="w-44">
            <SelectMenu
              value={filterHostId}
              options={filterHostOptions}
              onChange={(v) => setFilterHostId(v)}
            />
          </div>
          <div className="relative w-48">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-foreground-subtlest" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('portForwardMgr.filterPlaceholder')}
              className="h-8 w-full rounded-md border border-border/70 bg-background pr-2 pl-8 text-ui-xs outline-none focus:border-terminal-blue"
            />
          </div>
          <ControlHintTooltip title={t('portForwardMgr.refresh')} side="bottom" align="end">
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              onClick={() => void loadRulesAndStates()}
            >
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            </Button>
          </ControlHintTooltip>
        </div>
      </div>

      {/* 一键预设模板 + 规则编辑栏 */}
      <div className="flex flex-col gap-2 rounded-xl border border-border/70 bg-surface/40 p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-ui-2xs font-medium text-foreground-subtle">
            <Sparkles className="size-3 text-terminal-blue" />
            {t('portForwardMgr.presetsLabel')}:
          </span>
          {TUNNEL_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => applyPreset(preset)}
              className="rounded-md border border-border/70 bg-background px-2 py-0.5 font-mono text-ui-2xs text-foreground-subtle transition-colors hover:border-terminal-blue/60 hover:text-foreground"
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="w-48">
            <SelectMenu
              value={formHostId}
              options={hostSelectOptions}
              placeholder={t('remotePicker.selectHost')}
              onChange={(v) => setFormHostId(v)}
            />
          </div>
          <div className="w-36">
            <SelectMenu
              value={formKind}
              options={kindOptions}
              onChange={(v) => setFormKind(v as PortForwardKind)}
            />
          </div>
          <input
            type="text"
            value={formBindHost}
            onChange={(e) => setFormBindHost(e.target.value)}
            placeholder="127.0.0.1"
            className="h-8 w-28 rounded-md border border-border/70 bg-background px-2 font-mono text-ui-xs outline-none focus:border-terminal-blue"
          />
          <input
            type="number"
            value={formBindPort}
            onChange={(e) => setFormBindPort(e.target.value)}
            placeholder={t('portForwardMgr.bindPort')}
            className="h-8 w-24 rounded-md border border-border/70 bg-background px-2 font-mono text-ui-xs outline-none focus:border-terminal-blue"
          />
          {formKind !== 'dynamic' ? (
            <>
              <span className="text-foreground-subtlest">→</span>
              <input
                type="text"
                value={formTargetHost}
                onChange={(e) => setFormTargetHost(e.target.value)}
                placeholder="127.0.0.1"
                className="h-8 w-36 rounded-md border border-border/70 bg-background px-2 font-mono text-ui-xs outline-none focus:border-terminal-blue"
              />
              <input
                type="number"
                value={formTargetPort}
                onChange={(e) => setFormTargetPort(e.target.value)}
                placeholder={t('portForwardMgr.targetPort')}
                className="h-8 w-24 rounded-md border border-border/70 bg-background px-2 font-mono text-ui-xs outline-none focus:border-terminal-blue"
              />
            </>
          ) : (
            <span className="font-mono text-ui-2xs text-foreground-subtlest">
              {t('portForwardMgr.socks5DynamicProxy', 'SOCKS5 动态代理')}
            </span>
          )}

          <Button
            type="button"
            size="sm"
            disabled={saving || !formHostId}
            onClick={() => void handleSaveRule()}
          >
            {saving ? <Spinner className="size-3.5" /> : <Plus className="size-3.5" />}
            <span>
              {editingRuleId > 0 ? t('portForwardMgr.updateRule') : t('portForwardMgr.addAndStart')}
            </span>
          </Button>
          {editingRuleId > 0 ? (
            <Button type="button" size="sm" variant="outline" onClick={resetForm}>
              {t('common.cancel')}
            </Button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="flex items-center gap-2 rounded-lg border border-terminal-red/30 bg-terminal-red/10 px-3 py-2 text-ui-xs text-terminal-red">
          <AlertCircle className="size-4 shrink-0" />
          <span className="truncate">{error}</span>
        </div>
      ) : null}

      {/* 隧道规则列表 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-left text-ui-xs">
            <thead className="sticky top-0 bg-surface text-foreground-subtle">
              <tr className="border-b border-border/50">
                <th className="px-3 py-2 font-medium">{t('portForwardMgr.colHost')}</th>
                <th className="px-3 py-2 font-medium">{t('portForwardMgr.colKind')}</th>
                <th className="px-3 py-2 font-medium">{t('portForwardMgr.colListen')}</th>
                <th className="px-3 py-2 font-medium">{t('portForwardMgr.colTarget')}</th>
                <th className="px-3 py-2 font-medium">{t('portForwardMgr.colStatus')}</th>
                <th className="px-3 py-2 font-medium">{t('portForwardMgr.colTraffic')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('portForwardMgr.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {filteredRules.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-10 text-center text-foreground-subtlest">
                    {t('portForwardMgr.empty')}
                  </td>
                </tr>
              ) : (
                filteredRules.map((rule) => {
                  const rt = runtimeMap.get(rule.id);
                  const status = rt?.status ?? (rule.enabled ? 'starting' : 'stopped');
                  const listenPort = rt?.effectivePort ?? rule.bindPort;
                  return (
                    <tr key={rule.id} className="border-b border-border/30 hover:bg-hover/40">
                      <td className="px-3 py-2 font-medium text-foreground">
                        {hostNameById.get(rule.hostId) ?? `#${rule.hostId}`}
                      </td>
                      <td className="px-3 py-2">
                        <span className="rounded bg-terminal-blue/15 px-1.5 py-0.5 font-mono text-ui-xs font-semibold uppercase text-terminal-blue">
                          {rule.kind === 'local'
                            ? `-L ${t('portForward.kind.local')}`
                            : rule.kind === 'remote'
                              ? `-R ${t('portForward.kind.remote')}`
                              : '-D SOCKS5'}
                        </span>
                      </td>
                      <td className="px-3 py-2 font-mono">
                        <div className="inline-flex items-center gap-1.5">
                          <span className="text-foreground">
                            {rule.bindHost}:{listenPort}
                          </span>
                          <ControlHintTooltip title={t('portForwardMgr.copyEndpoint')} side="top">
                            <button
                              type="button"
                              onClick={() => void handleCopyEndpoint(rule, rt)}
                              className="rounded p-0.5 text-foreground-subtlest hover:text-foreground"
                            >
                              {copiedId === rule.id ? (
                                <Check className="size-3 text-terminal-green" />
                              ) : (
                                <Copy className="size-3" />
                              )}
                            </button>
                          </ControlHintTooltip>
                        </div>
                      </td>
                      <td className="px-3 py-2 font-mono text-foreground-subtle">
                        {rule.kind === 'dynamic'
                          ? `${t('portForward.kind.dynamic')} (SOCKS5)`
                          : `${rule.targetHost}:${rule.targetPort}`}
                      </td>
                      <td className="px-3 py-2">
                        <div className="inline-flex items-center gap-1.5">
                          <span
                            className={cn(
                              'rounded px-1.5 py-0.5 text-ui-xs font-semibold uppercase',
                              status === 'active'
                                ? 'bg-terminal-green/15 text-terminal-green'
                                : status === 'starting'
                                  ? 'bg-warning/15 text-warning'
                                  : status === 'error'
                                    ? 'bg-terminal-red/15 text-terminal-red'
                                    : 'bg-surface text-foreground-subtlest',
                            )}
                          >
                            {t(`portForward.status.${status}`, status)}
                          </span>
                          {rt?.lastError ? (
                            <ControlHintTooltip title={rt.lastError} side="top">
                              <AlertCircle className="size-3.5 text-terminal-red" />
                            </ControlHintTooltip>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-3 py-2 font-mono text-ui-2xs text-foreground-subtle">
                        <div>
                          {t('portForwardMgr.connCount', '{{count}} 连接', {
                            count: rt?.activeConnections ?? 0,
                          })}
                        </div>
                        <div className="text-ui-xs text-foreground-subtlest">
                          ↑ {formatBytes(rt?.bytesOut ?? 0)} · ↓ {formatBytes(rt?.bytesIn ?? 0)}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex items-center gap-0.5">
                          <ControlHintTooltip
                            title={rule.enabled ? t('portForwardMgr.stop') : t('portForwardMgr.start')}
                            side="top"
                          >
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              onClick={() => void handleToggleRule(rule)}
                              className={cn(
                                'size-6',
                                rule.enabled ? 'text-warning' : 'text-terminal-green',
                              )}
                            >
                              {rule.enabled ? <Pause className="size-3" /> : <Play className="size-3" />}
                            </Button>
                          </ControlHintTooltip>
                          <ControlHintTooltip title={t('portForwardMgr.edit')} side="top">
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              onClick={() => handleEditRule(rule)}
                              className="size-6 text-terminal-blue"
                            >
                              <Edit2 className="size-3" />
                            </Button>
                          </ControlHintTooltip>
                          <ControlHintTooltip title={t('portForwardMgr.delete')} side="top">
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              onClick={() => setDeleteTarget(rule)}
                              className="size-6 text-terminal-red"
                            >
                              <Trash2 className="size-3" />
                            </Button>
                          </ControlHintTooltip>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <ConfirmDialog
        open={deleteTarget !== null}
        title={t('portForwardMgr.deleteConfirmTitle')}
        description={t('portForwardMgr.deleteConfirmDesc')}
        detail={
          deleteTarget
            ? `${deleteTarget.bindHost}:${deleteTarget.bindPort} → ${deleteTarget.targetHost}:${deleteTarget.targetPort}`
            : undefined
        }
        confirmLabel={t('portForwardMgr.delete')}
        busy={deleteBusy}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </section>
  );
});
