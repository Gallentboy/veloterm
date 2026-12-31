import { invoke, isTauri } from '@tauri-apps/api/core';
import type { EditorFileDescriptor, EditorPanelStateSnapshot, IEditorStorage } from '@/editor/types';

/**
 * 编辑器持久化（Tauri 主路径 + localStorage 降级）。
 *
 * - 面板状态/草稿：Tauri 环境走 invoke（Rust 端落 SQLCipher：
 *   editor_load_state / editor_save_panel_state / editor_save_draft / editor_delete_draft）；
 *   invoke 失败（命令未就绪、webview 预览等）逐项 catch 后降级 localStorage，保证浏览器开发环境可用
 * - 降级不做进程级粘性标记：单次失败只影响当次调用，后续读写继续尝试 invoke；
 *   预取/加载时按 updatedAt 比较 SQLCipher 与 localStorage 副本取新，较新的本地副本回写 SQLCipher
 * - 草稿内存缓存有界（LRU 按条数 + 字节上限逐出，逐出项落 localStorage 兜底）
 * - viewState：纯 UI 状态，不进数据库，全部环境一律 localStorage（veloterm:editor:viewstate:<fileId>）
 * - IEditorStorage 是同步签名：模块加载时自启 initEditorStorage() 预取（模块级 promise），
 *   同步读缓存；预取未就绪时 loadPanelState/loadDraft 降级 localStorage
 */

const PANEL_KEY = 'veloterm:editor:panel-state';
const DRAFT_KEY_PREFIX = 'veloterm:editor:draft:';
const VIEWSTATE_KEY_PREFIX = 'veloterm:editor:viewstate:';

/** 草稿内存缓存上限：控制多文件未保存草稿占用的内存（单项内容 ≤5MB，LRU 逐出） */
const MAX_CACHED_DRAFTS = 64;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;

/** editor_load_state 的返回契约（与 Rust 端 serde 命名一致） */
interface EditorLoadStatePayload {
  panelStateJson: string | null;
  drafts: EditorDraftRow[];
}

interface EditorDraftRow {
  fileId: number;
  hostId: number;
  remotePath: string;
  baseHash: string;
  content: string;
  updatedAt: number;
}

interface CachedDraft {
  content: string;
  baseHash: string;
  updatedAt: number;
  bytes: number;
}

interface LocalDraft {
  content: string;
  baseHash: string;
  updatedAt: number;
  hostId?: number;
  remotePath?: string;
}

interface ParsedPanelState {
  snapshot: EditorPanelStateSnapshot;
  updatedAt: number;
}

function isTauriEnv(): boolean {
  return typeof window !== 'undefined' && isTauri();
}

/* —— 模块级缓存 + 预取状态 —— */

const draftCache = new Map<number, CachedDraft>();
let draftCacheBytes = 0;
let panelStateCache: EditorPanelStateSnapshot | null = null;
let panelStateCacheUpdatedAt = 0;

let initPromise: Promise<void> | null = null;

/* —— localStorage 原语（降级路径共用） —— */

function readLocalJson<T>(key: string): T | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeLocalJson(key: string, value: unknown): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 存储失败不阻断（SQLCipher 后端仍持有权威副本）
  }
}

function removeLocalKey(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // 同上
  }
}

/* —— 草稿缓存（有界 LRU） —— */

function estimateDraftBytes(content: string): number {
  return content.length * 2 + 64;
}

function evictDrafts(): void {
  while (
    draftCache.size > 1 &&
    (draftCache.size > MAX_CACHED_DRAFTS || draftCacheBytes > MAX_CACHE_BYTES)
  ) {
    const oldest = draftCache.keys().next();
    if (oldest.done) break;
    const fileId = oldest.value;
    const entry = draftCache.get(fileId);
    draftCache.delete(fileId);
    if (!entry) continue;
    draftCacheBytes -= entry.bytes;
    // 逐出内存后落 localStorage 兜底（容量不足时写入失败静默忽略；下次启动会回读）
    writeLocalJson(DRAFT_KEY_PREFIX + fileId, {
      content: entry.content,
      baseHash: entry.baseHash,
      updatedAt: entry.updatedAt,
    });
  }
}

function cacheDraftEntry(
  fileId: number,
  content: string,
  baseHash: string,
  updatedAt: number,
): void {
  const existing = draftCache.get(fileId);
  if (existing) {
    draftCache.delete(fileId);
    draftCacheBytes -= existing.bytes;
  }
  const entry: CachedDraft = {
    content,
    baseHash,
    updatedAt,
    bytes: estimateDraftBytes(content),
  };
  draftCache.set(fileId, entry);
  draftCacheBytes += entry.bytes;
  evictDrafts();
}

function touchDraft(fileId: number): CachedDraft | null {
  const entry = draftCache.get(fileId);
  if (!entry) return null;
  draftCache.delete(fileId);
  draftCache.set(fileId, entry);
  return entry;
}

function removeCachedDraft(fileId: number): void {
  const existing = draftCache.get(fileId);
  if (!existing) return;
  draftCache.delete(fileId);
  draftCacheBytes -= existing.bytes;
}

/* —— 面板状态/本地草稿解析（兼容旧版无 updatedAt 数据） —— */

function parsePanelState(raw: unknown): ParsedPanelState | null {
  let value = raw;
  if (typeof raw === 'string') {
    if (!raw) return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.files)) return null;
  return {
    snapshot: value as EditorPanelStateSnapshot,
    updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : 0,
  };
}

function readLocalPanelState(): ParsedPanelState | null {
  return parsePanelState(readLocalJson<unknown>(PANEL_KEY));
}

function readLocalDraft(fileId: number): LocalDraft | null {
  const raw = readLocalJson<Partial<LocalDraft>>(DRAFT_KEY_PREFIX + fileId);
  if (!raw || typeof raw.content !== 'string' || typeof raw.baseHash !== 'string') {
    return null;
  }
  return {
    content: raw.content,
    baseHash: raw.baseHash,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    hostId: typeof raw.hostId === 'number' ? raw.hostId : undefined,
    remotePath: typeof raw.remotePath === 'string' ? raw.remotePath : undefined,
  };
}

export function initEditorStorage(): Promise<void> {
  initPromise ??= (async () => {
    if (!isTauriEnv()) return;
    try {
      const payload = await invoke<EditorLoadStatePayload | null>('editor_load_state');

      // 1) 面板状态：DB 与 localStorage 降级副本按 updatedAt 取新；较新的本地副本回写 DB
      const dbPanel = parsePanelState(payload?.panelStateJson ?? null);
      const localPanel = readLocalPanelState();
      let chosenPanel: EditorPanelStateSnapshot | null = dbPanel?.snapshot ?? null;
      let chosenPanelAt = dbPanel?.updatedAt ?? 0;
      if (localPanel && (!dbPanel || localPanel.updatedAt > dbPanel.updatedAt)) {
        chosenPanel = localPanel.snapshot;
        chosenPanelAt = localPanel.updatedAt;
        // invoke 已恢复：把较新的本地副本同步回 SQLCipher，成功后清理本地兜底
        void invoke('editor_save_panel_state', {
          stateJson: JSON.stringify({ ...localPanel.snapshot, updatedAt: localPanel.updatedAt }),
        })
          .then(() => removeLocalKey(PANEL_KEY))
          .catch((err) => {
            console.error('[editorStorage] 回写面板状态失败:', err);
          });
      } else if (dbPanel && localPanel) {
        removeLocalKey(PANEL_KEY);
      }
      if (panelStateCache === null || chosenPanelAt >= panelStateCacheUpdatedAt) {
        panelStateCache = chosenPanel;
        panelStateCacheUpdatedAt = chosenPanelAt;
      }

      // 2) 草稿：只缓存当前面板打开文件关联的草稿（孤儿子项不再常驻内存）；
      //    与 localStorage 降级副本按 updatedAt 取新，较新的本地草稿回写 SQLCipher
      const reachableFileIds = new Set<number>(
        (panelStateCache?.files ?? [])
          .map((file) => file.id)
          .filter((id): id is number => typeof id === 'number'),
      );
      const rows: EditorDraftRow[] =
        payload && Array.isArray(payload.drafts) ? payload.drafts : [];
      for (const row of rows) {
        if (
          !row ||
          typeof row.fileId !== 'number' ||
          typeof row.content !== 'string' ||
          typeof row.baseHash !== 'string'
        ) {
          continue;
        }
        if (!reachableFileIds.has(row.fileId)) continue;
        const dbUpdatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : 0;
        const local = readLocalDraft(row.fileId);
        const cached = draftCache.get(row.fileId);
        let content = row.content;
        let baseHash = row.baseHash;
        let updatedAt = dbUpdatedAt;
        if (local && local.updatedAt > updatedAt) {
          content = local.content;
          baseHash = local.baseHash;
          updatedAt = local.updatedAt;
          const descriptor = panelStateCache?.files.find((file) => file.id === row.fileId);
          const hostId = local.hostId ?? descriptor?.hostId;
          const remotePath = local.remotePath ?? descriptor?.remotePath;
          if (typeof hostId === 'number' && typeof remotePath === 'string') {
            void invoke('editor_save_draft', {
              fileId: row.fileId,
              hostId,
              remotePath,
              baseHash,
              content,
            }).catch((err) => {
              console.error('[editorStorage] 回写本地草稿失败:', err);
            });
          }
        } else if (local) {
          removeLocalKey(DRAFT_KEY_PREFIX + row.fileId);
        }
        if (!cached || updatedAt >= cached.updatedAt) {
          cacheDraftEntry(row.fileId, content, baseHash, updatedAt);
        }
      }
      // DB 中无对应行但本地存在兜底草稿：面板中仍打开的文件恢复进缓存并回写 DB
      for (const file of panelStateCache?.files ?? []) {
        if (draftCache.has(file.id)) continue;
        const local = readLocalDraft(file.id);
        if (!local) continue;
        cacheDraftEntry(file.id, local.content, local.baseHash, local.updatedAt);
        void invoke('editor_save_draft', {
          fileId: file.id,
          hostId: file.hostId,
          remotePath: file.remotePath,
          baseHash: local.baseHash,
          content: local.content,
        }).catch((err) => {
          console.error('[editorStorage] 回写本地草稿失败:', err);
        });
      }
    } catch (err) {
      // 预取失败不设粘性标记：仅本次同步读走 localStorage 兜底，后续读写仍尝试 invoke
      console.error('[editorStorage] editor_load_state 失败，本次降级 localStorage:', err);
    }
  })();
  return initPromise;
}

export const editorStorage: IEditorStorage = {
  loadPanelState(): EditorPanelStateSnapshot | null {
    if (panelStateCache) return panelStateCache;
    // 预取未就绪（或 DB 无数据）：同步读 localStorage 兜底
    return readLocalPanelState()?.snapshot ?? null;
  },

  savePanelState(snapshot: EditorPanelStateSnapshot): void {
    const updatedAt = Date.now();
    panelStateCache = snapshot;
    panelStateCacheUpdatedAt = updatedAt;
    const stateJson = JSON.stringify({ ...snapshot, updatedAt });
    if (!isTauriEnv()) {
      writeLocalJson(PANEL_KEY, { ...snapshot, updatedAt });
      return;
    }
    void invoke('editor_save_panel_state', { stateJson }).catch((err) => {
      console.error('[editorStorage] editor_save_panel_state 失败，降级 localStorage:', err);
      writeLocalJson(PANEL_KEY, { ...snapshot, updatedAt });
    });
  },

  loadDraft(fileId: number): { content: string; baseHash: string } | null {
    const cached = touchDraft(fileId);
    if (cached) return { content: cached.content, baseHash: cached.baseHash };
    const local = readLocalDraft(fileId);
    if (local) {
      cacheDraftEntry(fileId, local.content, local.baseHash, local.updatedAt);
      return { content: local.content, baseHash: local.baseHash };
    }
    return null;
  },

  saveDraft(file: EditorFileDescriptor, content: string): void {
    const baseHash = file.baseHash ?? '';
    const updatedAt = Date.now();
    cacheDraftEntry(file.id, content, baseHash, updatedAt);
    const localFallback = () => {
      writeLocalJson(DRAFT_KEY_PREFIX + file.id, {
        content,
        baseHash,
        updatedAt,
        hostId: file.hostId,
        remotePath: file.remotePath,
      });
    };
    if (!isTauriEnv()) {
      localFallback();
      return;
    }
    void invoke('editor_save_draft', {
      fileId: file.id,
      hostId: file.hostId,
      remotePath: file.remotePath,
      baseHash,
      content,
    }).catch((err) => {
      console.error('[editorStorage] editor_save_draft 失败，降级 localStorage:', err);
      localFallback();
    });
  },

  deleteDraft(fileId: number): void {
    removeCachedDraft(fileId);
    removeLocalKey(DRAFT_KEY_PREFIX + fileId);
    if (!isTauriEnv()) return;
    void invoke('editor_delete_draft', { fileId }).catch((err) => {
      console.error('[editorStorage] editor_delete_draft 失败:', err);
    });
  },

  loadViewState(fileId: number): unknown {
    // viewState 为纯 UI 状态，无需进数据库，全环境 localStorage
    return readLocalJson(VIEWSTATE_KEY_PREFIX + fileId);
  },

  saveViewState(fileId: number, viewState: unknown): void {
    writeLocalJson(VIEWSTATE_KEY_PREFIX + fileId, viewState);
  },
};

// 模块加载即自启预取（骨架若显式调用 initEditorStorage() 则复用同一 promise）
if (typeof window !== 'undefined') {
  void initEditorStorage();
}
