import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FileCode,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  PackageOpen,
  Plus,
  RefreshCw,
  Replace,
  RotateCcw,
  Save,
  Search,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RemoteFilePickerModal, type RemoteFilePickedResult } from '@/components/common/RemoteFilePickerModal';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { MonacoDocumentCard, disposeEditorModel } from '@/components/editor/MonacoDocumentCard';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Spinner } from '@/components/ui/spinner';
import { resolveLanguageIdWithContent } from '@/editor/languageMap';
import type { EditorFileDescriptor } from '@/editor/types';
import { useHostsStore } from '@/hosts/HostsProvider';
import { useDropTarget } from '@/hooks/useDropTarget';
import { cn } from '@/lib/utils';
import {
  connectSftp,
  downloadRemoteFile,
  uploadLocalFile,
  type TransferHandle,
  type TransferProgress,
} from '@/services/sftpService';

export interface ArchiveEntryNode {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  compressedSize: number;
  children?: ArchiveEntryNode[];
}

export interface ArchiveOverview {
  filePath: string;
  fileName: string;
  fileSize: number;
  format: string;
  readOnly: boolean;
  totalFiles: number;
  tree: ArchiveEntryNode[];
}

interface ArchiveEntryTextPayload {
  path: string;
  name: string;
  content: string;
  size: number;
}

interface ArchiveApplyResult {
  overview: ArchiveOverview;
  backupPath: string | null;
}

interface OpenTextTab {
  id: number;
  path: string;
  name: string;
  originalContent: string;
  currentContent: string;
  languageId: string;
  isNew: boolean;
}

interface PendingReplaceInfo {
  localPath: string;
  localName: string;
}

interface RemoteFileStat {
  size: number;
  modifiedAt: number;
}

type ArchiveSessionSource =
  | { kind: 'local' }
  | { kind: 'sftp'; hostId: number; hostName: string; remotePath: string };

interface ArchiveSessionDescriptor {
  id: number;
  /** 本地路径或 sftp://hostId:remotePath 唯一键 */
  sessionKey: string;
  filePath: string;
  fileName: string;
  source: ArchiveSessionSource;
  localCachePath?: string;
  format?: string;
  readOnly?: boolean;
  dirtyCount: number;
}

let nextArchiveSessionId = 1;
let cachedArchiveSessions: ArchiveSessionDescriptor[] = [];
let cachedActiveSessionId: number | null = null;

let nextVirtualTabId = 900_000;
const tabIdByArchiveAndPath = new Map<string, number>();

function getVirtualTabId(archivePath: string, entryPath: string): number {
  const key = `${archivePath}::${entryPath}`;
  const existing = tabIdByArchiveAndPath.get(key);
  if (existing !== undefined) return existing;
  nextVirtualTabId += 1;
  tabIdByArchiveAndPath.set(key, nextVirtualTabId);
  return nextVirtualTabId;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isPathDeleted(path: string, deletedSet: Set<string>): boolean {
  if (deletedSet.has(path)) return true;
  for (const del of deletedSet) {
    if (path.startsWith(`${del}/`)) return true;
  }
  return false;
}

function filterTreeNode(node: ArchiveEntryNode, query: string): ArchiveEntryNode | null {
  const q = query.trim().toLowerCase();
  if (!q) return node;
  const selfMatch = node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q);
  if (!node.isDir) {
    return selfMatch ? node : null;
  }
  const filteredChildren: ArchiveEntryNode[] = [];
  for (const child of node.children ?? []) {
    const matched = filterTreeNode(child, q);
    if (matched) filteredChildren.push(matched);
  }
  if (selfMatch || filteredChildren.length > 0) {
    return { ...node, children: filteredChildren };
  }
  return null;
}

function mergeNewNodesIntoTree(
  baseTree: ArchiveEntryNode[],
  newPaths: string[],
): ArchiveEntryNode[] {
  if (newPaths.length === 0) return baseTree;
  const cloneNodes = (nodes: ArchiveEntryNode[]): ArchiveEntryNode[] =>
    nodes.map((n) => ({
      ...n,
      children: n.children ? cloneNodes(n.children) : undefined,
    }));
  const root = cloneNodes(baseTree);

  const insertPath = (nodes: ArchiveEntryNode[], parts: string[], prefix: string) => {
    const [head, ...rest] = parts;
    if (!head) return;
    const curPath = prefix ? `${prefix}/${head}` : head;
    if (rest.length === 0) {
      if (!nodes.some((n) => !n.isDir && n.path === curPath)) {
        nodes.push({
          path: curPath,
          name: head,
          isDir: false,
          size: 0,
          compressedSize: 0,
        });
      }
      return;
    }
    let dir = nodes.find((n) => n.isDir && n.path === curPath);
    if (!dir) {
      dir = { path: curPath, name: head, isDir: true, size: 0, compressedSize: 0, children: [] };
      nodes.push(dir);
    }
    if (!dir.children) dir.children = [];
    insertPath(dir.children, rest, curPath);
  };

  for (const p of newPaths) {
    const parts = p.split('/').filter(Boolean);
    if (parts.length > 0) insertPath(root, parts, '');
  }
  return root;
}

function collectExistingPaths(nodes: ArchiveEntryNode[], out: Set<string>) {
  for (const n of nodes) {
    out.add(n.path);
    if (n.children) collectExistingPaths(n.children, out);
  }
}

interface TreeRowProps {
  node: ArchiveEntryNode;
  depth: number;
  readOnly: boolean;
  expandedDirs: Set<string>;
  selectedPath: string | null;
  deletedPaths: Set<string>;
  editedTexts: Map<string, string>;
  replacedFiles: Map<string, PendingReplaceInfo>;
  existingPaths: Set<string>;
  searchActive: boolean;
  onToggleDir: (path: string) => void;
  onOpenFile: (node: ArchiveEntryNode) => void;
  onReplaceFile: (path: string) => void;
  onDeletePath: (path: string) => void;
  onUndoDelete: (path: string) => void;
  onUndoReplace: (path: string) => void;
  onExtractFile: (node: ArchiveEntryNode) => void;
  onAddFileInDir: (dirPath: string) => void;
  onNewTextInDir: (dirPath: string) => void;
}

const ArchiveTreeRow = memo(function ArchiveTreeRow({
  node,
  depth,
  readOnly,
  expandedDirs,
  selectedPath,
  deletedPaths,
  editedTexts,
  replacedFiles,
  existingPaths,
  searchActive,
  onToggleDir,
  onOpenFile,
  onReplaceFile,
  onDeletePath,
  onUndoDelete,
  onUndoReplace,
  onExtractFile,
  onAddFileInDir,
  onNewTextInDir,
}: TreeRowProps) {
  const { t } = useTranslation();
  const isExpanded = searchActive || expandedDirs.has(node.path);
  const deleted = isPathDeleted(node.path, deletedPaths);
  const isDirectDeleted = deletedPaths.has(node.path);
  const isReplaced = replacedFiles.has(node.path);
  const isEdited = editedTexts.has(node.path);
  const isNew = !existingPaths.has(node.path);
  const isSelected = selectedPath === node.path;

  return (
    <>
      <div
        onClick={() => {
          if (node.isDir) {
            onToggleDir(node.path);
          } else if (!deleted) {
            onOpenFile(node);
          }
        }}
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
        className={cn(
          'group flex h-7 cursor-pointer items-center justify-between gap-1.5 rounded-md pr-1.5 text-ui-xs transition-colors select-none',
          isSelected
            ? 'bg-selected text-foreground'
            : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
          deleted && 'opacity-55',
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {node.isDir ? (
            <>
              {isExpanded ? (
                <ChevronDown className="size-3.5 shrink-0 text-foreground-subtlest" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 text-foreground-subtlest" />
              )}
              {isExpanded ? (
                <FolderOpen className="size-3.5 shrink-0 text-terminal-yellow" />
              ) : (
                <Folder className="size-3.5 shrink-0 text-terminal-yellow" />
              )}
            </>
          ) : (
            <>
              <span className="w-3.5 shrink-0" />
              <FileCode className="size-3.5 shrink-0 text-terminal-blue" />
            </>
          )}

          <span className={cn('truncate font-mono', deleted && 'line-through')}>{node.name}</span>

          {deleted ? (
            <span className="shrink-0 rounded bg-terminal-red/15 px-1 text-ui-xs font-semibold text-terminal-red">
              D
            </span>
          ) : isNew ? (
            <span className="shrink-0 rounded bg-terminal-green/15 px-1 text-ui-xs font-semibold text-terminal-green">
              +
            </span>
          ) : isReplaced ? (
            <span className="shrink-0 rounded bg-warning/15 px-1 text-ui-xs font-semibold text-warning">
              R
            </span>
          ) : isEdited ? (
            <span className="shrink-0 rounded bg-terminal-blue/15 px-1 text-ui-xs font-semibold text-terminal-blue">
              M
            </span>
          ) : null}
        </div>

        <div
          onClick={(e) => e.stopPropagation()}
          className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100"
        >
          {node.isDir ? (
            !readOnly && !deleted ? (
              <>
                <ControlHintTooltip title={t('archiveEditor.newTextFile')} side="top" delayMs={250}>
                  <button
                    type="button"
                    aria-label={t('archiveEditor.newTextFile')}
                    onClick={() => onNewTextInDir(node.path)}
                    className="rounded p-0.5 text-foreground-subtle hover:bg-background/80 hover:text-foreground"
                  >
                    <FilePlus className="size-3.5" />
                  </button>
                </ControlHintTooltip>
                <ControlHintTooltip title={t('archiveEditor.addLocalFile')} side="top" delayMs={250}>
                  <button
                    type="button"
                    aria-label={t('archiveEditor.addLocalFile')}
                    onClick={() => onAddFileInDir(node.path)}
                    className="rounded p-0.5 text-foreground-subtle hover:bg-background/80 hover:text-foreground"
                  >
                    <FolderPlus className="size-3.5" />
                  </button>
                </ControlHintTooltip>
                <ControlHintTooltip title={t('archiveEditor.deleteEntry')} side="top" delayMs={250}>
                  <button
                    type="button"
                    aria-label={t('archiveEditor.deleteEntry')}
                    onClick={() => onDeletePath(node.path)}
                    className="rounded p-0.5 text-foreground-subtle hover:bg-terminal-red/15 hover:text-terminal-red"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </ControlHintTooltip>
              </>
            ) : !readOnly && isDirectDeleted ? (
              <ControlHintTooltip title={t('archiveEditor.undoDelete')} side="top" delayMs={250}>
                <button
                  type="button"
                  aria-label={t('archiveEditor.undoDelete')}
                  onClick={() => onUndoDelete(node.path)}
                  className="rounded p-0.5 text-foreground-subtle hover:bg-background/80 hover:text-foreground"
                >
                  <RotateCcw className="size-3.5" />
                </button>
              </ControlHintTooltip>
            ) : null
          ) : deleted ? (
            !readOnly && isDirectDeleted ? (
              <ControlHintTooltip title={t('archiveEditor.undoDelete')} side="top" delayMs={250}>
                <button
                  type="button"
                  aria-label={t('archiveEditor.undoDelete')}
                  onClick={() => onUndoDelete(node.path)}
                  className="rounded p-0.5 text-foreground-subtle hover:bg-background/80 hover:text-foreground"
                >
                  <RotateCcw className="size-3.5" />
                </button>
              </ControlHintTooltip>
            ) : null
          ) : (
            <>
              {!readOnly && isReplaced ? (
                <ControlHintTooltip title={t('archiveEditor.undoReplace')} side="top" delayMs={250}>
                  <button
                    type="button"
                    aria-label={t('archiveEditor.undoReplace')}
                    onClick={() => onUndoReplace(node.path)}
                    className="rounded p-0.5 text-warning hover:bg-background/80"
                  >
                    <RotateCcw className="size-3.5" />
                  </button>
                </ControlHintTooltip>
              ) : null}
              {!readOnly ? (
                <ControlHintTooltip title={t('archiveEditor.replaceEntry')} side="top" delayMs={250}>
                  <button
                    type="button"
                    aria-label={t('archiveEditor.replaceEntry')}
                    onClick={() => onReplaceFile(node.path)}
                    className="rounded p-0.5 text-foreground-subtle hover:bg-background/80 hover:text-foreground"
                  >
                    <Replace className="size-3.5" />
                  </button>
                </ControlHintTooltip>
              ) : null}
              {!isNew ? (
                <ControlHintTooltip title={t('archiveEditor.extractEntry')} side="top" delayMs={250}>
                  <button
                    type="button"
                    aria-label={t('archiveEditor.extractEntry')}
                    onClick={() => onExtractFile(node)}
                    className="rounded p-0.5 text-foreground-subtle hover:bg-background/80 hover:text-foreground"
                  >
                    <Download className="size-3.5" />
                  </button>
                </ControlHintTooltip>
              ) : null}
              {!readOnly ? (
                <ControlHintTooltip title={t('archiveEditor.deleteEntry')} side="top" delayMs={250}>
                  <button
                    type="button"
                    aria-label={t('archiveEditor.deleteEntry')}
                    onClick={() => onDeletePath(node.path)}
                    className="rounded p-0.5 text-foreground-subtle hover:bg-terminal-red/15 hover:text-terminal-red"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </ControlHintTooltip>
              ) : null}
            </>
          )}
        </div>
      </div>

      {node.isDir && isExpanded && node.children
        ? node.children.map((child) => (
            <ArchiveTreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              readOnly={readOnly}
              expandedDirs={expandedDirs}
              selectedPath={selectedPath}
              deletedPaths={deletedPaths}
              editedTexts={editedTexts}
              replacedFiles={replacedFiles}
              existingPaths={existingPaths}
              searchActive={searchActive}
              onToggleDir={onToggleDir}
              onOpenFile={onOpenFile}
              onReplaceFile={onReplaceFile}
              onDeletePath={onDeletePath}
              onUndoDelete={onUndoDelete}
              onUndoReplace={onUndoReplace}
              onExtractFile={onExtractFile}
              onAddFileInDir={onAddFileInDir}
              onNewTextInDir={onNewTextInDir}
            />
          ))
        : null}
    </>
  );
});

interface ArchiveSessionViewProps {
  session: ArchiveSessionDescriptor;
  isActive: boolean;
  onSessionMetaUpdate: (
    sessionId: number,
    patch: Partial<
      Pick<
        ArchiveSessionDescriptor,
        'format' | 'readOnly' | 'dirtyCount' | 'fileName' | 'localCachePath'
      >
    >,
  ) => void;
}

const ArchiveSessionView = memo(function ArchiveSessionView({
  session,
  isActive,
  onSessionMetaUpdate,
}: ArchiveSessionViewProps) {
  const { t } = useTranslation();
  const [overview, setOverview] = useState<ArchiveOverview | null>(null);
  const [loadingArchive, setLoadingArchive] = useState(true);
  const [applying, setApplying] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // SFTP 远程会话专用状态：本地缓存路径、基准 stat、传输进度、取消句柄、冲突确认弹窗
  const localCachePathRef = useRef<string | null>(session.localCachePath ?? null);
  const baselineStatRef = useRef<RemoteFileStat | null>(null);
  const transferHandleRef = useRef<TransferHandle | null>(null);
  const [transferPhase, setTransferPhase] = useState<'download' | 'upload' | null>(null);
  const [transferProgress, setTransferProgress] = useState<TransferProgress | null>(null);
  const [conflictConfirmOpen, setConflictConfirmOpen] = useState(false);

  // 备份 .bak 开关：默认不勾选
  const [backupBak, setBackupBak] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());

  const [deletedPaths, setDeletedPaths] = useState<Set<string>>(() => new Set());
  const [editedTexts, setEditedTexts] = useState<Map<string, string>>(() => new Map());
  const [replacedFiles, setReplacedFiles] = useState<Map<string, PendingReplaceInfo>>(
    () => new Map(),
  );

  const [openTabs, setOpenTabs] = useState<OpenTextTab[]>([]);
  const openTabsRef = useRef<OpenTextTab[]>([]);
  openTabsRef.current = openTabs;
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const [nonTextNotice, setNonTextNotice] = useState<{ path: string; reason: string } | null>(null);
  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
  const [newFilePrompt, setNewFilePrompt] = useState<{ dirPath: string; fileName: string } | null>(
    null,
  );

  const loadArchive = useCallback(
    async (resetPending: boolean) => {
      setLoadingArchive(true);
      setBannerError(null);
      if (resetPending) setBannerSuccess(null);
      setNonTextNotice(null);

      let targetLocalPath = session.filePath;
      let preparedCachePath: string | null = null;

      try {
        if (session.source.kind === 'sftp') {
          const { hostId, remotePath } = session.source;
          const sftpSid = String(hostId);
          await connectSftp(sftpSid, hostId);
          baselineStatRef.current = await invoke<RemoteFileStat>('sftp_stat_file', {
            sessionId: sftpSid,
            remotePath,
          });

          if (localCachePathRef.current) {
            await invoke('archive_editor_cleanup_remote_cache', {
              localPath: localCachePathRef.current,
            }).catch(() => undefined);
          }

          preparedCachePath = await invoke<string>('archive_editor_prepare_remote_cache', {
            fileName: session.fileName,
          });
          localCachePathRef.current = preparedCachePath;
          onSessionMetaUpdate(session.id, { localCachePath: preparedCachePath });

          setTransferPhase('download');
          setTransferProgress(null);
          const handle = await downloadRemoteFile(
            sftpSid,
            remotePath,
            preparedCachePath,
            (prog) => setTransferProgress(prog),
          );
          transferHandleRef.current = handle;
          await handle.done;
          transferHandleRef.current = null;
          setTransferPhase(null);
          targetLocalPath = preparedCachePath;
        }

        const res = await invoke<ArchiveOverview>('archive_editor_open', {
          path: targetLocalPath,
        });
        setOverview(res);
        onSessionMetaUpdate(session.id, {
          fileName: res.fileName,
          format: res.format,
          readOnly: res.readOnly,
        });
        if (resetPending) {
          setDeletedPaths(new Set());
          setEditedTexts(new Map());
          setReplacedFiles(new Map());
          for (const tab of openTabsRef.current) {
            disposeEditorModel(tab.id);
          }
          openTabsRef.current = [];
          setOpenTabs([]);
          setActiveTabPath(null);
          setSearchQuery('');
          const firstDirs = new Set<string>();
          for (const n of res.tree) {
            if (n.isDir) firstDirs.add(n.path);
          }
          setExpandedDirs(firstDirs);
        }
      } catch (err) {
        transferHandleRef.current = null;
        setTransferPhase(null);
        if (preparedCachePath) {
          void invoke('archive_editor_cleanup_remote_cache', {
            localPath: preparedCachePath,
          }).catch(() => undefined);
          localCachePathRef.current = null;
        }
        setBannerError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingArchive(false);
      }
    },
    [session.filePath, session.fileName, session.id, session.source, onSessionMetaUpdate],
  );

  useEffect(() => {
    void loadArchive(true);
  }, [loadArchive]);

  // 卸载时释放本会话所有虚拟标签的 Monaco 模型（避免模块级缓存泄漏）
  useEffect(
    () => () => {
      for (const tab of openTabsRef.current) {
        disposeEditorModel(tab.id);
      }
      openTabsRef.current = [];
    },
    [],
  );

  const pendingChangeCount = deletedPaths.size + editedTexts.size + replacedFiles.size;

  useEffect(() => {
    onSessionMetaUpdate(session.id, { dirtyCount: pendingChangeCount });
  }, [session.id, pendingChangeCount, onSessionMetaUpdate]);

  const handleToggleDir = useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  const handleOpenTreeFile = useCallback(
    async (node: ArchiveEntryNode) => {
      if (!overview) return;
      setBannerError(null);
      setNonTextNotice(null);

      const existing = openTabs.find((tab) => tab.path === node.path);
      if (existing) {
        setActiveTabPath(existing.path);
        return;
      }

      if (replacedFiles.has(node.path)) {
        const info = replacedFiles.get(node.path)!;
        setNonTextNotice({
          path: node.path,
          reason: t('archiveEditor.pendingReplaceNotice', { name: info.localName }),
        });
        return;
      }

      try {
        const payload = await invoke<ArchiveEntryTextPayload>('archive_editor_read_entry_text', {
          archivePath: overview.filePath,
          entryPath: node.path,
        });
        const cachedEdit = editedTexts.get(node.path);
        const content = cachedEdit ?? payload.content;
        const lang = resolveLanguageIdWithContent(payload.name, content, payload.path);
        const newTab: OpenTextTab = {
          id: getVirtualTabId(overview.filePath, payload.path),
          path: payload.path,
          name: payload.name,
          originalContent: payload.content,
          currentContent: content,
          languageId: lang,
          isNew: false,
        };
        setOpenTabs((prev) => [...prev, newTab]);
        setActiveTabPath(newTab.path);
      } catch (err) {
        setNonTextNotice({
          path: node.path,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [overview, openTabs, replacedFiles, editedTexts, t],
  );

  const handleReplaceFile = useCallback(
    async (entryPath: string) => {
      try {
        const picked = await invoke<string | null>('archive_editor_pick_replacement_file');
        if (!picked) return;
        const localName = picked.split(/[\\/]/).pop() ?? picked;
        setReplacedFiles((prev) => {
          const next = new Map(prev);
          next.set(entryPath, { localPath: picked, localName });
          return next;
        });
        setEditedTexts((prev) => {
          if (!prev.has(entryPath)) return prev;
          const next = new Map(prev);
          next.delete(entryPath);
          return next;
        });
        setDeletedPaths((prev) => {
          if (!prev.has(entryPath)) return prev;
          const next = new Set(prev);
          next.delete(entryPath);
          return next;
        });
        const closing = openTabs.find((tab) => tab.path === entryPath);
        if (closing) disposeEditorModel(closing.id);
        setOpenTabs((prev) => prev.filter((tab) => tab.path !== entryPath));
        if (activeTabPath === entryPath) setActiveTabPath(null);
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeTabPath, openTabs],
  );

  const handleAddFileInDir = useCallback(async (dirPath: string) => {
    try {
      const picked = await invoke<string | null>('archive_editor_pick_replacement_file');
      if (!picked) return;
      const localName = picked.split(/[\\/]/).pop() ?? picked;
      const entryPath = dirPath ? `${dirPath}/${localName}` : localName;
      setReplacedFiles((prev) => {
        const next = new Map(prev);
        next.set(entryPath, { localPath: picked, localName });
        return next;
      });
      if (dirPath) {
        setExpandedDirs((prev) => new Set(prev).add(dirPath));
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleConfirmNewTextFile = useCallback(() => {
    if (!overview || !newFilePrompt) return;
    const trimmed = newFilePrompt.fileName.trim().replace(/^\/+/, '');
    if (!trimmed) return;
    const fullPath = newFilePrompt.dirPath ? `${newFilePrompt.dirPath}/${trimmed}` : trimmed;
    const name = fullPath.split('/').pop() ?? fullPath;
    const lang = resolveLanguageIdWithContent(name, '', fullPath);
    const tab: OpenTextTab = {
      id: getVirtualTabId(overview.filePath, fullPath),
      path: fullPath,
      name,
      originalContent: '',
      currentContent: '',
      languageId: lang,
      isNew: true,
    };
    setOpenTabs((prev) => {
      if (prev.some((p) => p.path === fullPath)) return prev;
      return [...prev, tab];
    });
    setActiveTabPath(fullPath);
    setEditedTexts((prev) => new Map(prev).set(fullPath, ''));
    if (newFilePrompt.dirPath) {
      setExpandedDirs((prev) => new Set(prev).add(newFilePrompt.dirPath));
    }
    setNewFilePrompt(null);
  }, [overview, newFilePrompt]);

  const handleDeletePath = useCallback(
    (entryPath: string) => {
      if (
        (replacedFiles.has(entryPath) || editedTexts.has(entryPath)) &&
        overview &&
        !(() => {
          const s = new Set<string>();
          collectExistingPaths(overview.tree, s);
          return s.has(entryPath);
        })()
      ) {
        setReplacedFiles((prev) => {
          const next = new Map(prev);
          next.delete(entryPath);
          return next;
        });
        setEditedTexts((prev) => {
          const next = new Map(prev);
          next.delete(entryPath);
          return next;
        });
        const closing = openTabs.find((tab) => tab.path === entryPath);
        if (closing) disposeEditorModel(closing.id);
        setOpenTabs((prev) => prev.filter((tab) => tab.path !== entryPath));
        if (activeTabPath === entryPath) setActiveTabPath(null);
        return;
      }

      setDeletedPaths((prev) => new Set(prev).add(entryPath));
      for (const tab of openTabs) {
        if (tab.path === entryPath || tab.path.startsWith(`${entryPath}/`)) {
          disposeEditorModel(tab.id);
        }
      }
      setOpenTabs((prev) =>
        prev.filter((tab) => tab.path !== entryPath && !tab.path.startsWith(`${entryPath}/`)),
      );
      if (activeTabPath && (activeTabPath === entryPath || activeTabPath.startsWith(`${entryPath}/`))) {
        setActiveTabPath(null);
      }
    },
    [overview, replacedFiles, editedTexts, activeTabPath, openTabs],
  );

  const handleUndoDelete = useCallback((entryPath: string) => {
    setDeletedPaths((prev) => {
      const next = new Set(prev);
      next.delete(entryPath);
      return next;
    });
  }, []);

  const handleUndoReplace = useCallback((entryPath: string) => {
    setReplacedFiles((prev) => {
      const next = new Map(prev);
      next.delete(entryPath);
      return next;
    });
  }, []);

  const handleExtractFile = useCallback(
    async (node: ArchiveEntryNode) => {
      if (!overview) return;
      try {
        const dest = await invoke<string | null>('archive_editor_pick_save_path', {
          suggestedName: node.name,
        });
        if (!dest) return;
        await invoke('archive_editor_extract_entry', {
          archivePath: overview.filePath,
          entryPath: node.path,
          destPath: dest,
        });
        setBannerSuccess(t('archiveEditor.extractedSuccess', { name: node.name }));
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
    },
    [overview, t],
  );

  const handleContentChange = useCallback(
    (tabPath: string, nextContent: string) => {
      setOpenTabs((prev) =>
        prev.map((tab) => (tab.path === tabPath ? { ...tab, currentContent: nextContent } : tab)),
      );
      const targetTab = openTabs.find((tab) => tab.path === tabPath);
      setEditedTexts((prev) => {
        const next = new Map(prev);
        if (targetTab && !targetTab.isNew && nextContent === targetTab.originalContent) {
          next.delete(tabPath);
        } else {
          next.set(tabPath, nextContent);
        }
        return next;
      });
    },
    [openTabs],
  );

  const handleCloseTab = useCallback(
    (tabPath: string) => {
      const closing = openTabs.find((tab) => tab.path === tabPath);
      if (closing) disposeEditorModel(closing.id);
      const next = openTabs.filter((tab) => tab.path !== tabPath);
      openTabsRef.current = next;
      setOpenTabs(next);
      if (activeTabPath === tabPath) {
        setActiveTabPath(next.length > 0 ? next[next.length - 1].path : null);
      }
    },
    [activeTabPath, openTabs],
  );

  const executeApplyChanges = useCallback(
    async (forceOverwriteRemote: boolean) => {
      if (!overview || pendingChangeCount === 0) return;
      setApplying(true);
      setBannerError(null);
      setBannerSuccess(null);
      try {
        // SFTP 会话：先做远端 mtime/size 冲突检测，避免无感知覆盖他人修改
        if (session.source.kind === 'sftp' && !forceOverwriteRemote) {
          const { hostId, remotePath } = session.source;
          const sftpSid = String(hostId);
          const currentStat = await invoke<RemoteFileStat>('sftp_stat_file', {
            sessionId: sftpSid,
            remotePath,
          });
          const baseline = baselineStatRef.current;
          if (
            baseline &&
            (currentStat.modifiedAt !== baseline.modifiedAt || currentStat.size !== baseline.size)
          ) {
            setApplying(false);
            setConflictConfirmOpen(true);
            return;
          }
        }

        const result = await invoke<ArchiveApplyResult>('archive_editor_apply_changes', {
          changes: {
            archivePath: overview.filePath,
            backupBak: session.source.kind === 'local' ? backupBak : false,
            deletedPaths: Array.from(deletedPaths),
            editedTexts: Array.from(editedTexts.entries()).map(([path, content]) => ({
              path,
              content,
            })),
            replacedFiles: Array.from(replacedFiles.entries()).map(([entryPath, info]) => ({
              entryPath,
              localFilePath: info.localPath,
            })),
          },
        });

        let remoteBackupPath: string | null = null;
        if (session.source.kind === 'sftp') {
          const { hostId, remotePath } = session.source;
          const sftpSid = String(hostId);
          if (backupBak) {
            remoteBackupPath = await invoke<string>('sftp_backup_remote_file', {
              sessionId: sftpSid,
              remotePath,
            });
          }
          setTransferPhase('upload');
          setTransferProgress(null);
          const handle = await uploadLocalFile(
            sftpSid,
            overview.filePath,
            remotePath,
            (prog) => setTransferProgress(prog),
          );
          transferHandleRef.current = handle;
          await handle.done;
          transferHandleRef.current = null;
          setTransferPhase(null);
          baselineStatRef.current = await invoke<RemoteFileStat>('sftp_stat_file', {
            sessionId: sftpSid,
            remotePath,
          }).catch(() => baselineStatRef.current);
        }

        setOverview(result.overview);
        setDeletedPaths(new Set());
        setEditedTexts(new Map());
        setReplacedFiles(new Map());
        setOpenTabs((prev) =>
          prev.map((tab) => ({
            ...tab,
            originalContent: tab.currentContent,
            isNew: false,
          })),
        );
        const finalBackup = remoteBackupPath ?? result.backupPath;
        setBannerSuccess(
          finalBackup
            ? t('archiveEditor.savedWithBackup', { backup: finalBackup })
            : t('archiveEditor.savedSuccess'),
        );
      } catch (err) {
        transferHandleRef.current = null;
        setTransferPhase(null);
        setBannerError(err instanceof Error ? err.message : String(err));
      } finally {
        setApplying(false);
      }
    },
    [
      overview,
      pendingChangeCount,
      session.source,
      backupBak,
      deletedPaths,
      editedTexts,
      replacedFiles,
      t,
    ],
  );

  const handleApplyChanges = useCallback(
    () => executeApplyChanges(false),
    [executeApplyChanges],
  );

  const handleDiscardAll = useCallback(() => {
    setDeletedPaths(new Set());
    setEditedTexts(new Map());
    setReplacedFiles(new Map());
    setOpenTabs((prev) =>
      prev
        .filter((tab) => !tab.isNew)
        .map((tab) => ({ ...tab, currentContent: tab.originalContent })),
    );
    setBannerSuccess(null);
    setBannerError(null);
  }, []);

  const existingPaths = useMemo(() => {
    const s = new Set<string>();
    if (overview) collectExistingPaths(overview.tree, s);
    return s;
  }, [overview]);

  const displayTree = useMemo(() => {
    if (!overview) return [];
    const newPaths = [
      ...Array.from(replacedFiles.keys()),
      ...Array.from(editedTexts.keys()),
    ].filter((p) => !existingPaths.has(p));
    const merged = mergeNewNodesIntoTree(overview.tree, newPaths);
    if (!searchQuery.trim()) return merged;
    const out: ArchiveEntryNode[] = [];
    for (const n of merged) {
      const m = filterTreeNode(n, searchQuery);
      if (m) out.push(m);
    }
    return out;
  }, [overview, replacedFiles, editedTexts, existingPaths, searchQuery]);

  const activeTab = useMemo(
    () => openTabs.find((tab) => tab.path === activeTabPath) ?? null,
    [openTabs, activeTabPath],
  );

  const activeDescriptor: EditorFileDescriptor | null = useMemo(() => {
    if (!activeTab) return null;
    const dirty = activeTab.isNew || activeTab.currentContent !== activeTab.originalContent;
    return {
      id: activeTab.id,
      hostId: 0,
      remotePath: activeTab.path,
      fileName: activeTab.name,
      languageId: activeTab.languageId,
      status: dirty ? 'dirty' : 'clean',
      baseHash: null,
      openedAt: 0,
    };
  }, [activeTab]);

  return (
    <div
      className={cn(
        'min-h-0 flex-1 flex-col gap-3 p-3',
        isActive ? 'flex' : 'hidden',
      )}
    >
      {/* 会话信息与操作栏 */}
      {overview ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-surface/50 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2 text-ui-xs">
            <span className="rounded bg-terminal-blue/12 px-1.5 py-0.5 font-mono text-ui-xs font-semibold uppercase text-terminal-blue">
              {overview.format}
            </span>
            {session.source.kind === 'sftp' ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-terminal-blue/12 px-1.5 py-0.5 text-ui-xs font-medium text-terminal-blue">
                <Server className="size-3" />
                <span>{session.source.hostName}</span>
              </span>
            ) : null}
            <ControlHintTooltip title={session.filePath} side="bottom" delayMs={300}>
              <span className="truncate font-mono text-foreground-subtle">
                {session.filePath}
              </span>
            </ControlHintTooltip>
            <span className="shrink-0 text-foreground-subtlest">
              {formatSize(overview.fileSize)} ·{' '}
              {t('archiveEditor.totalFiles', { count: overview.totalFiles })}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {overview.readOnly ? (
              <span className="rounded-md border border-border/70 bg-surface/80 px-2.5 py-1 text-ui-xs font-medium text-foreground-subtle">
                {t('archiveEditor.readOnlyRarBadge')}
              </span>
            ) : (
              <>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={backupBak}
                  onClick={() => setBackupBak((v) => !v)}
                  className={cn(
                    'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-ui-xs font-medium transition-colors select-none',
                    backupBak
                      ? 'border-border-hover bg-selected text-foreground'
                      : 'border-border/70 bg-surface/60 text-foreground-subtle hover:bg-hover hover:text-foreground',
                  )}
                >
                  <span
                    className={cn(
                      'flex size-3.5 items-center justify-center rounded-[3px] border transition-colors',
                      backupBak
                        ? 'border-border-hover bg-selected text-foreground'
                        : 'border-foreground-subtlest/50',
                    )}
                  >
                    {backupBak ? <Check className="size-2.5 stroke-[3]" /> : null}
                  </span>
                  <span>{t('archiveEditor.backupBak')}</span>
                </button>

                {pendingChangeCount > 0 ? (
                  <>
                    <span className="rounded-full bg-warning/15 px-2 py-0.5 text-ui-2xs font-medium text-warning">
                      {t('archiveEditor.pendingCount', { count: pendingChangeCount })}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={applying}
                      onClick={handleDiscardAll}
                      className="h-7 px-2 text-ui-xs text-foreground-subtle hover:text-foreground"
                    >
                      {t('archiveEditor.discardChanges')}
                    </Button>
                  </>
                ) : null}

                <Button
                  type="button"
                  size="sm"
                  disabled={pendingChangeCount === 0 || applying}
                  onClick={() => void handleApplyChanges()}
                  className="h-7 gap-1.5 px-3 text-ui-xs"
                >
                  {applying ? <Spinner className="size-3.5" /> : <Save className="size-3.5" />}
                  <span>{t('archiveEditor.applyChanges')}</span>
                </Button>
              </>
            )}

            <ControlHintTooltip title={t('archiveEditor.reloadArchive')} side="bottom" align="end">
              <Button
                type="button"
                size="icon-xs"
                variant="outline"
                disabled={loadingArchive}
                onClick={() => void loadArchive(true)}
                aria-label={t('archiveEditor.reloadArchive')}
                className="size-7"
              >
                <RefreshCw className={cn('size-3.5', loadingArchive && 'animate-spin')} />
              </Button>
            </ControlHintTooltip>
          </div>
        </div>
      ) : null}

      {bannerError ? (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-terminal-red/30 bg-terminal-red/10 px-3 py-1.5 text-ui-xs text-terminal-red">
          <div className="flex items-center gap-1.5 truncate">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="truncate">
              {bannerError}
            </span>
          </div>
          <button type="button" onClick={() => setBannerError(null)}>
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {bannerSuccess ? (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-terminal-green/30 bg-terminal-green/10 px-3 py-1.5 text-ui-xs text-terminal-green">
          <div className="flex items-center gap-1.5 truncate">
            <Check className="size-3.5 shrink-0" />
            <span className="truncate">
              {bannerSuccess}
            </span>
          </div>
          <button type="button" onClick={() => setBannerSuccess(null)}>
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {transferPhase ? (
        <div className="flex shrink-0 items-center justify-between gap-3 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-ui-xs">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Spinner className="size-3.5 shrink-0 text-terminal-blue" />
            <span className="shrink-0 font-medium text-foreground">
              {transferPhase === 'download'
                ? t('archiveEditor.downloadingRemote')
                : t('archiveEditor.uploadingRemote')}
            </span>
            <div className="h-1.5 min-w-[120px] flex-1 overflow-hidden rounded-full bg-surface">
              <div
                className="h-full rounded-full bg-accent transition-[width] duration-150"
                style={{ width: `${Math.min(100, Math.round(transferProgress?.percent ?? 0))}%` }}
              />
            </div>
            <span className="shrink-0 font-mono text-foreground-subtle">
              {Math.round(transferProgress?.percent ?? 0)}%
              {transferProgress
                ? ` · ${transferProgress.transferred} / ${transferProgress.total}`
                : ''}
            </span>
          </div>
          {transferHandleRef.current ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => transferHandleRef.current?.cancel()}
              className="h-6 px-2 text-ui-xs"
            >
              {t('common.cancel')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {loadingArchive && !overview ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-ui-sm text-foreground-subtle">
          <Spinner className="size-4" />
          <span>
            {session.source.kind === 'sftp'
              ? t('archiveEditor.downloadingRemote')
              : t('archiveEditor.loadingArchive')}
          </span>
        </div>
      ) : overview ? (
        <div className="flex min-h-0 flex-1 gap-3">
          {/* 左侧：文件树 */}
          <div className="flex w-80 shrink-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
            <div className="flex items-center gap-1.5 border-b border-border/60 p-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-foreground-subtlest" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('archiveEditor.searchPlaceholder')}
                  className="h-7 w-full rounded-md border border-border/70 bg-background/70 pr-7 pl-8 text-ui-xs text-foreground outline-none focus:border-accent"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-foreground-subtlest hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                ) : null}
              </div>
              {!overview.readOnly ? (
                <>
                  <ControlHintTooltip title={t('archiveEditor.newRootTextFile')} side="bottom">
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={t('archiveEditor.newRootTextFile')}
                      onClick={() => setNewFilePrompt({ dirPath: '', fileName: '' })}
                      className="size-7 text-foreground-subtle hover:text-foreground"
                    >
                      <FilePlus className="size-3.5" />
                    </Button>
                  </ControlHintTooltip>
                  <ControlHintTooltip title={t('archiveEditor.addRootLocalFile')} side="bottom">
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={t('archiveEditor.addRootLocalFile')}
                      onClick={() => void handleAddFileInDir('')}
                      className="size-7 text-foreground-subtle hover:text-foreground"
                    >
                      <FolderPlus className="size-3.5" />
                    </Button>
                  </ControlHintTooltip>
                </>
              ) : null}
            </div>

            {newFilePrompt ? (
              <div className="flex items-center gap-1.5 border-b border-border/60 bg-accent/10 px-2.5 py-1.5">
                <input
                  type="text"
                  autoFocus
                  value={newFilePrompt.fileName}
                  onChange={(e) =>
                    setNewFilePrompt((p) => (p ? { ...p, fileName: e.target.value } : null))
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleConfirmNewTextFile();
                    if (e.key === 'Escape') setNewFilePrompt(null);
                  }}
                  placeholder={
                    newFilePrompt.dirPath
                      ? `${newFilePrompt.dirPath}/new-file.txt`
                      : 'new-file.txt'
                  }
                  className="h-6 min-w-0 flex-1 rounded border border-accent/50 bg-background px-2 font-mono text-ui-xs outline-none"
                />
                <Button type="button" size="xs" onClick={handleConfirmNewTextFile} className="h-6 px-2">
                  {t('common.confirm')}
                </Button>
                <button
                  type="button"
                  onClick={() => setNewFilePrompt(null)}
                  className="p-0.5 text-foreground-subtle hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {displayTree.map((node) => (
                <ArchiveTreeRow
                  key={node.path}
                  node={node}
                  depth={0}
                  readOnly={overview.readOnly}
                  expandedDirs={expandedDirs}
                  selectedPath={activeTabPath ?? nonTextNotice?.path ?? null}
                  deletedPaths={deletedPaths}
                  editedTexts={editedTexts}
                  replacedFiles={replacedFiles}
                  existingPaths={existingPaths}
                  searchActive={searchQuery.trim().length > 0}
                  onToggleDir={handleToggleDir}
                  onOpenFile={(n) => void handleOpenTreeFile(n)}
                  onReplaceFile={(p) => void handleReplaceFile(p)}
                  onDeletePath={handleDeletePath}
                  onUndoDelete={handleUndoDelete}
                  onUndoReplace={handleUndoReplace}
                  onExtractFile={(n) => void handleExtractFile(n)}
                  onAddFileInDir={(d) => void handleAddFileInDir(d)}
                  onNewTextInDir={(d) => setNewFilePrompt({ dirPath: d, fileName: '' })}
                />
              ))}
            </div>
          </div>

          {/* 右侧：复用现有 MonacoDocumentCard 编辑器 */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/30">
            {openTabs.length > 0 ? (
              <div className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-border/60 bg-surface/60 px-2">
                {openTabs.map((tab) => {
                  const dirty = tab.isNew || tab.currentContent !== tab.originalContent;
                  const active = tab.path === activeTabPath;
                  return (
                    <ControlHintTooltip key={tab.path} title={tab.path} side="bottom" delayMs={350}>
                      <div
                        onClick={() => {
                          setNonTextNotice(null);
                          setActiveTabPath(tab.path);
                        }}
                        className={cn(
                          'group flex h-7 max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-ui-xs transition-colors select-none',
                          active
                            ? 'bg-background text-foreground shadow-xs'
                            : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
                        )}
                      >
                        <span className="truncate font-mono">{tab.name}</span>
                        {dirty ? <span className="text-warning">●</span> : null}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleCloseTab(tab.path);
                          }}
                          className="rounded p-0.5 opacity-60 hover:bg-hover hover:opacity-100"
                        >
                          <X className="size-3" />
                        </button>
                      </div>
                    </ControlHintTooltip>
                  );
                })}
              </div>
            ) : null}

            {activeDescriptor && activeTab && !nonTextNotice ? (
              <>
                <div className="min-h-0 flex-1">
                  <MonacoDocumentCard
                    file={activeDescriptor}
                    content={activeTab.currentContent}
                    viewState={null}
                    diffRemoteContent={null}
                    readOnly={overview.readOnly}
                    onContentChange={(next) => {
                      if (!overview.readOnly) handleContentChange(activeTab.path, next);
                    }}
                    onSaveRequest={() => {
                      if (!overview.readOnly) void handleApplyChanges();
                    }}
                    onViewStateChange={() => undefined}
                    onCursorChange={(line, col) => setCursorPos({ line, col })}
                  />
                </div>
                <div className="flex h-6 shrink-0 items-center justify-between border-t border-border/60 bg-surface/70 px-3 font-mono text-ui-2xs text-foreground-subtle">
                  <span className="truncate">{activeTab.path}</span>
                  <span>
                    {t('editor.cursorPosition', {
                      line: cursorPos.line,
                      column: cursorPos.col,
                      defaultValue: '第 {{line}} 行，第 {{column}} 列',
                    })} · {activeTab.languageId.toUpperCase()}
                  </span>
                </div>
              </>
            ) : nonTextNotice ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <AlertCircle className="size-8 text-foreground-subtlest" />
                <div className="space-y-1">
                  <p className="font-mono text-ui-sm font-medium text-foreground">
                    {nonTextNotice.path}
                  </p>
                  <p className="max-w-md text-ui-xs text-foreground-subtle">{nonTextNotice.reason}</p>
                </div>
                {!overview.readOnly ? (
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void handleReplaceFile(nonTextNotice.path)}
                    >
                      <Replace className="mr-1.5 size-3.5" />
                      <span>{t('archiveEditor.replaceEntry')}</span>
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-foreground-subtle">
                <FileCode className="size-8 text-foreground-subtlest" />
                <p className="text-ui-sm">{t('archiveEditor.selectEntryHint')}</p>
              </div>
            )}
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={conflictConfirmOpen}
        title={t('archiveEditor.remoteConflictTitle')}
        description={t('archiveEditor.remoteConflictDesc')}
        detail={session.filePath}
        confirmLabel={t('archiveEditor.forceOverwrite')}
        onConfirm={() => {
          setConflictConfirmOpen(false);
          void executeApplyChanges(true);
        }}
        onCancel={() => setConflictConfirmOpen(false)}
      />
    </div>
  );
});

export const ArchiveEditorScreen = memo(function ArchiveEditorScreen() {
  const { t } = useTranslation();
  const rootDropRef = useRef<HTMLDivElement | null>(null);
  const [isDragHovered, setIsDragHovered] = useState(false);

  const [sessions, setSessions] = useState<ArchiveSessionDescriptor[]>(() => cachedArchiveSessions);
  const [activeSessionId, setActiveSessionId] = useState<number | null>(
    () => cachedActiveSessionId,
  );

  useEffect(() => {
    cachedArchiveSessions = sessions;
  }, [sessions]);

  useEffect(() => {
    cachedActiveSessionId = activeSessionId;
  }, [activeSessionId]);

  const { hosts } = useHostsStore();
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const [remotePickerOpen, setRemotePickerOpen] = useState(false);

  const openOrActivateArchive = useCallback((filePath: string) => {
    setSessions((prev) => {
      const existing = prev.find((s) => s.sessionKey === filePath);
      if (existing) {
        setActiveSessionId(existing.id);
        return prev;
      }
      const fileName = filePath.split(/[\\/]/).pop() || filePath;
      const id = nextArchiveSessionId++;
      setActiveSessionId(id);
      return [
        ...prev,
        {
          id,
          sessionKey: filePath,
          filePath,
          fileName,
          source: { kind: 'local' },
          dirtyCount: 0,
        },
      ];
    });
  }, []);

  const openOrActivateRemoteArchive = useCallback(
    (params: { hostId: number; hostName?: string; remotePath: string; fileName: string }) => {
      const sessionKey = `sftp://${params.hostId}:${params.remotePath}`;
      const resolvedHostName =
        params.hostName ||
        hostsRef.current.find((h) => h.id === params.hostId)?.name ||
        String(params.hostId);
      setSessions((prev) => {
        const existing = prev.find((s) => s.sessionKey === sessionKey);
        if (existing) {
          setActiveSessionId(existing.id);
          return prev;
        }
        const id = nextArchiveSessionId++;
        setActiveSessionId(id);
        return [
          ...prev,
          {
            id,
            sessionKey,
            filePath: params.remotePath,
            fileName: params.fileName,
            source: {
              kind: 'sftp',
              hostId: params.hostId,
              hostName: resolvedHostName,
              remotePath: params.remotePath,
            },
            dirtyCount: 0,
          },
        ];
      });
    },
    [],
  );

  // 监听来自 SFTP 右键「在包编辑中打开」的自定义事件
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (
        event as CustomEvent<{ hostId: number; remotePath: string; fileName: string }>
      ).detail;
      if (detail && typeof detail.hostId === 'number' && detail.remotePath) {
        openOrActivateRemoteArchive(detail);
      }
    };
    window.addEventListener('veloterm:open-archive-remote', handler);
    return () => {
      window.removeEventListener('veloterm:open-archive-remote', handler);
    };
  }, [openOrActivateRemoteArchive]);

  const handlePickArchive = useCallback(async () => {
    try {
      const picked = await invoke<string | null>('archive_editor_pick_archive');
      if (picked) {
        openOrActivateArchive(picked);
      }
    } catch {
      // 忽略取消
    }
  }, [openOrActivateArchive]);

  const handleCloseSession = useCallback(
    (sessionId: number) => {
      setSessions((prev) => {
        const target = prev.find((s) => s.id === sessionId);
        if (target?.source.kind === 'sftp' && target.localCachePath) {
          void invoke('archive_editor_cleanup_remote_cache', {
            localPath: target.localCachePath,
          }).catch(() => undefined);
        }
        const idx = prev.findIndex((s) => s.id === sessionId);
        if (idx === -1) return prev;
        const next = prev.filter((s) => s.id !== sessionId);
        if (activeSessionId === sessionId) {
          const fallback = next[idx] ?? next[idx - 1] ?? null;
          setActiveSessionId(fallback ? fallback.id : null);
        }
        return next;
      });
    },
    [activeSessionId],
  );

  const handleSessionMetaUpdate = useCallback(
    (
      sessionId: number,
      patch: Partial<
        Pick<
          ArchiveSessionDescriptor,
          'format' | 'readOnly' | 'dirtyCount' | 'fileName' | 'localCachePath'
        >
      >,
    ) => {
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, ...patch } : s)),
      );
    },
    [],
  );

  useDropTarget({
    ref: rootDropRef,
    accepts: ['files'],
    onDrop: (event) => {
      setIsDragHovered(false);
      if (event.kind === 'files' && event.paths.length > 0) {
        for (const p of event.paths) {
          openOrActivateArchive(p);
        }
      }
    },
    onHoverChange: (hovered) => setIsDragHovered(hovered),
  });

  return (
    <section ref={rootDropRef} className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background">
      {/* 顶部多 Tab 栏（对齐 TerminalScreen 顶栏规范） */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 py-1.5">
        <div className="scrollbar-hair flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden">
          {sessions.length > 0 ? (
            <div role="tablist" aria-label={t('archiveEditor.title')} className="flex h-7 w-max items-center gap-1">
              {sessions.map((session) => {
                const isActive = session.id === activeSessionId;
                return (
                  <ControlHintTooltip key={session.id} title={session.filePath} side="bottom" delayMs={350}>
                    <div
                      role="tab"
                      tabIndex={isActive ? 0 : -1}
                      aria-selected={isActive}
                      onClick={() => setActiveSessionId(session.id)}
                      onMouseDown={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          handleCloseSession(session.id);
                        }
                      }}
                      className={cn(
                        'group flex h-7 max-w-[240px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-ui-xs transition-colors select-none',
                        isActive
                          ? 'bg-selected text-foreground shadow-xs'
                          : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
                      )}
                    >
                      {session.source.kind === 'sftp' ? (
                        <Server className="size-3.5 shrink-0 text-terminal-blue" />
                      ) : (
                        <PackageOpen className="size-3.5 shrink-0 text-terminal-blue" />
                      )}
                      {session.format ? (
                        <span className="shrink-0 rounded bg-surface/80 px-1 text-ui-xs font-mono uppercase text-foreground-subtlest">
                          {session.format}
                        </span>
                      ) : null}
                      <span className="truncate font-mono">{session.fileName}</span>
                      {session.dirtyCount > 0 ? (
                        <span className="shrink-0 text-warning">●</span>
                      ) : null}
                      <button
                        type="button"
                        aria-label={t('common.cancel')}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleCloseSession(session.id);
                        }}
                        className={cn(
                          'shrink-0 rounded p-0.5 transition-opacity hover:bg-background/70',
                          isActive ? 'opacity-70 hover:opacity-100' : 'opacity-0 group-hover:opacity-70 hover:!opacity-100',
                        )}
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  </ControlHintTooltip>
                );
              })}
            </div>
          ) : (
            <span className="pl-1 text-ui-xs text-foreground-subtle select-none">
              {t('archiveEditor.supportedFormatsHint')}
            </span>
          )}

          {sessions.length > 0 ? (
            <div className="flex shrink-0 items-center gap-0.5">
              <ControlHintTooltip title={t('archiveEditor.openArchive')} side="bottom">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => void handlePickArchive()}
                  aria-label={t('archiveEditor.openArchive')}
                  className="shrink-0"
                >
                  <Plus className="size-3.5" />
                </Button>
              </ControlHintTooltip>
              <ControlHintTooltip title={t('archiveEditor.openRemoteArchive')} side="bottom">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setRemotePickerOpen(true)}
                  aria-label={t('archiveEditor.openRemoteArchive')}
                  className="shrink-0"
                >
                  <Server className="size-3.5" />
                </Button>
              </ControlHintTooltip>
            </div>
          ) : null}
        </div>
      </div>

      {/* 主体：保活渲染所有已打开的压缩包会话，或空状态引导 */}
      {sessions.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <PackageOpen className="size-10 text-foreground-subtlest" />
          <div className="space-y-1">
            <p className="text-ui-md font-medium text-foreground">{t('archiveEditor.emptyTitle')}</p>
            <p className="text-ui-xs text-foreground-subtle">{t('archiveEditor.emptyDesc')}</p>
          </div>
          <div className="flex items-center gap-2.5">
            <Button type="button" size="sm" onClick={() => void handlePickArchive()}>
              <PackageOpen className="mr-1.5 size-4" />
              <span>{t('archiveEditor.openArchive')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setRemotePickerOpen(true)}
            >
              <Server className="mr-1.5 size-4" />
              <span>{t('archiveEditor.openRemoteArchive')}</span>
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {sessions.map((session) => (
            <ArchiveSessionView
              key={session.id}
              session={session}
              isActive={session.id === activeSessionId}
              onSessionMetaUpdate={handleSessionMetaUpdate}
            />
          ))}
        </div>
      )}

      {isDragHovered ? (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-accent/10 backdrop-blur-[1px]">
          <div className="rounded-lg border border-accent/50 bg-popover/95 px-5 py-2.5 text-ui-sm font-medium text-foreground shadow-lg">
            {t('archiveEditor.dropArchiveHint')}
          </div>
        </div>
      ) : null}

      <RemoteFilePickerModal
        open={remotePickerOpen}
        title={t('archiveEditor.openRemoteArchive')}
        acceptExtensions={[
          '.zip',
          '.jar',
          '.war',
          '.ear',
          '.apk',
          '.tar',
          '.tar.gz',
          '.tgz',
          '.7z',
          '.rar',
        ]}
        onClose={() => setRemotePickerOpen(false)}
        onSelect={(picked: RemoteFilePickedResult) => openOrActivateRemoteArchive(picked)}
      />
    </section>
  );
});
