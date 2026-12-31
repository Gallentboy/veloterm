import {
  AlertCircle,
  ArrowDownToLine,
  Check,
  Copy,
  Pause,
  Play,
  Plus,
  Radio,
  Regex,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Channel, invoke } from '@tauri-apps/api/core';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { Button } from '@/components/ui/button';
import { SelectMenu } from '@/components/ui/SelectMenu';
import { useHostsStore } from '@/hosts/HostsProvider';
import { cn } from '@/lib/utils';

interface TailTargetConfig {
  targetId: string;
  hostId: number;
  hostName: string;
  path: string;
  status: 'idle' | 'connecting' | 'streaming' | 'error' | 'stopped';
  errorMsg?: string;
}

interface TailLogEntry {
  id: number;
  targetId: string;
  hostId: number;
  hostName: string;
  path: string;
  line: string;
  timestampMs: number;
}

type LiveTailEvent =
  | {
      kind: 'line';
      streamId: string;
      targetId: string;
      hostId: number;
      hostName: string;
      path: string;
      line: string;
      timestampMs: number;
    }
  | {
      kind: 'status';
      streamId: string;
      targetId: string;
      status: 'connecting' | 'streaming' | 'error' | 'stopped';
      message?: string | null;
    };

type LevelFilter = 'ALL' | 'ERROR' | 'WARN' | 'INFO';

const MAX_LOG_ENTRIES = 5000;

const HOST_BADGE_COLORS = [
  'bg-terminal-blue/15 text-terminal-blue border-terminal-blue/30',
  'bg-terminal-green/15 text-terminal-green border-terminal-green/30',
  'bg-warning/15 text-warning border-warning/30',
  'bg-primary/15 text-primary border-primary/30',
  'bg-terminal-red/15 text-terminal-red border-terminal-red/30',
];

function getHostBadgeClass(hostId: number): string {
  return HOST_BADGE_COLORS[Math.abs(hostId) % HOST_BADGE_COLORS.length];
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function renderHighlightedLine(line: string, highlightRegex: RegExp | null): ReactNode {
  if (!highlightRegex) return line;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let guard = 0;
  const re = new RegExp(highlightRegex.source, highlightRegex.flags.includes('g') ? highlightRegex.flags : `${highlightRegex.flags}g`);

  while ((match = re.exec(line)) !== null && guard < 40) {
    guard += 1;
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    const upper = token.toUpperCase();
    const cls =
      upper.includes('ERROR') || upper.includes('FATAL') || upper.includes('EXCEPTION')
        ? 'rounded bg-terminal-red/20 px-0.5 font-semibold text-terminal-red'
        : upper.includes('WARN')
          ? 'rounded bg-warning/20 px-0.5 font-semibold text-warning'
          : 'rounded bg-accent/25 px-0.5 font-semibold text-foreground';
    parts.push(
      <mark key={`${match.index}-${guard}`} className={cls}>
        {token}
      </mark>,
    );
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }
  return parts.length > 0 ? parts : line;
}

export const LiveTailScreen = memo(function LiveTailScreen() {
  const { t } = useTranslation();
  const { hosts } = useHostsStore();

  const [selectedHostId, setSelectedHostId] = useState<string>(() =>
    hosts[0] ? String(hosts[0].id) : '',
  );
  const [logPathInput, setLogPathInput] = useState('/var/log/app/error.log');
  const [tailLines, setTailLines] = useState('50');
  const [targets, setTargets] = useState<TailTargetConfig[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);

  const [logs, setLogs] = useState<TailLogEntry[]>([]);
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('ALL');
  const [filterQuery, setFilterQuery] = useState('');
  const [useRegexFilter, setUseRegexFilter] = useState(false);
  const [highlightPattern, setHighlightPattern] = useState(
    'ERROR|WARN|Exception|TraceId[:=]\\s*[A-Za-z0-9-]+',
  );
  const [autoScroll, setAutoScroll] = useState(true);
  const [copied, setCopied] = useState(false);

  const streamIdRef = useRef(`tail-${Date.now()}`);
  const seqRef = useRef(1);
  const logViewportRef = useRef<HTMLDivElement | null>(null);

  const hostOptions = useMemo(
    () =>
      hosts.map((h) => ({
        value: String(h.id),
        label: h.name,
        description: `${h.username}@${h.host}:${h.port}`,
      })),
    [hosts],
  );

  const tailLineOptions = useMemo(
    () => [
      { value: '50', label: t('liveTail.linesN', '{{count}} 行', { count: 50 }) },
      { value: '100', label: t('liveTail.linesN', '{{count}} 行', { count: 100 }) },
      { value: '300', label: t('liveTail.linesN', '{{count}} 行', { count: 300 }) },
      { value: '500', label: t('liveTail.linesN', '{{count}} 行', { count: 500 }) },
    ],
    [t],
  );

  useEffect(() => {
    if (!selectedHostId && hosts[0]) {
      setSelectedHostId(String(hosts[0].id));
    }
  }, [hosts, selectedHostId]);

  useEffect(() => {
    return () => {
      void invoke('live_tail_stop', { streamId: streamIdRef.current }).catch(() => {});
    };
  }, []);

  const handleAddTarget = useCallback(() => {
    const hostId = Number(selectedHostId);
    const trimmedPath = logPathInput.trim();
    if (!selectedHostId || Number.isNaN(hostId) || !trimmedPath) return;
    const host = hosts.find((h) => h.id === hostId);
    if (!host) return;

    setTargets((prev) => {
      if (prev.some((item) => item.hostId === hostId && item.path === trimmedPath)) {
        return prev;
      }
      return [
        ...prev,
        {
          targetId: `${hostId}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
          hostId,
          hostName: host.name,
          path: trimmedPath,
          status: 'idle',
        },
      ];
    });
  }, [selectedHostId, logPathInput, hosts]);

  const handleRemoveTarget = useCallback((targetId: string) => {
    setTargets((prev) => prev.filter((item) => item.targetId !== targetId));
  }, []);

  const handleStart = useCallback(async () => {
    if (targets.length === 0) return;
    setStreamError(null);
    setIsStreaming(true);
    setTargets((prev) => prev.map((item) => ({ ...item, status: 'connecting', errorMsg: undefined })));

    const channel = new Channel<LiveTailEvent>();
    channel.onmessage = (evt) => {
      if (evt.kind === 'line') {
        const entry: TailLogEntry = {
          id: seqRef.current++,
          targetId: evt.targetId,
          hostId: evt.hostId,
          hostName: evt.hostName,
          path: evt.path,
          line: evt.line,
          timestampMs: evt.timestampMs,
        };
        setLogs((prev) => {
          const next = [...prev, entry];
          return next.length > MAX_LOG_ENTRIES ? next.slice(next.length - MAX_LOG_ENTRIES) : next;
        });
      } else if (evt.kind === 'status') {
        setTargets((prev) =>
          prev.map((item) =>
            item.targetId === evt.targetId
              ? {
                  ...item,
                  status: evt.status,
                  errorMsg: evt.message ?? undefined,
                }
              : item,
          ),
        );
      }
    };

    try {
      await invoke('live_tail_start', {
        streamId: streamIdRef.current,
        targets: targets.map((item) => ({
          targetId: item.targetId,
          hostId: item.hostId,
          hostName: item.hostName,
          path: item.path,
        })),
        tailLines: Number(tailLines) || 50,
        onEvent: channel,
      });
    } catch (err) {
      setIsStreaming(false);
      setStreamError(err instanceof Error ? err.message : String(err));
    }
  }, [targets, tailLines]);

  const handleStop = useCallback(async () => {
    setIsStreaming(false);
    try {
      await invoke('live_tail_stop', { streamId: streamIdRef.current });
    } catch {
      // ignore
    }
    setTargets((prev) =>
      prev.map((item) => (item.status === 'error' ? item : { ...item, status: 'stopped' })),
    );
  }, []);

  const compiledFilterRegex = useMemo(() => {
    const q = filterQuery.trim();
    if (!q || !useRegexFilter) return null;
    try {
      return new RegExp(q, 'i');
    } catch {
      return null;
    }
  }, [filterQuery, useRegexFilter]);

  const compiledHighlightRegex = useMemo(() => {
    const p = highlightPattern.trim();
    if (!p) return null;
    try {
      return new RegExp(p, 'gi');
    } catch {
      return null;
    }
  }, [highlightPattern]);

  const filteredLogs = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    return logs.filter((entry) => {
      if (levelFilter !== 'ALL') {
        const upper = entry.line.toUpperCase();
        if (levelFilter === 'ERROR' && !upper.includes('ERROR') && !upper.includes('FATAL') && !upper.includes('EXCEPTION')) {
          return false;
        }
        if (levelFilter === 'WARN' && !upper.includes('WARN')) {
          return false;
        }
        if (levelFilter === 'INFO' && !upper.includes('INFO')) {
          return false;
        }
      }
      if (!q) return true;
      if (useRegexFilter) {
        return compiledFilterRegex ? compiledFilterRegex.test(entry.line) : true;
      }
      return (
        entry.line.toLowerCase().includes(q) ||
        entry.hostName.toLowerCase().includes(q) ||
        entry.path.toLowerCase().includes(q)
      );
    });
  }, [logs, levelFilter, filterQuery, useRegexFilter, compiledFilterRegex]);

  useEffect(() => {
    if (!autoScroll || !logViewportRef.current) return;
    logViewportRef.current.scrollTop = logViewportRef.current.scrollHeight;
  }, [filteredLogs, autoScroll]);

  const handleCopyVisible = useCallback(async () => {
    if (filteredLogs.length === 0) return;
    const text = filteredLogs
      .map((item) => `[${formatTime(item.timestampMs)}] [${item.hostName}] ${item.line}`)
      .join('\n');
    await navigator.clipboard.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }, [filteredLogs]);

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      {/* 顶部目标配置栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-52">
            <SelectMenu
              value={selectedHostId}
              options={hostOptions}
              placeholder={t('remotePicker.selectHost')}
              onChange={(val) => setSelectedHostId(val)}
            />
          </div>
          <input
            type="text"
            value={logPathInput}
            onChange={(e) => setLogPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isStreaming) handleAddTarget();
            }}
            placeholder={t('liveTail.pathPlaceholder')}
            className="h-8 w-64 rounded-md border border-border/70 bg-background px-2.5 font-mono text-ui-xs outline-none focus:border-accent"
          />
          <div className="w-28">
            <SelectMenu
              value={tailLines}
              options={tailLineOptions}
              onChange={(val) => setTailLines(val)}
            />
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={isStreaming || !selectedHostId || !logPathInput.trim()}
            onClick={handleAddTarget}
          >
            <Plus className="size-3.5" />
            <span>{t('liveTail.addTarget')}</span>
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          {!isStreaming ? (
            <Button
              type="button"
              size="sm"
              disabled={targets.length === 0}
              onClick={() => void handleStart()}
            >
              <Play className="size-3.5" />
              <span>{t('liveTail.start')}</span>
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={() => void handleStop()}
            >
              <Pause className="size-3.5" />
              <span>{t('liveTail.stop')}</span>
            </Button>
          )}
          <ControlHintTooltip title={t('liveTail.autoScroll')} side="bottom">
            <Button
              type="button"
              size="icon-sm"
              variant={autoScroll ? 'secondary' : 'outline'}
              onClick={() => setAutoScroll((v) => !v)}
            >
              <ArrowDownToLine className="size-3.5" />
            </Button>
          </ControlHintTooltip>
          <ControlHintTooltip title={t('liveTail.copyVisible')} side="bottom">
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              disabled={filteredLogs.length === 0}
              onClick={() => void handleCopyVisible()}
            >
              {copied ? <Check className="size-3.5 text-terminal-green" /> : <Copy className="size-3.5" />}
            </Button>
          </ControlHintTooltip>
          <ControlHintTooltip title={t('liveTail.clear')} side="bottom" align="end">
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              disabled={logs.length === 0}
              onClick={() => setLogs([])}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </ControlHintTooltip>
        </div>
      </div>

      {/* 已选目标标签条 */}
      {targets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border/40 bg-surface/40 px-3 py-1.5">
          {targets.map((target) => {
            const statusColor =
              target.status === 'streaming'
                ? 'bg-terminal-green'
                : target.status === 'connecting'
                  ? 'bg-warning animate-pulse'
                  : target.status === 'error'
                    ? 'bg-terminal-red'
                    : 'bg-foreground-subtlest';
            return (
              <div
                key={target.targetId}
                className={`${cn(
                  'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5',
                  getHostBadgeClass(target.hostId),
                )} text-ui-2xs`}
              >
                <span className={cn('size-1.5 rounded-full', statusColor)} />
                <span className="font-semibold">{target.hostName}</span>
                <span className="font-mono opacity-80">{target.path}</span>
                {target.errorMsg ? (
                  <ControlHintTooltip title={target.errorMsg} side="bottom">
                    <AlertCircle className="size-3 text-terminal-red" />
                  </ControlHintTooltip>
                ) : null}
                {!isStreaming ? (
                  <button
                    type="button"
                    onClick={() => handleRemoveTarget(target.targetId)}
                    className="ml-0.5 rounded p-0.5 hover:bg-background/40"
                    aria-label={t('liveTail.removeTarget')}
                  >
                    <X className="size-3" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* 过滤与高亮工具栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1">
            {(['ALL', 'ERROR', 'WARN', 'INFO'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setLevelFilter(lvl)}
                className={`${cn(
                  'h-6 rounded px-2 font-semibold transition-colors',
                  levelFilter === lvl
                    ? 'bg-selected text-foreground shadow-xs'
                    : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
                )} text-ui-2xs`}
              >
                {lvl === 'ALL' ? t('liveTail.levelAll', '全部') : lvl}
              </button>
            ))}
          </div>

          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2 size-3 text-foreground-subtlest" />
            <input
              type="text"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder={t('liveTail.filterPlaceholder')}
              className="h-6 w-52 rounded border border-border/70 bg-background pr-7 pl-6 font-mono text-ui-2xs outline-none focus:border-accent"
            />
            <ControlHintTooltip title={t('liveTail.regexMode')} side="bottom">
              <button
                type="button"
                onClick={() => setUseRegexFilter((v) => !v)}
                className={cn(
                  'absolute right-1 rounded p-0.5 transition-colors',
                  useRegexFilter
                    ? 'bg-terminal-blue/15 text-terminal-blue'
                    : 'text-foreground-subtlest hover:text-foreground',
                )}
              >
                <Regex className="size-3" />
              </button>
            </ControlHintTooltip>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-ui-2xs text-foreground-subtle">{t('liveTail.highlightLabel')}</span>
            <input
              type="text"
              value={highlightPattern}
              onChange={(e) => setHighlightPattern(e.target.value)}
              placeholder="ERROR|WARN|TraceId"
              className="h-6 w-56 rounded border border-border/70 bg-background px-2 font-mono text-ui-2xs outline-none focus:border-accent"
            />
          </div>
        </div>

        <div className="font-mono text-ui-2xs text-foreground-subtlest">
          {filteredLogs.length} / {logs.length}
        </div>
      </div>

      {streamError ? (
        <div className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-terminal-red/30 bg-terminal-red/10 px-3 py-2 text-ui-xs text-terminal-red">
          <AlertCircle className="size-4 shrink-0" />
          <span className="truncate">{streamError}</span>
        </div>
      ) : null}

      {/* 聚合日志时间线 */}
      <div ref={logViewportRef} className="min-h-0 flex-1 overflow-auto p-3 font-mono text-ui-2xs leading-relaxed">
        {filteredLogs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-foreground-subtlest">
            <Radio className="size-6 opacity-50" />
            <span className="font-sans text-ui-xs">
              {targets.length === 0 ? t('liveTail.emptyTargets') : t('liveTail.emptyLogs')}
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {filteredLogs.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start gap-2 rounded px-1.5 py-0.5 hover:bg-hover/40"
              >
                <span className="shrink-0 text-ui-xs text-foreground-subtlest select-none">
                  {formatTime(entry.timestampMs)}
                </span>
                <span
                  className={cn(
                    'shrink-0 rounded border px-1.5 py-0 text-ui-xs font-semibold',
                    getHostBadgeClass(entry.hostId),
                  )}
                >
                  {entry.hostName}
                </span>
                <span className="min-w-0 flex-1 break-all whitespace-pre-wrap text-foreground">
                  {renderHighlightedLine(entry.line, compiledHighlightRegex)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
});
