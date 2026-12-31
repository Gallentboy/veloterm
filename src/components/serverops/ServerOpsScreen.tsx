import {
  Activity,
  AlertCircle,
  Box,
  CalendarClock,
  CheckCircle2,
  Cpu,
  Edit2,
  FileCode2,
  FileText,
  Flame,
  Globe,
  HardDrive,
  Network,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Server,
  Shield,
  Skull,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { SelectMenu } from '@/components/ui/SelectMenu';
import { Spinner } from '@/components/ui/spinner';
import { useHostsStore } from '@/hosts/HostsProvider';
import { cn } from '@/lib/utils';

type OpsTab = 'ports' | 'systemd' | 'docker' | 'nginx' | 'jvm' | 'crontab' | 'disk';

interface CrontabEntry {
  id: string;
  source: string;
  lineIndex: number;
  rawLine: string;
  enabled: boolean;
  schedule: string;
  command: string;
  user: string | null;
  description: string;
  nextRunsMs: number[];
  editable: boolean;
}

interface CrontabOverview {
  entries: CrontabEntry[];
  rawUserCrontab: string;
}

interface CrontabPreviewResult {
  description: string;
  nextRunsMs: number[];
}

interface JvmProcessInfo {
  pid: number;
  mainClass: string;
  args: string;
}

interface JvmGcStats {
  s0: string;
  s1: string;
  eden: string;
  old: string;
  metaspace: string;
  ccs: string;
  ygc: string;
  ygct: string;
  fgc: string;
  fgct: string;
  gct: string;
  raw: string;
}

interface JvmHotThread {
  tid: number;
  nidHex: string;
  cpuPercent: string;
  state: string;
  threadName: string;
  stackPreview: string;
}

interface JvmDiagnosisReport {
  pid: number;
  gc: JvmGcStats | null;
  hotThreads: JvmHotThread[];
  deadlockDetected: boolean;
  jstackFull: string;
  jmapHistoTop: string;
}

interface NginxLocationInfo {
  path: string;
  proxyPass: string | null;
  root: string | null;
  alias: string | null;
}

interface NginxServerBlock {
  serverNames: string[];
  listens: string[];
  ssl: boolean;
  sslCert: string | null;
  sourceFile: string;
  locations: NginxLocationInfo[];
}

interface NginxUpstreamServer {
  addr: string;
  params: string;
}

interface NginxUpstreamBlock {
  name: string;
  servers: NginxUpstreamServer[];
  sourceFile: string;
}

interface NginxOverview {
  version: string;
  configTestOk: boolean;
  configTestOutput: string;
  servers: NginxServerBlock[];
  upstreams: NginxUpstreamBlock[];
  configFiles: string[];
}

interface NginxActionResult {
  ok: boolean;
  output: string;
}

interface DockerContainerInfo {
  runtime: 'docker' | 'podman';
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
  cpuPercent: string;
  memUsage: string;
  memPercent: string;
}

interface ListeningPortInfo {
  proto: string;
  localAddr: string;
  pid: number | null;
  process: string;
}

interface ProcessInfo {
  pid: number;
  user: string;
  cpu: string;
  mem: string;
  rssKb: number;
  command: string;
}

interface SystemdUnitInfo {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
}

interface DiskMountInfo {
  filesystem: string;
  size: string;
  used: string;
  avail: string;
  usePercent: number;
  inodePercent: number | null;
  mountedOn: string;
}

interface DirUsageItem {
  size: string;
  path: string;
}

interface ServerDiskOverview {
  mounts: DiskMountInfo[];
  topDirs: DirUsageItem[];
}

export const ServerOpsScreen = memo(function ServerOpsScreen() {
  const { t } = useTranslation();
  const { hosts } = useHostsStore();
  const [selectedHostId, setSelectedHostId] = useState<string>(() =>
    hosts[0] ? String(hosts[0].id) : '',
  );
  const [activeTab, setActiveTab] = useState<OpsTab>('ports');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [ports, setPorts] = useState<ListeningPortInfo[]>([]);
  const [processes, setProcesses] = useState<ProcessInfo[]>([]);
  const [units, setUnits] = useState<SystemdUnitInfo[]>([]);
  const [diskOverview, setDiskOverview] = useState<ServerDiskOverview | null>(null);
  const [scanPath, setScanPath] = useState('/var/log');
  const [containers, setContainers] = useState<DockerContainerInfo[]>([]);
  const [dockerLogsTarget, setDockerLogsTarget] = useState<DockerContainerInfo | null>(null);
  const [dockerLogsText, setDockerLogsText] = useState('');
  const [dockerLogsLoading, setDockerLogsLoading] = useState(false);
  const [nginxOverview, setNginxOverview] = useState<NginxOverview | null>(null);
  const [nginxActionBusy, setNginxActionBusy] = useState(false);
  const [nginxFeedback, setNginxFeedback] = useState<NginxActionResult | null>(null);
  const [nginxEditingPath, setNginxEditingPath] = useState<string | null>(null);
  const [nginxEditingContent, setNginxEditingContent] = useState('');
  const [nginxEditorLoading, setNginxEditorLoading] = useState(false);
  const [nginxSaving, setNginxSaving] = useState(false);
  const [jvmProcesses, setJvmProcesses] = useState<JvmProcessInfo[]>([]);
  const [selectedJvmPid, setSelectedJvmPid] = useState<number | null>(null);
  const [jvmReport, setJvmReport] = useState<JvmDiagnosisReport | null>(null);
  const [jvmDiagLoading, setJvmDiagLoading] = useState(false);
  const [jvmSubTab, setJvmSubTab] = useState<'hot' | 'jstack' | 'histo'>('hot');
  const [crontabOverview, setCrontabOverview] = useState<CrontabOverview | null>(null);
  const [cronEditingLine, setCronEditingLine] = useState<number | null>(null);
  const [cronSchedule, setCronSchedule] = useState('*/5 * * * *');
  const [cronCommand, setCronCommand] = useState('');
  const [cronPreview, setCronPreview] = useState<CrontabPreviewResult | null>(null);
  const [cronPreviewError, setCronPreviewError] = useState<string | null>(null);
  const [cronSaving, setCronSaving] = useState(false);
  const [cronDeleteTarget, setCronDeleteTarget] = useState<CrontabEntry | null>(null);

  const [journalUnit, setJournalUnit] = useState<string | null>(null);
  const [journalText, setJournalText] = useState('');
  const [journalLoading, setJournalLoading] = useState(false);

  const [killConfirm, setKillConfirm] = useState<{
    pid: number;
    label: string;
    force: boolean;
  } | null>(null);
  const [killBusy, setKillBusy] = useState(false);

  const hostOptions = useMemo(
    () =>
      hosts.map((h) => ({
        value: String(h.id),
        label: h.name,
        description: `${h.username}@${h.host}:${h.port}`,
      })),
    [hosts],
  );

  const loadCurrentTab = useCallback(async () => {
    const hostId = Number(selectedHostId);
    if (!selectedHostId || Number.isNaN(hostId)) return;
    setLoading(true);
    setError(null);
    try {
      if (activeTab === 'ports') {
        const [pList, procList] = await Promise.all([
          invoke<ListeningPortInfo[]>('server_ops_ports', { hostId }),
          invoke<ProcessInfo[]>('server_ops_processes', { hostId }),
        ]);
        setPorts(pList);
        setProcesses(procList);
      } else if (activeTab === 'systemd') {
        const list = await invoke<SystemdUnitInfo[]>('server_ops_systemd_list', { hostId });
        setUnits(list);
      } else if (activeTab === 'docker') {
        const list = await invoke<DockerContainerInfo[]>('server_ops_docker_list', { hostId });
        setContainers(list);
      } else if (activeTab === 'nginx') {
        const res = await invoke<NginxOverview>('server_ops_nginx_overview', { hostId });
        setNginxOverview(res);
      } else if (activeTab === 'jvm') {
        const list = await invoke<JvmProcessInfo[]>('server_ops_jvm_list', { hostId });
        setJvmProcesses(list);
      } else if (activeTab === 'crontab') {
        const res = await invoke<CrontabOverview>('server_ops_crontab_list', { hostId });
        setCrontabOverview(res);
      } else {
        const res = await invoke<ServerDiskOverview>('server_ops_disk_overview', {
          hostId,
          scanPath: scanPath.trim() || null,
        });
        setDiskOverview(res);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [selectedHostId, activeTab, scanPath]);

  useEffect(() => {
    if (selectedHostId) {
      void loadCurrentTab();
    }
  }, [selectedHostId, activeTab, loadCurrentTab]);

  const handleKillConfirm = useCallback(async () => {
    if (!killConfirm || !selectedHostId) return;
    setKillBusy(true);
    try {
      await invoke('server_ops_kill_pid', {
        hostId: Number(selectedHostId),
        pid: killConfirm.pid,
        force: killConfirm.force,
      });
      setKillConfirm(null);
      await loadCurrentTab();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setKillConfirm(null);
    } finally {
      setKillBusy(false);
    }
  }, [killConfirm, selectedHostId, loadCurrentTab]);

  const handleSystemdAction = useCallback(
    async (unit: string, action: 'start' | 'stop' | 'restart' | 'reload') => {
      if (!selectedHostId) return;
      setLoading(true);
      setError(null);
      try {
        await invoke('server_ops_systemd_action', {
          hostId: Number(selectedHostId),
          unit,
          action,
        });
        await loadCurrentTab();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    },
    [selectedHostId, loadCurrentTab],
  );

  const handleViewJournal = useCallback(
    async (unit: string) => {
      if (!selectedHostId) return;
      setJournalUnit(unit);
      setJournalLoading(true);
      try {
        const logs = await invoke<string>('server_ops_journal_tail', {
          hostId: Number(selectedHostId),
          unit,
          lines: 200,
        });
        setJournalText(logs);
      } catch (err) {
        setJournalText(err instanceof Error ? err.message : String(err));
      } finally {
        setJournalLoading(false);
      }
    },
    [selectedHostId],
  );

  const handleDockerAction = useCallback(
    async (container: DockerContainerInfo, action: 'start' | 'stop' | 'restart') => {
      if (!selectedHostId) return;
      setLoading(true);
      setError(null);
      try {
        await invoke('server_ops_docker_action', {
          hostId: Number(selectedHostId),
          runtime: container.runtime,
          containerId: container.id,
          action,
        });
        await loadCurrentTab();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    },
    [selectedHostId, loadCurrentTab],
  );

  const handleViewDockerLogs = useCallback(
    async (container: DockerContainerInfo) => {
      if (!selectedHostId) return;
      setDockerLogsTarget(container);
      setDockerLogsLoading(true);
      try {
        const logs = await invoke<string>('server_ops_docker_logs', {
          hostId: Number(selectedHostId),
          runtime: container.runtime,
          containerId: container.id,
          lines: 200,
        });
        setDockerLogsText(logs);
      } catch (err) {
        setDockerLogsText(err instanceof Error ? err.message : String(err));
      } finally {
        setDockerLogsLoading(false);
      }
    },
    [selectedHostId],
  );

  const handleEnterContainerShell = useCallback(
    (container: DockerContainerInfo) => {
      const hostId = Number(selectedHostId);
      if (!hostId || Number.isNaN(hostId)) return;
      const host = hosts.find((h) => h.id === hostId);
      window.dispatchEvent(
        new CustomEvent('veloterm:open-container-shell', {
          detail: {
            hostId,
            hostName: host?.name ?? String(hostId),
            containerId: container.id,
            containerName: container.name,
            runtime: container.runtime,
          },
        }),
      );
    },
    [selectedHostId, hosts],
  );

  const handleNginxTest = useCallback(async () => {
    if (!selectedHostId) return;
    setNginxActionBusy(true);
    try {
      const res = await invoke<NginxActionResult>('server_ops_nginx_test', {
        hostId: Number(selectedHostId),
      });
      setNginxFeedback(res);
    } catch (err) {
      setNginxFeedback({ ok: false, output: err instanceof Error ? err.message : String(err) });
    } finally {
      setNginxActionBusy(false);
    }
  }, [selectedHostId]);

  const handleNginxReload = useCallback(async () => {
    if (!selectedHostId) return;
    setNginxActionBusy(true);
    try {
      const res = await invoke<NginxActionResult>('server_ops_nginx_reload', {
        hostId: Number(selectedHostId),
      });
      setNginxFeedback(res);
      if (res.ok) {
        await loadCurrentTab();
      }
    } catch (err) {
      setNginxFeedback({ ok: false, output: err instanceof Error ? err.message : String(err) });
    } finally {
      setNginxActionBusy(false);
    }
  }, [selectedHostId, loadCurrentTab]);

  const handleNginxOpenFile = useCallback(
    async (path: string) => {
      if (!selectedHostId) return;
      setNginxEditingPath(path);
      setNginxEditorLoading(true);
      try {
        const content = await invoke<string>('server_ops_nginx_read_file', {
          hostId: Number(selectedHostId),
          path,
        });
        setNginxEditingContent(content);
      } catch (err) {
        setNginxEditingContent(err instanceof Error ? err.message : String(err));
      } finally {
        setNginxEditorLoading(false);
      }
    },
    [selectedHostId],
  );

  const handleNginxSaveFile = useCallback(async () => {
    if (!selectedHostId || !nginxEditingPath) return;
    setNginxSaving(true);
    try {
      const res = await invoke<NginxActionResult>('server_ops_nginx_save_file', {
        hostId: Number(selectedHostId),
        path: nginxEditingPath,
        content: nginxEditingContent,
      });
      setNginxFeedback(res);
      if (res.ok) {
        await loadCurrentTab();
      }
    } catch (err) {
      setNginxFeedback({ ok: false, output: err instanceof Error ? err.message : String(err) });
    } finally {
      setNginxSaving(false);
    }
  }, [selectedHostId, nginxEditingPath, nginxEditingContent, loadCurrentTab]);

  const handleJvmDiagnose = useCallback(
    async (pid: number, includeHisto = false) => {
      if (!selectedHostId) return;
      setSelectedJvmPid(pid);
      setJvmDiagLoading(true);
      setError(null);
      try {
        const report = await invoke<JvmDiagnosisReport>('server_ops_jvm_diagnose', {
          hostId: Number(selectedHostId),
          pid,
          includeHisto,
        });
        setJvmReport(report);
        if (includeHisto && report.jmapHistoTop) {
          setJvmSubTab('histo');
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setJvmDiagLoading(false);
      }
    },
    [selectedHostId],
  );

  useEffect(() => {
    if (activeTab !== 'crontab') return;
    if (!cronSchedule.trim()) {
      setCronPreview(null);
      setCronPreviewError(null);
      return;
    }
    let cancelled = false;
    void invoke<CrontabPreviewResult>('server_ops_crontab_preview', { schedule: cronSchedule })
      .then((res) => {
        if (!cancelled) {
          setCronPreview(res);
          setCronPreviewError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setCronPreview(null);
          setCronPreviewError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, cronSchedule]);

  const handleCrontabSaveEntry = useCallback(async () => {
    if (!selectedHostId || !cronSchedule.trim() || !cronCommand.trim()) return;
    setCronSaving(true);
    setError(null);
    try {
      const lines = (crontabOverview?.rawUserCrontab ?? '').split('\n');
      const newLine = `${cronSchedule.trim()} ${cronCommand.trim()}`;
      if (cronEditingLine !== null && cronEditingLine >= 0 && cronEditingLine < lines.length) {
        lines[cronEditingLine] = newLine;
      } else {
        if (lines.length === 1 && lines[0] === '') lines[0] = newLine;
        else lines.push(newLine);
      }
      await invoke('server_ops_crontab_save_user', {
        hostId: Number(selectedHostId),
        rawCrontab: lines.join('\n'),
      });
      setCronEditingLine(null);
      setCronCommand('');
      await loadCurrentTab();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCronSaving(false);
    }
  }, [selectedHostId, cronSchedule, cronCommand, crontabOverview, cronEditingLine, loadCurrentTab]);

  const handleCrontabToggle = useCallback(
    async (entry: CrontabEntry) => {
      if (!selectedHostId || !entry.editable) return;
      setCronSaving(true);
      setError(null);
      try {
        const lines = (crontabOverview?.rawUserCrontab ?? '').split('\n');
        const idx = entry.lineIndex;
        if (idx >= 0 && idx < lines.length) {
          const cur = lines[idx].trimStart();
          lines[idx] = entry.enabled
            ? `# ${cur}`
            : cur.replace(/^#\s*/, '');
        }
        await invoke('server_ops_crontab_save_user', {
          hostId: Number(selectedHostId),
          rawCrontab: lines.join('\n'),
        });
        await loadCurrentTab();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setCronSaving(false);
      }
    },
    [selectedHostId, crontabOverview, loadCurrentTab],
  );

  const handleCrontabDeleteConfirm = useCallback(async () => {
    if (!selectedHostId || !cronDeleteTarget?.editable) return;
    setCronSaving(true);
    setError(null);
    try {
      const lines = (crontabOverview?.rawUserCrontab ?? '').split('\n');
      const idx = cronDeleteTarget.lineIndex;
      if (idx >= 0 && idx < lines.length) {
        lines.splice(idx, 1);
      }
      await invoke('server_ops_crontab_save_user', {
        hostId: Number(selectedHostId),
        rawCrontab: lines.join('\n'),
      });
      setCronDeleteTarget(null);
      await loadCurrentTab();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCronSaving(false);
    }
  }, [selectedHostId, cronDeleteTarget, crontabOverview, loadCurrentTab]);

  const filteredPorts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return ports;
    return ports.filter(
      (p) =>
        p.localAddr.toLowerCase().includes(q) ||
        p.process.toLowerCase().includes(q) ||
        String(p.pid ?? '').includes(q),
    );
  }, [ports, searchQuery]);

  const filteredProcesses = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return processes;
    return processes.filter(
      (p) =>
        p.command.toLowerCase().includes(q) ||
        p.user.toLowerCase().includes(q) ||
        String(p.pid).includes(q),
    );
  }, [processes, searchQuery]);

  const filteredUnits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return units;
    return units.filter(
      (u) =>
        u.unit.toLowerCase().includes(q) ||
        u.description.toLowerCase().includes(q) ||
        u.active.toLowerCase().includes(q),
    );
  }, [units, searchQuery]);

  const filteredContainers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return containers;
    return containers.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        c.state.toLowerCase().includes(q),
    );
  }, [containers, searchQuery]);

  const filteredNginxServers = useMemo(() => {
    const list = nginxOverview?.servers ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.serverNames.some((n) => n.toLowerCase().includes(q)) ||
        s.listens.some((l) => l.toLowerCase().includes(q)) ||
        s.sourceFile.toLowerCase().includes(q) ||
        s.locations.some(
          (loc) =>
            loc.path.toLowerCase().includes(q) ||
            (loc.proxyPass ?? '').toLowerCase().includes(q),
        ),
    );
  }, [nginxOverview, searchQuery]);

  const filteredNginxUpstreams = useMemo(() => {
    const list = nginxOverview?.upstreams ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.servers.some((s) => s.addr.toLowerCase().includes(q)),
    );
  }, [nginxOverview, searchQuery]);

  const filteredJvmProcesses = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return jvmProcesses;
    return jvmProcesses.filter(
      (p) =>
        String(p.pid).includes(q) ||
        p.mainClass.toLowerCase().includes(q) ||
        p.args.toLowerCase().includes(q),
    );
  }, [jvmProcesses, searchQuery]);

  const filteredCrontabEntries = useMemo(() => {
    const list = crontabOverview?.entries ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (e) =>
        e.schedule.toLowerCase().includes(q) ||
        e.command.toLowerCase().includes(q) ||
        e.source.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q),
    );
  }, [crontabOverview, searchQuery]);

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      {/* 顶部栏：主机选择 + Tab + 刷新 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <Server className="size-4 text-foreground-subtle" />
            <div className="w-56">
              <SelectMenu
                value={selectedHostId}
                options={hostOptions}
                placeholder={t('remotePicker.selectHost')}
                onChange={(val) => setSelectedHostId(val)}
              />
            </div>
          </div>

          <div className="h-4 w-px bg-border/60" />

          <div className="flex items-center gap-1">
            {(
              [
                { id: 'ports', label: t('serverOps.tabPorts'), icon: Network },
                { id: 'systemd', label: t('serverOps.tabSystemd'), icon: Activity },
                { id: 'docker', label: t('serverOps.tabDocker'), icon: Box },
                { id: 'nginx', label: t('serverOps.tabNginx'), icon: Globe },
                { id: 'jvm', label: t('serverOps.tabJvm'), icon: Flame },
                { id: 'crontab', label: t('serverOps.tabCrontab'), icon: CalendarClock },
                { id: 'disk', label: t('serverOps.tabDisk'), icon: HardDrive },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-ui-xs font-medium transition-colors select-none',
                    active
                      ? 'bg-selected text-foreground shadow-xs'
                      : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
                  )}
                >
                  <Icon className={cn('size-3.5', active ? 'text-terminal-blue' : 'text-foreground-subtle')} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative w-48">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-foreground-subtlest" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('serverOps.filterPlaceholder')}
              className="h-7 w-full rounded-md border border-border/70 bg-background pr-6 pl-8 text-ui-xs outline-none focus:border-accent"
            />
          </div>

          <ControlHintTooltip title={t('serverOps.refresh')} side="bottom" align="end">
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              disabled={loading || !selectedHostId}
              onClick={() => void loadCurrentTab()}
              aria-label={t('serverOps.refresh')}
              className="size-7"
            >
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            </Button>
          </ControlHintTooltip>
        </div>
      </div>

      {error ? (
        <div className="mx-4 mt-3 flex shrink-0 items-center justify-between gap-2 rounded-lg border border-terminal-red/30 bg-terminal-red/10 px-3 py-1.5 text-ui-xs text-terminal-red">
          <div className="flex items-center gap-1.5 truncate">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
          <button type="button" onClick={() => setError(null)}>
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {/* 主体内容 */}
      {!selectedHostId ? (
        <div className="flex flex-1 items-center justify-center text-ui-sm text-foreground-subtle">
          {t('remotePicker.noHosts')}
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col p-4">
          {loading ? (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/60 backdrop-blur-[1px]">
              <Spinner className="size-5" />
            </div>
          ) : null}

          {activeTab === 'ports' ? (
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-2">
              {/* 监听端口 */}
              <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                <div className="flex items-center justify-between border-b border-border/60 bg-surface/70 px-3 py-2 text-ui-xs font-semibold text-foreground">
                  <span>
                    {t('serverOps.listeningPorts')} ({filteredPorts.length})
                  </span>
                </div>
                <div className="min-h-0 flex-1 overflow-auto p-2">
                  <table className="w-full text-left font-mono text-ui-xs">
                    <thead className="text-ui-2xs text-foreground-subtlest">
                      <tr>
                        <th className="pb-1.5 pr-2">{t('serverOps.colProto', '协议')}</th>
                        <th className="pb-1.5 pr-2">{t('serverOps.colLocal', '本地地址')}</th>
                        <th className="pb-1.5 pr-2">{t('serverOps.colPidProcess', 'PID / 进程')}</th>
                        <th className="pb-1.5 text-right">{t('serverOps.action')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {filteredPorts.map((p, idx) => (
                        <tr key={`${p.proto}-${p.localAddr}-${idx}`} className="hover:bg-hover/50">
                          <td className="py-1.5 pr-2 text-terminal-blue">{p.proto}</td>
                          <td className="py-1.5 pr-2 text-foreground">{p.localAddr}</td>
                          <td className="py-1.5 pr-2 text-foreground-subtle">
                            {p.pid ? `${p.pid} (${p.process})` : '-'}
                          </td>
                          <td className="py-1.5 text-right">
                            {p.pid ? (
                              <ControlHintTooltip title={t('serverOps.killProcess')} side="left">
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  onClick={() =>
                                    setKillConfirm({
                                      pid: p.pid!,
                                      label: `${p.process} (PID ${p.pid})`,
                                      force: true,
                                    })
                                  }
                                  className="size-6 text-terminal-red hover:bg-terminal-red/15"
                                >
                                  <Skull className="size-3.5" />
                                </Button>
                              </ControlHintTooltip>
                            ) : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Top 进程 */}
              <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                <div className="flex items-center justify-between border-b border-border/60 bg-surface/70 px-3 py-2 text-ui-xs font-semibold text-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <Cpu className="size-3.5 text-terminal-blue" />
                    <span>
                      {t('serverOps.topProcesses')} ({filteredProcesses.length})
                    </span>
                  </span>
                </div>
                <div className="min-h-0 flex-1 overflow-auto p-2">
                  <table className="w-full text-left font-mono text-ui-xs">
                    <thead className="text-ui-2xs text-foreground-subtlest">
                      <tr>
                        <th className="pb-1.5 pr-2">PID</th>
                        <th className="pb-1.5 pr-2">CPU%</th>
                        <th className="pb-1.5 pr-2">MEM%</th>
                        <th className="pb-1.5 pr-2">{t('serverOps.colCommand', '命令')}</th>
                        <th className="pb-1.5 text-right">{t('serverOps.action')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {filteredProcesses.map((proc) => (
                        <tr key={proc.pid} className="hover:bg-hover/50">
                          <td className="py-1.5 pr-2 text-foreground-subtle">{proc.pid}</td>
                          <td className="py-1.5 pr-2 text-warning">{proc.cpu}</td>
                          <td className="py-1.5 pr-2 text-terminal-blue">{proc.mem}</td>
                          <td className="max-w-[220px] truncate py-1.5 pr-2 text-foreground">
                            {proc.command}
                          </td>
                          <td className="py-1.5 text-right">
                            <ControlHintTooltip title={t('serverOps.killProcess')} side="left">
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                onClick={() =>
                                  setKillConfirm({
                                    pid: proc.pid,
                                    label: `${proc.command.slice(0, 40)} (PID ${proc.pid})`,
                                    force: true,
                                  })
                                }
                                className="size-6 text-terminal-red hover:bg-terminal-red/15"
                              >
                                <Skull className="size-3.5" />
                              </Button>
                            </ControlHintTooltip>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : activeTab === 'systemd' ? (
            <div className="flex min-h-0 flex-1 gap-3">
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                <div className="min-h-0 flex-1 overflow-auto p-2">
                  <table className="w-full text-left text-ui-xs">
                    <thead className="text-ui-2xs text-foreground-subtlest">
                      <tr>
                        <th className="pb-1.5 pr-2">{t('serverOps.colUnit', '单元')}</th>
                        <th className="pb-1.5 pr-2">{t('serverOps.colState', '状态')}</th>
                        <th className="pb-1.5 pr-2">{t('serverOps.colDescription', '描述')}</th>
                        <th className="pb-1.5 text-right">{t('serverOps.action')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {filteredUnits.map((u) => (
                        <tr key={u.unit} className="hover:bg-hover/50">
                          <td className="py-1.5 pr-2 font-mono text-foreground">{u.unit}</td>
                          <td className="py-1.5 pr-2">
                            <span
                              className={cn(
                                'rounded px-1.5 py-0.5 text-ui-xs font-medium',
                                u.active === 'active'
                                  ? 'bg-terminal-green/15 text-terminal-green'
                                  : u.active === 'failed'
                                    ? 'bg-terminal-red/15 text-terminal-red'
                                    : 'bg-surface text-foreground-subtle',
                              )}
                            >
                              {u.active}/{u.sub}
                            </span>
                          </td>
                          <td className="max-w-[260px] truncate py-1.5 pr-2 text-foreground-subtle">
                            {u.description}
                          </td>
                          <td className="py-1.5 text-right">
                            <div className="inline-flex items-center gap-0.5">
                              <ControlHintTooltip title={t('serverOps.systemdStart', '启动')} side="top">
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  onClick={() => void handleSystemdAction(u.unit, 'start')}
                                  className="size-6 text-terminal-green"
                                >
                                  <Play className="size-3" />
                                </Button>
                              </ControlHintTooltip>
                              <ControlHintTooltip title={t('serverOps.systemdRestart', '重启')} side="top">
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  onClick={() => void handleSystemdAction(u.unit, 'restart')}
                                  className="size-6 text-terminal-blue"
                                >
                                  <RotateCw className="size-3" />
                                </Button>
                              </ControlHintTooltip>
                              <ControlHintTooltip title={t('serverOps.systemdStop', '停止')} side="top">
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  onClick={() => void handleSystemdAction(u.unit, 'stop')}
                                  className="size-6 text-terminal-red"
                                >
                                  <Square className="size-3" />
                                </Button>
                              </ControlHintTooltip>
                              <ControlHintTooltip title="journalctl" side="top">
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  onClick={() => void handleViewJournal(u.unit)}
                                  className="size-6 text-foreground-subtle"
                                >
                                  <FileText className="size-3" />
                                </Button>
                              </ControlHintTooltip>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {journalUnit ? (
                <div className="flex w-[420px] shrink-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                  <div className="flex items-center justify-between border-b border-border/60 bg-surface/70 px-3 py-2 text-ui-xs">
                    <span className="truncate font-mono font-semibold text-foreground">
                      journalctl: {journalUnit}
                    </span>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        onClick={() => void handleViewJournal(journalUnit)}
                        className="size-6"
                      >
                        <RefreshCw className={cn('size-3', journalLoading && 'animate-spin')} />
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        onClick={() => setJournalUnit(null)}
                        className="size-6"
                      >
                        <X className="size-3" />
                      </Button>
                    </div>
                  </div>
                  <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-ui-2xs leading-relaxed text-foreground-subtle whitespace-pre-wrap">
                    {journalText}
                  </pre>
                </div>
              ) : null}
            </div>
          ) : activeTab === 'docker' ? (
            <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                <div className="min-h-0 flex-1 overflow-auto">
                  <table className="w-full border-collapse text-left text-ui-xs">
                    <thead className="sticky top-0 bg-surface text-foreground-subtle">
                      <tr className="border-b border-border/50">
                        <th className="px-3 py-1.5 font-medium">{t('serverOps.containerName')}</th>
                        <th className="px-3 py-1.5 font-medium">{t('serverOps.containerImage')}</th>
                        <th className="px-3 py-1.5 font-medium">{t('serverOps.containerState')}</th>
                        <th className="px-3 py-1.5 font-medium">CPU / MEM</th>
                        <th className="px-3 py-1.5 font-medium">{t('serverOps.containerPorts')}</th>
                        <th className="px-3 py-1.5 text-right font-medium">{t('serverOps.action')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredContainers.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-3 py-6 text-center text-foreground-subtlest">
                            {t('serverOps.noContainers')}
                          </td>
                        </tr>
                      ) : (
                        filteredContainers.map((c) => (
                          <tr
                            key={`${c.runtime}-${c.id}`}
                            className="border-b border-border/30 hover:bg-hover/40"
                          >
                            <td className="px-3 py-1.5">
                              <div className="font-mono font-medium text-foreground">{c.name}</div>
                              <div className="font-mono text-ui-xs text-foreground-subtlest">
                                {c.runtime} · {c.id}
                              </div>
                            </td>
                            <td className="max-w-[180px] truncate px-3 py-1.5 font-mono text-foreground-subtle">
                              {c.image}
                            </td>
                            <td className="px-3 py-1.5">
                              <span
                                className={cn(
                                  'inline-block rounded px-1.5 py-0.5 text-ui-xs font-semibold',
                                  c.state === 'running'
                                    ? 'bg-terminal-green/15 text-terminal-green'
                                    : 'bg-surface text-foreground-subtlest',
                                )}
                              >
                                {c.state}
                              </span>
                              <div className="mt-0.5 max-w-[140px] truncate text-ui-xs text-foreground-subtlest">
                                {c.status}
                              </div>
                            </td>
                            <td className="px-3 py-1.5 font-mono text-ui-2xs text-foreground-subtle">
                              <div>CPU {c.cpuPercent}</div>
                              <div className="text-ui-xs text-foreground-subtlest">
                                {c.memPercent} ({c.memUsage})
                              </div>
                            </td>
                            <td className="max-w-[160px] truncate px-3 py-1.5 font-mono text-ui-2xs text-foreground-subtlest">
                              {c.ports || '-'}
                            </td>
                            <td className="px-3 py-1.5 text-right">
                              <div className="inline-flex items-center gap-0.5">
                                {c.state !== 'running' ? (
                                  <ControlHintTooltip title={t('serverOps.containerStart')} side="top">
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      onClick={() => void handleDockerAction(c, 'start')}
                                      className="size-6 text-terminal-green"
                                    >
                                      <Play className="size-3" />
                                    </Button>
                                  </ControlHintTooltip>
                                ) : null}
                                <ControlHintTooltip title={t('serverOps.containerRestart')} side="top">
                                  <Button
                                    type="button"
                                    size="icon-xs"
                                    variant="ghost"
                                    onClick={() => void handleDockerAction(c, 'restart')}
                                    className="size-6 text-terminal-blue"
                                  >
                                    <RotateCw className="size-3" />
                                  </Button>
                                </ControlHintTooltip>
                                {c.state === 'running' ? (
                                  <ControlHintTooltip title={t('serverOps.containerStop')} side="top">
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      onClick={() => void handleDockerAction(c, 'stop')}
                                      className="size-6 text-terminal-red"
                                    >
                                      <Square className="size-3" />
                                    </Button>
                                  </ControlHintTooltip>
                                ) : null}
                                <ControlHintTooltip title={t('serverOps.containerLogs')} side="top">
                                  <Button
                                    type="button"
                                    size="icon-xs"
                                    variant="ghost"
                                    onClick={() => void handleViewDockerLogs(c)}
                                    className="size-6 text-foreground-subtle"
                                  >
                                    <FileText className="size-3" />
                                  </Button>
                                </ControlHintTooltip>
                                {c.state === 'running' ? (
                                  <ControlHintTooltip title={t('serverOps.containerShell')} side="top">
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      onClick={() => handleEnterContainerShell(c)}
                                      className="size-6 text-terminal-blue"
                                    >
                                      <Terminal className="size-3" />
                                    </Button>
                                  </ControlHintTooltip>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {dockerLogsTarget ? (
                <div className="flex w-[440px] shrink-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                  <div className="flex items-center justify-between border-b border-border/60 bg-surface/70 px-3 py-2 text-ui-xs">
                    <span className="truncate font-mono font-semibold text-foreground">
                      {dockerLogsTarget.runtime} logs: {dockerLogsTarget.name}
                    </span>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        onClick={() => void handleViewDockerLogs(dockerLogsTarget)}
                        className="size-6"
                      >
                        <RefreshCw className={cn('size-3', dockerLogsLoading && 'animate-spin')} />
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        onClick={() => setDockerLogsTarget(null)}
                        className="size-6"
                      >
                        <X className="size-3" />
                      </Button>
                    </div>
                  </div>
                  <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-ui-2xs leading-relaxed text-foreground-subtle whitespace-pre-wrap">
                    {dockerLogsText}
                  </pre>
                </div>
              ) : null}
            </div>
          ) : activeTab === 'nginx' ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
              {/* 顶部状态与动作栏 */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-surface/40 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2 text-ui-xs">
                  <span className="font-mono font-semibold text-foreground">
                    {nginxOverview?.version || 'nginx'}
                  </span>
                  {nginxOverview ? (
                    <span
                      className={`${cn(
                        'inline-flex items-center gap-1 rounded px-2 py-0.5 font-semibold',
                        nginxOverview.configTestOk
                          ? 'bg-terminal-green/15 text-terminal-green'
                          : 'bg-terminal-red/15 text-terminal-red',
                      )} text-ui-2xs`}
                    >
                      {nginxOverview.configTestOk ? (
                        <CheckCircle2 className="size-3" />
                      ) : (
                        <AlertCircle className="size-3" />
                      )}
                      <span>
                        {nginxOverview.configTestOk
                          ? t('serverOps.nginxSyntaxOk')
                          : t('serverOps.nginxSyntaxErr')}
                      </span>
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={nginxActionBusy}
                    onClick={() => void handleNginxTest()}
                  >
                    <CheckCircle2 className="size-3.5 text-terminal-blue" />
                    <span>{t('serverOps.nginxTestBtn')}</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={nginxActionBusy}
                    onClick={() => void handleNginxReload()}
                  >
                    <RotateCw className={cn('size-3.5', nginxActionBusy && 'animate-spin')} />
                    <span>{t('serverOps.nginxReloadBtn')}</span>
                  </Button>
                </div>
              </div>

              {nginxFeedback ? (
                <div
                  className={cn(
                    'flex items-start justify-between gap-2 rounded-lg border px-3 py-2 text-ui-xs',
                    nginxFeedback.ok
                      ? 'border-terminal-green/30 bg-terminal-green/10 text-terminal-green'
                      : 'border-terminal-red/30 bg-terminal-red/10 text-terminal-red',
                  )}
                >
                  <pre className="min-w-0 flex-1 font-mono text-ui-2xs whitespace-pre-wrap">
                    {nginxFeedback.output ||
                      (nginxFeedback.ok
                        ? t('serverOps.nginxOk', '成功')
                        : t('serverOps.nginxFailed', '失败'))}
                  </pre>
                  <button
                    type="button"
                    onClick={() => setNginxFeedback(null)}
                    className="rounded p-0.5 hover:bg-background/40"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              ) : null}

              <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
                <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
                  {/* 虚拟主机列表 */}
                  <div className="flex flex-col gap-2">
                    <div className="text-ui-xs font-semibold text-foreground-subtle">
                      {t('serverOps.nginxServersTitle')} ({filteredNginxServers.length})
                    </div>
                    {filteredNginxServers.length === 0 ? (
                      <div className="rounded-xl border border-border/60 bg-surface/30 px-3 py-5 text-center text-ui-xs text-foreground-subtlest">
                        {t('serverOps.nginxNoServers')}
                      </div>
                    ) : (
                      filteredNginxServers.map((srv, idx) => (
                        <div
                          key={`${srv.sourceFile}-${idx}`}
                          className="flex flex-col gap-2 rounded-xl border border-border/70 bg-surface/40 p-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {(srv.serverNames.length > 0 ? srv.serverNames : ['_']).map((name) => (
                                <span
                                  key={name}
                                  className="rounded bg-terminal-blue/15 px-2 py-0.5 font-mono text-ui-2xs font-semibold text-terminal-blue"
                                >
                                  {name}
                                </span>
                              ))}
                              {srv.ssl ? (
                                <span className="inline-flex items-center gap-1 rounded bg-terminal-green/15 px-1.5 py-0.5 text-ui-xs font-semibold text-terminal-green">
                                  <Shield className="size-3" />
                                  HTTPS
                                </span>
                              ) : null}
                            </div>

                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() => void handleNginxOpenFile(srv.sourceFile)}
                              className="h-6 gap-1 px-2 text-ui-2xs text-foreground-subtle"
                            >
                              <FileCode2 className="size-3 text-terminal-blue" />
                              <span className="max-w-[220px] truncate font-mono">
                                {srv.sourceFile}
                              </span>
                            </Button>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 font-mono text-ui-2xs text-foreground-subtle">
                            <span className="text-foreground-subtlest">listen:</span>
                            {(srv.listens.length > 0 ? srv.listens : ['80']).map((l, i) => (
                              <span key={i} className="rounded bg-surface px-1.5 py-0.5">
                                {l}
                              </span>
                            ))}
                          </div>

                          {srv.locations.length > 0 ? (
                            <div className="flex flex-col gap-1 border-t border-border/40 pt-2 font-mono text-ui-2xs">
                              {srv.locations.map((loc, lidx) => (
                                <div
                                  key={`${loc.path}-${lidx}`}
                                  className="flex flex-wrap items-center justify-between gap-2 rounded px-1.5 py-0.5 hover:bg-hover/40"
                                >
                                  <span className="font-semibold text-foreground">{loc.path}</span>
                                  <span className="text-foreground-subtle">
                                    {loc.proxyPass
                                      ? `→ ${loc.proxyPass}`
                                      : loc.root
                                        ? `root ${loc.root}`
                                        : loc.alias
                                          ? `alias ${loc.alias}`
                                          : '-'}
                                  </span>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ))
                    )}
                  </div>

                  {/* Upstream 列表 */}
                  <div className="flex flex-col gap-2">
                    <div className="text-ui-xs font-semibold text-foreground-subtle">
                      {t('serverOps.nginxUpstreamsTitle')} ({filteredNginxUpstreams.length})
                    </div>
                    <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                      {filteredNginxUpstreams.map((up) => (
                        <div
                          key={up.name}
                          className="flex flex-col gap-1.5 rounded-xl border border-border/70 bg-surface/40 p-3"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-ui-xs font-semibold text-terminal-blue">
                              upstream {up.name}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleNginxOpenFile(up.sourceFile)}
                              className="max-w-[180px] truncate font-mono text-ui-xs text-foreground-subtlest hover:text-foreground"
                            >
                              {up.sourceFile}
                            </button>
                          </div>
                          <div className="flex flex-col gap-1 font-mono text-ui-2xs">
                            {up.servers.map((node, nidx) => (
                              <div
                                key={`${node.addr}-${nidx}`}
                                className="flex items-center justify-between gap-2 rounded bg-surface/70 px-2 py-1"
                              >
                                <span className="text-foreground">{node.addr}</span>
                                {node.params ? (
                                  <span className="text-ui-xs text-foreground-subtlest">
                                    {node.params}
                                  </span>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* 配置文件快捷入口 */}
                  {(nginxOverview?.configFiles.length ?? 0) > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="text-ui-xs font-semibold text-foreground-subtle">
                        {t('serverOps.nginxFilesTitle')}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {nginxOverview?.configFiles.map((filePath) => (
                          <button
                            key={filePath}
                            type="button"
                            onClick={() => void handleNginxOpenFile(filePath)}
                            className={`${cn(
                              'inline-flex items-center gap-1 rounded-md border px-2 py-1 font-mono transition-colors',
                              nginxEditingPath === filePath
                                ? 'border-terminal-blue bg-terminal-blue/15 text-terminal-blue'
                                : 'border-border/70 bg-surface/40 text-foreground-subtle hover:bg-hover hover:text-foreground',
                            )} text-ui-2xs`}
                          >
                            <FileCode2 className="size-3" />
                            <span>{filePath}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>

                {/* 右侧配置编辑抽屉 */}
                {nginxEditingPath ? (
                  <div className="flex w-[480px] shrink-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                    <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-surface/70 px-3 py-2 text-ui-xs">
                      <span className="min-w-0 flex-1 truncate font-mono font-semibold text-foreground">
                        {nginxEditingPath}
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="default"
                          disabled={nginxSaving || nginxEditorLoading}
                          onClick={() => void handleNginxSaveFile()}
                        >
                          <Save className="size-3" />
                          <span>{t('serverOps.nginxSaveAndTest')}</span>
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          onClick={() => setNginxEditingPath(null)}
                          className="size-6"
                        >
                          <X className="size-3" />
                        </Button>
                      </div>
                    </div>
                    {nginxEditorLoading ? (
                      <div className="flex flex-1 items-center justify-center">
                        <Spinner className="size-5" />
                      </div>
                    ) : (
                      <textarea
                        value={nginxEditingContent}
                        onChange={(e) => setNginxEditingContent(e.target.value)}
                        spellCheck={false}
                        className="min-h-0 flex-1 resize-none bg-background p-3 font-mono text-ui-2xs leading-relaxed text-foreground outline-none"
                      />
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          ) : activeTab === 'jvm' ? (
            <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
              {/* 左侧 jps 进程列表 */}
              <div className="flex w-[340px] shrink-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                <div className="border-b border-border/60 bg-surface/70 px-3 py-2 text-ui-xs font-semibold text-foreground">
                  {t('serverOps.jvmProcesses')} ({filteredJvmProcesses.length})
                </div>
                <div className="min-h-0 flex-1 divide-y divide-border/30 overflow-y-auto">
                  {filteredJvmProcesses.length === 0 ? (
                    <div className="px-3 py-8 text-center text-ui-xs text-foreground-subtlest">
                      {t('serverOps.jvmNoProcesses')}
                    </div>
                  ) : (
                    filteredJvmProcesses.map((proc) => {
                      const active = selectedJvmPid === proc.pid;
                      return (
                        <div
                          key={proc.pid}
                          className={cn(
                            'flex flex-col gap-1.5 p-3 transition-colors',
                            active ? 'bg-selected/60' : 'hover:bg-hover/40',
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="rounded bg-terminal-blue/15 px-1.5 py-0.5 font-mono text-ui-2xs font-semibold text-terminal-blue">
                              PID {proc.pid}
                            </span>
                            <div className="flex items-center gap-1">
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={jvmDiagLoading}
                                onClick={() => void handleJvmDiagnose(proc.pid, false)}
                              >
                                {t('serverOps.jvmDiagnose')}
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={jvmDiagLoading}
                                onClick={() => void handleJvmDiagnose(proc.pid, true)}
                              >
                                +Histo
                              </Button>
                            </div>
                          </div>
                          <div className="truncate font-mono text-ui-xs font-medium text-foreground">
                            {proc.mainClass}
                          </div>
                          {proc.args ? (
                            <div className="line-clamp-2 font-mono text-ui-xs text-foreground-subtlest">
                              {proc.args}
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* 右侧诊断详情 */}
              <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden rounded-xl border border-border/70 bg-surface/40 p-3">
                {jvmDiagLoading ? (
                  <div className="flex flex-1 items-center justify-center gap-2 text-ui-xs text-foreground-subtle">
                    <Spinner className="size-5" />
                    <span>{t('serverOps.jvmCollecting')}</span>
                  </div>
                ) : !jvmReport ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 text-foreground-subtlest">
                    <Flame className="size-6 opacity-50" />
                    <span className="text-ui-xs">{t('serverOps.jvmSelectHint')}</span>
                  </div>
                ) : (
                  <>
                    {jvmReport.deadlockDetected ? (
                      <div className="flex items-center gap-2 rounded-lg border border-terminal-red/40 bg-terminal-red/15 px-3 py-2 text-ui-xs font-semibold text-terminal-red">
                        <AlertCircle className="size-4 shrink-0" />
                        <span>{t('serverOps.jvmDeadlockDetected')}</span>
                      </div>
                    ) : null}

                    {/* jstat -gcutil 指标卡 */}
                    {jvmReport.gc ? (
                      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-6">
                        {[
                          { label: 'Eden (E)', val: `${jvmReport.gc.eden}%` },
                          { label: 'Old (O)', val: `${jvmReport.gc.old}%` },
                          { label: 'Metaspace (M)', val: `${jvmReport.gc.metaspace}%` },
                          { label: 'YGC / YGCT', val: `${jvmReport.gc.ygc} / ${jvmReport.gc.ygct}s` },
                          { label: 'FGC / FGCT', val: `${jvmReport.gc.fgc} / ${jvmReport.gc.fgct}s` },
                          { label: 'Total GCT', val: `${jvmReport.gc.gct}s` },
                        ].map((card) => (
                          <div
                            key={card.label}
                            className="flex flex-col gap-0.5 rounded-lg border border-border/60 bg-background/70 px-2.5 py-1.5"
                          >
                            <span className="text-ui-xs text-foreground-subtlest">
                              {card.label}
                            </span>
                            <span className="font-mono text-ui-xs font-semibold text-foreground">
                              {card.val}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {/* 诊断子视图切换 */}
                    <div className="flex items-center justify-between border-b border-border/50 pb-2">
                      <div className="flex items-center gap-1">
                        {(
                          [
                            { id: 'hot', label: `${t('serverOps.jvmHotThreads')} (${jvmReport.hotThreads.length})` },
                            { id: 'jstack', label: 'Full jstack' },
                            { id: 'histo', label: 'jmap -histo' },
                          ] as const
                        ).map((st) => (
                          <button
                            key={st.id}
                            type="button"
                            onClick={() => setJvmSubTab(st.id)}
                            className={cn(
                              'rounded px-2.5 py-1 text-ui-xs font-medium transition-colors',
                              jvmSubTab === st.id
                                ? 'bg-selected text-foreground shadow-xs'
                                : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
                            )}
                          >
                            {st.label}
                          </button>
                        ))}
                      </div>
                      <span className="font-mono text-ui-2xs text-foreground-subtlest">
                        PID {jvmReport.pid}
                      </span>
                    </div>

                    <div className="min-h-0 flex-1 overflow-auto">
                      {jvmSubTab === 'hot' ? (
                        jvmReport.hotThreads.length === 0 ? (
                          <div className="py-8 text-center text-ui-xs text-foreground-subtlest">
                            {t('serverOps.jvmNoHotThreads')}
                          </div>
                        ) : (
                          <div className="flex flex-col gap-2">
                            {jvmReport.hotThreads.map((th) => (
                              <div
                                key={th.tid}
                                className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-background/60 p-2.5"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs">
                                  <div className="flex items-center gap-2 font-mono">
                                    <span className="rounded bg-terminal-red/15 px-1.5 py-0.5 text-ui-2xs font-semibold text-terminal-red">
                                      CPU {th.cpuPercent}%
                                    </span>
                                    <span className="text-terminal-blue">
                                      tid={th.tid} (nid={th.nidHex})
                                    </span>
                                    <span className="font-semibold text-foreground">
                                      {th.threadName}
                                    </span>
                                  </div>
                                  <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle">
                                    {th.state}
                                  </span>
                                </div>
                                <pre className="overflow-x-auto font-mono text-ui-2xs leading-relaxed text-foreground-subtle whitespace-pre">
                                  {th.stackPreview}
                                </pre>
                              </div>
                            ))}
                          </div>
                        )
                      ) : jvmSubTab === 'jstack' ? (
                        <pre className="font-mono text-ui-2xs leading-relaxed text-foreground-subtle whitespace-pre-wrap">
                          {jvmReport.jstackFull || '-'}
                        </pre>
                      ) : (
                        <pre className="font-mono text-ui-2xs leading-relaxed text-foreground-subtle whitespace-pre-wrap">
                          {jvmReport.jmapHistoTop || t('serverOps.jvmHistoHint')}
                        </pre>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          ) : activeTab === 'crontab' ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
              {/* 新增 / 编辑定时任务栏 + 实时 Cron 推演 */}
              <div className="flex flex-col gap-2 rounded-xl border border-border/70 bg-surface/40 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={cronSchedule}
                    onChange={(e) => setCronSchedule(e.target.value)}
                    placeholder="*/5 * * * *"
                    className="h-8 w-44 rounded-md border border-border/70 bg-background px-2.5 font-mono text-ui-xs outline-none focus:border-terminal-blue"
                  />
                  <input
                    type="text"
                    value={cronCommand}
                    onChange={(e) => setCronCommand(e.target.value)}
                    placeholder={t('serverOps.cronCmdPlaceholder')}
                    className="h-8 min-w-[260px] flex-1 rounded-md border border-border/70 bg-background px-2.5 font-mono text-ui-xs outline-none focus:border-terminal-blue"
                  />
                  <Button
                    type="button"
                    size="sm"
                    disabled={cronSaving || !cronSchedule.trim() || !cronCommand.trim() || cronPreviewError !== null}
                    onClick={() => void handleCrontabSaveEntry()}
                  >
                    <Plus className="size-3.5" />
                    <span>
                      {cronEditingLine !== null ? t('serverOps.cronUpdateBtn') : t('serverOps.cronAddBtn')}
                    </span>
                  </Button>
                  {cronEditingLine !== null ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setCronEditingLine(null);
                        setCronCommand('');
                      }}
                    >
                      {t('common.cancel')}
                    </Button>
                  ) : null}
                </div>

                {cronPreviewError ? (
                  <div className="text-ui-2xs text-terminal-red">{cronPreviewError}</div>
                ) : cronPreview ? (
                  <div className="flex flex-wrap items-center gap-2 text-ui-2xs">
                    <span className="rounded bg-terminal-blue/15 px-2 py-0.5 font-semibold text-terminal-blue">
                      {cronPreview.description}
                    </span>
                    <span className="text-foreground-subtlest">{t('serverOps.cronNext5')}:</span>
                    {cronPreview.nextRunsMs.map((ms, idx) => (
                      <span
                        key={idx}
                        className="rounded bg-surface px-1.5 py-0.5 font-mono text-foreground-subtle"
                      >
                        {new Date(ms).toLocaleString()}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Crontab 任务列表 */}
              <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-border/70 bg-surface/40 p-3">
                {filteredCrontabEntries.length === 0 ? (
                  <div className="py-10 text-center text-ui-xs text-foreground-subtlest">
                    {t('serverOps.cronEmpty')}
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {filteredCrontabEntries.map((entry) => (
                      <div
                        key={entry.id}
                        className={cn(
                          'flex flex-col gap-1.5 rounded-xl border p-3 transition-colors',
                          entry.enabled
                            ? 'border-border/70 bg-background/60'
                            : 'border-border/40 bg-surface/30 opacity-65',
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={cn(
                                'rounded px-1.5 py-0.5 text-ui-xs font-semibold uppercase',
                                entry.enabled
                                  ? 'bg-terminal-green/15 text-terminal-green'
                                  : 'bg-surface text-foreground-subtlest',
                              )}
                            >
                              {entry.enabled ? t('serverOps.cronEnabled') : t('serverOps.cronDisabled')}
                            </span>
                            <span className="rounded bg-terminal-blue/15 px-2 py-0.5 font-mono text-ui-2xs font-semibold text-terminal-blue">
                              {entry.schedule}
                            </span>
                            <span className="text-ui-xs font-medium text-foreground">
                              {entry.description}
                            </span>
                            <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtlest">
                              {entry.source}
                              {entry.user ? ` (${entry.user})` : ''}
                            </span>
                          </div>

                          {entry.editable ? (
                            <div className="inline-flex items-center gap-0.5">
                              <ControlHintTooltip
                                title={entry.enabled ? t('serverOps.cronDisable') : t('serverOps.cronEnable')}
                                side="top"
                              >
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={cronSaving}
                                  onClick={() => void handleCrontabToggle(entry)}
                                  className={cn(
                                    'size-6',
                                    entry.enabled ? 'text-warning' : 'text-terminal-green',
                                  )}
                                >
                                  {entry.enabled ? <Pause className="size-3" /> : <Play className="size-3" />}
                                </Button>
                              </ControlHintTooltip>
                              <ControlHintTooltip title={t('serverOps.cronEdit')} side="top">
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  onClick={() => {
                                    setCronEditingLine(entry.lineIndex);
                                    setCronSchedule(entry.schedule);
                                    setCronCommand(entry.command);
                                  }}
                                  className="size-6 text-terminal-blue"
                                >
                                  <Edit2 className="size-3" />
                                </Button>
                              </ControlHintTooltip>
                              <ControlHintTooltip title={t('serverOps.cronDelete')} side="top">
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={cronSaving}
                                  onClick={() => setCronDeleteTarget(entry)}
                                  className="size-6 text-terminal-red"
                                >
                                  <Trash2 className="size-3" />
                                </Button>
                              </ControlHintTooltip>
                            </div>
                          ) : null}
                        </div>

                        <div className="rounded bg-surface/70 px-2.5 py-1.5 font-mono text-ui-2xs break-all text-foreground">
                          {entry.command}
                        </div>

                        {entry.nextRunsMs.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 text-ui-xs text-foreground-subtlest">
                            <span>{t('serverOps.cronNext5')}:</span>
                            {entry.nextRunsMs.map((ms, idx) => (
                              <span key={idx} className="rounded bg-surface px-1.5 py-0.5 font-mono">
                                {new Date(ms).toLocaleString()}
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
              {/* 挂载点空间与 inode */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                {(diskOverview?.mounts ?? []).map((m) => (
                  <div
                    key={`${m.filesystem}-${m.mountedOn}`}
                    className="flex flex-col gap-2 rounded-xl border border-border/70 bg-surface/40 p-3"
                  >
                    <div className="flex items-center justify-between text-ui-xs">
                      <span className="truncate font-mono font-semibold text-foreground">
                        {m.mountedOn}
                      </span>
                      <span
                        className={cn(
                          'font-mono font-semibold',
                          m.usePercent >= 85 ? 'text-terminal-red' : 'text-terminal-green',
                        )}
                      >
                        {m.usePercent}%
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface">
                      <div
                        className={cn(
                          'h-full rounded-full',
                          m.usePercent >= 85 ? 'bg-terminal-red' : 'bg-accent',
                        )}
                        style={{ width: `${Math.min(100, m.usePercent)}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between font-mono text-ui-2xs text-foreground-subtle">
                      <span>
                        {m.used} / {m.size} (Avail {m.avail})
                      </span>
                      {m.inodePercent !== null ? (
                        <span className={m.inodePercent >= 85 ? 'text-terminal-red' : undefined}>
                          Inode {m.inodePercent}%
                        </span>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>

              {/* 大目录扫描 */}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                <div className="flex items-center gap-2 border-b border-border/60 bg-surface/70 px-3 py-2">
                  <span className="text-ui-xs font-semibold text-foreground">
                    {t('serverOps.dirTopTitle')}
                  </span>
                  <input
                    type="text"
                    value={scanPath}
                    onChange={(e) => setScanPath(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void loadCurrentTab();
                    }}
                    className="h-7 w-56 rounded-md border border-border/70 bg-background px-2 font-mono text-ui-xs outline-none focus:border-accent"
                  />
                  <Button type="button" size="xs" variant="outline" onClick={() => void loadCurrentTab()}>
                    {t('serverOps.scanDir')}
                  </Button>
                </div>
                <div className="min-h-0 flex-1 overflow-auto p-3">
                  <div className="flex flex-col gap-1 font-mono text-ui-xs">
                    {(diskOverview?.topDirs ?? []).map((d) => (
                      <div
                        key={d.path}
                        className="flex items-center justify-between rounded px-2 py-1 hover:bg-hover/50"
                      >
                        <span className="truncate text-foreground">{d.path}</span>
                        <span className="shrink-0 font-semibold text-warning">{d.size}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={killConfirm !== null}
        title={t('serverOps.killConfirmTitle')}
        description={t('serverOps.killConfirmDesc')}
        detail={killConfirm?.label}
        confirmLabel={t('serverOps.killBtn')}
        busy={killBusy}
        onConfirm={() => void handleKillConfirm()}
        onCancel={() => setKillConfirm(null)}
      />

      <ConfirmDialog
        open={cronDeleteTarget !== null}
        title={t('serverOps.cronDeleteTitle')}
        description={t('serverOps.cronDeleteDesc')}
        detail={cronDeleteTarget ? `${cronDeleteTarget.schedule} ${cronDeleteTarget.command}` : undefined}
        confirmLabel={t('serverOps.cronDelete')}
        busy={cronSaving}
        onConfirm={() => void handleCrontabDeleteConfirm()}
        onCancel={() => setCronDeleteTarget(null)}
      />
    </section>
  );
});
