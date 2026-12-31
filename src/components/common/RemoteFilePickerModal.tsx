import { ArrowUp, FileText, Folder, RefreshCw, Server } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { SelectMenu } from '@/components/ui/SelectMenu';
import { Spinner } from '@/components/ui/spinner';
import { useHostsStore } from '@/hosts/HostsProvider';
import { cn } from '@/lib/utils';
import { useSftpStore } from '@/services/SftpProvider';
import {
  connectSftp,
  listRemoteDirectory,
  type RemoteFileItem,
} from '@/services/sftpService';

export interface RemoteFilePickedResult {
  hostId: number;
  hostName: string;
  remotePath: string;
  fileName: string;
}

export interface RemoteFilePickerModalProps {
  open: boolean;
  title: string;
  /** 可选扩展名过滤（如 ['.zip', '.jar']）；为空则显示全部文件 */
  acceptExtensions?: string[];
  onClose: () => void;
  onSelect: (result: RemoteFilePickedResult) => void;
}

function parentDirOf(path: string): string {
  const cleaned = path.replace(/\/+$/, '');
  if (!cleaned || cleaned === '/') return '/';
  const idx = cleaned.lastIndexOf('/');
  if (idx <= 0) return '/';
  return cleaned.slice(0, idx);
}

export const RemoteFilePickerModal = memo(function RemoteFilePickerModal({
  open,
  title,
  acceptExtensions,
  onClose,
  onSelect,
}: RemoteFilePickerModalProps) {
  const { t } = useTranslation();
  const { hosts } = useHostsStore();
  const { sessions, activeSession } = useSftpStore();

  const hostOptions = useMemo(() => {
    const activeIds = new Set(sessions.map((s) => s.hostId));
    return hosts.map((h) => ({
      value: String(h.id),
      label: activeIds.has(h.id) ? `${h.name} (${t('remotePicker.connected')})` : h.name,
      description: `${h.username}@${h.host}:${h.port}`,
    }));
  }, [hosts, sessions, t]);

  const [selectedHostId, setSelectedHostId] = useState<string>('');
  const [currentPath, setCurrentPath] = useState<string>('/');
  const [pathDraft, setPathDraft] = useState<string>('/');
  const [entries, setEntries] = useState<RemoteFileItem[]>([]);
  const [selectedItem, setSelectedItem] = useState<RemoteFileItem | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 目录加载请求序号：快速切换主机/路径时只采纳最后一次请求的响应 */
  const loadSeqRef = useRef(0);

  const loadDirectory = useCallback(
    async (hostIdStr: string, targetPath: string) => {
      const hostIdNum = Number(hostIdStr);
      if (!hostIdStr || Number.isNaN(hostIdNum)) return;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      setSelectedItem(null);
      try {
        await connectSftp(hostIdStr, hostIdNum);
        if (seq !== loadSeqRef.current) return;
        const list = await listRemoteDirectory(hostIdStr, targetPath);
        if (seq !== loadSeqRef.current) return;
        const sorted = [...list].sort((a, b) => {
          if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        setEntries(sorted);
        setCurrentPath(targetPath);
        setPathDraft(targetPath);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [],
  );

  /** 本次打开周期是否已完成默认主机初始化（避免打开期间会话更新反复重置选择） */
  const openInitHandledRef = useRef(false);

  // 弹窗打开期间初始化默认选中主机与路径（每个打开周期仅一次；关闭时作废在途加载）
  useEffect(() => {
    if (!open) {
      openInitHandledRef.current = false;
      loadSeqRef.current += 1;
      return;
    }
    if (openInitHandledRef.current) return;
    const preferred =
      activeSession?.hostId ??
      sessions[0]?.hostId ??
      hosts[0]?.id;
    if (preferred === undefined) return;
    openInitHandledRef.current = true;
    setError(null);
    setSelectedItem(null);
    setSelectedHostId(String(preferred));
    const matchedSession = sessions.find((s) => s.hostId === preferred);
    const initPath = matchedSession?.currentPath || '/';
    setCurrentPath(initPath);
    setPathDraft(initPath);
    void loadDirectory(String(preferred), initPath);
  }, [open, activeSession, sessions, hosts, loadDirectory]);

  useEffect(
    () => () => {
      loadSeqRef.current += 1;
    },
    [],
  );

  const filteredEntries = useMemo(() => {
    if (!acceptExtensions || acceptExtensions.length === 0) return entries;
    const lowerExts = acceptExtensions.map((e) => e.toLowerCase());
    return entries.filter((item) => {
      if (item.is_dir) return true;
      const lowerName = item.name.toLowerCase();
      return lowerExts.some((ext) => lowerName.endsWith(ext));
    });
  }, [entries, acceptExtensions]);

  const handleConfirm = useCallback(() => {
    if (!selectedItem || selectedItem.is_dir || !selectedHostId) return;
    const hostIdNum = Number(selectedHostId);
    const host = hosts.find((h) => h.id === hostIdNum);
    onSelect({
      hostId: hostIdNum,
      hostName: host?.name ?? selectedHostId,
      remotePath: selectedItem.path,
      fileName: selectedItem.name,
    });
    onClose();
  }, [selectedItem, selectedHostId, hosts, onSelect, onClose]);

  if (!open) return null;

  return (
    <Modal
      title={title}
      onClose={onClose}
      className="flex h-[min(78vh,620px)] w-[min(90vw,700px)] flex-col overflow-hidden p-0"
    >
      {/* 主机选择与路径栏 */}
      <div className="flex flex-col gap-2 border-b border-border/60 bg-surface/50 px-4 py-3">
        <div className="flex items-center gap-2">
          <Server className="size-4 shrink-0 text-foreground-subtle" />
          <div className="min-w-0 flex-1">
            <SelectMenu
              value={selectedHostId}
              options={hostOptions}
              placeholder={t('remotePicker.selectHost')}
              onChange={(val) => {
                setSelectedHostId(val);
                const s = sessions.find((item) => String(item.hostId) === val);
                const nextPath = s?.currentPath || '/';
                setCurrentPath(nextPath);
                setPathDraft(nextPath);
                void loadDirectory(val, nextPath);
              }}
            />
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <ControlHintTooltip title={t('remotePicker.parentDir')} side="bottom">
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              disabled={loading || currentPath === '/'}
              onClick={() => void loadDirectory(selectedHostId, parentDirOf(currentPath))}
              aria-label={t('remotePicker.parentDir')}
              className="size-7"
            >
              <ArrowUp className="size-3.5" />
            </Button>
          </ControlHintTooltip>

          <input
            type="text"
            value={pathDraft}
            onChange={(e) => setPathDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && pathDraft.trim()) {
                void loadDirectory(selectedHostId, pathDraft.trim());
              }
            }}
            className="h-7 min-w-0 flex-1 rounded-md border border-border/70 bg-background px-2.5 font-mono text-ui-xs text-foreground outline-none focus:border-accent"
          />

          <ControlHintTooltip title={t('remotePicker.refresh')} side="bottom">
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              disabled={loading || !selectedHostId}
              onClick={() => void loadDirectory(selectedHostId, pathDraft.trim() || '/')}
              aria-label={t('remotePicker.refresh')}
              className="size-7"
            >
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            </Button>
          </ControlHintTooltip>
        </div>
      </div>

      {/* 文件列表 */}
      <div className="relative min-h-0 flex-1 overflow-y-auto p-2">
        {hosts.length === 0 ? (
          <div className="flex h-full items-center justify-center text-ui-sm text-foreground-subtle">
            {t('remotePicker.noHosts')}
          </div>
        ) : error ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <p className="max-w-md text-ui-xs text-terminal-red break-all">{error}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void loadDirectory(selectedHostId, currentPath)}
            >
              {t('remotePicker.retry')}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {filteredEntries.map((item) => {
              const selected = selectedItem?.path === item.path;
              return (
                <div
                  key={item.path}
                  onClick={() => {
                    if (item.is_dir) {
                      void loadDirectory(selectedHostId, item.path);
                    } else {
                      setSelectedItem(item);
                    }
                  }}
                  onDoubleClick={() => {
                    if (!item.is_dir) {
                      setSelectedItem(item);
                      const hostIdNum = Number(selectedHostId);
                      const host = hosts.find((h) => h.id === hostIdNum);
                      onSelect({
                        hostId: hostIdNum,
                        hostName: host?.name ?? selectedHostId,
                        remotePath: item.path,
                        fileName: item.name,
                      });
                      onClose();
                    }
                  }}
                  className={cn(
                    'flex h-8 cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 text-ui-xs transition-colors select-none',
                    selected
                      ? 'bg-accent/15 text-foreground'
                      : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {item.is_dir ? (
                      <Folder className="size-4 shrink-0 text-terminal-yellow" />
                    ) : (
                      <FileText className="size-4 shrink-0 text-terminal-blue" />
                    )}
                    <span className="truncate font-mono">{item.name}</span>
                  </div>
                  {!item.is_dir ? (
                    <span className="shrink-0 font-mono text-ui-2xs text-foreground-subtlest">
                      {item.size}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {loading ? (
          <div className="absolute inset-0 flex items-center justify-center bg-popover/70 backdrop-blur-[1px]">
            <Spinner className="size-5" />
          </div>
        ) : null}
      </div>

      {/* 底部确认栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-surface/50 px-4 py-2.5">
        <span className="truncate font-mono text-ui-xs text-foreground-subtle">
          {selectedItem ? selectedItem.path : t('remotePicker.pickHint')}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!selectedItem || selectedItem.is_dir}
            onClick={handleConfirm}
          >
            {t('common.confirm')}
          </Button>
        </div>
      </div>
    </Modal>
  );
});
