import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  addTerminalSession,
  markSessionDisconnected,
  markSessionReconnecting,
  persistTerminalPanelState,
  readStoredTerminalPanelState,
  removeTerminalSession,
  type TerminalPanelState,
  type TerminalSessionDescriptor,
} from './terminalPanelState';
import { invoke } from '@tauri-apps/api/core';
import { terminalSessionRegistry } from './terminalSessionRegistry';
import { getDbKv, setDbKv } from '@/services/dbStorage';
import { defaultTerminalTransport } from './transport';
import type { ITerminalTransport } from './types';

export type TerminalLayoutMode = 'tabs' | 'grid';

export interface TerminalContextValue {
  transport: ITerminalTransport;
  sessions: TerminalSessionDescriptor[];
  activeSession: TerminalSessionDescriptor | null;
  activeSessionId: number;
  layoutMode: TerminalLayoutMode;
  setLayoutMode: (mode: TerminalLayoutMode) => void;
  toggleLayoutMode: () => void;
  /** 服务器资源监控开关（每会话独立、默认关）：开 = 该 SSH 会话底部展示监控条并后台采样；
   * 会话是运行期实体（不跨启动恢复），被控态不落库、关会话即清理 */
  resourceMonitorBySession: Record<number, boolean>;
  toggleResourceMonitor: (sessionId: number) => void;
  maximizedSessionId: number | null;
  setMaximizedSessionId: (sessionId: number | null) => void;
  isBroadcastActive: boolean;
  setIsBroadcastActive: (active: boolean) => void;
  toggleBroadcast: () => void;
  /** 终端联动目标 session id 集合：非空即联动生效（任一目标内的用户输入实时镜像到其余目标） */
  broadcastTargets: number[];
  setBroadcastTargets: (ids: number[]) => void;
  createSession: (params?: { cwd?: string; hostId?: number; customTitle?: string }) => number;
  closeSession: (sessionId: number) => void;
  activateSession: (sessionId: number) => void;
  updateShellLabel: (sessionId: number, shellLabel: string | null) => void;
  /** 双击 Tab 重命名（customTitle 为空回退 shellLabel / 默认名） */
  renameSession: (sessionId: number, customTitle: string | null) => void;
  clearSession: (sessionId: number) => void;
  /** 标记会话为断开态（SSH 连接断开/启动失败时调用，Tab 保留；断开提示由 TerminalSession 写进 xterm） */
  markDisconnected: (sessionId: number, reason: string) => void;
  /** 重连：释放旧 xterm 与后端会话，remount 后走全新 SSH 连接 */
  reconnectSession: (sessionId: number) => void;
}

const LAYOUT_MODE_STORAGE_KEY = 'veloterm:terminal:layout-mode';

const TerminalContext = createContext<TerminalContextValue | null>(null);

export function TerminalProvider({
  children,
  transport = defaultTerminalTransport,
}: {
  children: ReactNode;
  transport?: ITerminalTransport;
}) {
  const [panelState, setPanelState] = useState<TerminalPanelState>(() =>
    readStoredTerminalPanelState(),
  );
  // panelState 的同步镜像：createSession 等需要立即拿到新 id（不能等 React
  // 批处理执行 updater，也不能在 updater 里做副作用——StrictMode 会双调用）
  const panelStateRef = useRef(panelState);

  const updatePanelState = useCallback(
    (updater: (current: TerminalPanelState) => TerminalPanelState): TerminalPanelState => {
      const next = updater(panelStateRef.current);
      if (next !== panelStateRef.current) {
        panelStateRef.current = next;
        setPanelState(next);
      }
      return next;
    },
    [],
  );

  const [layoutMode, setLayoutModeState] = useState<TerminalLayoutMode>(() => {
    const raw = getDbKv(LAYOUT_MODE_STORAGE_KEY);
    return raw === 'grid' ? 'grid' : 'tabs';
  });
  const [maximizedSessionId, setMaximizedSessionId] = useState<number | null>(null);
  const [isBroadcastActive, setIsBroadcastActive] = useState<boolean>(false);
  const [broadcastTargets, setBroadcastTargets] = useState<number[]>([]);
  const [terminalRegistryVersion, setTerminalRegistryVersion] = useState(0);

  const setLayoutMode = useCallback((mode: TerminalLayoutMode) => {
    setLayoutModeState(mode);
    setDbKv(LAYOUT_MODE_STORAGE_KEY, mode);
  }, []);

  const toggleLayoutMode = useCallback(() => {
    setLayoutModeState((prev) => {
      const next = prev === 'grid' ? 'tabs' : 'grid';
      setDbKv(LAYOUT_MODE_STORAGE_KEY, next);
      return next;
    });
  }, []);

  // 服务器资源监控：每会话独立开关（默认关，仅显式开启才展示监控条并后台采样）
  const [resourceMonitorBySession, setResourceMonitorBySession] = useState<
    Record<number, boolean>
  >({});
  const toggleResourceMonitor = useCallback((sessionId: number) => {
    setResourceMonitorBySession((prev) => ({ ...prev, [sessionId]: !prev[sessionId] }));
  }, []);

  const toggleBroadcast = useCallback(() => {
    setIsBroadcastActive((prev) => !prev);
    // 关闭控制条时清空联动目标，镜像立即停止（重新打开时由下方 effect 初始化为全选）
    setBroadcastTargets([]);
  }, []);

  useEffect(() => {
    persistTerminalPanelState(panelState);
  }, [panelState]);

  // 联动首次打开时默认全选当前终端：放在 Provider（跨 TerminalScreen 卸载/重挂存活），
  // 避免控制条重挂载时 initializedRef 归零把用户手动勾选覆盖回全选
  const broadcastWasActiveRef = useRef(false);
  useEffect(() => {
    if (!isBroadcastActive) {
      broadcastWasActiveRef.current = false;
      return;
    }
    if (broadcastWasActiveRef.current) return;
    broadcastWasActiveRef.current = true;
    setBroadcastTargets((prev) => (prev.length > 0 ? prev : panelState.sessionIds));
  }, [isBroadcastActive, panelState.sessionIds]);

  // 订阅注册表变化：terminalId 异步就绪/会话释放后重新计算联动组映射
  useEffect(() => terminalSessionRegistry.subscribe(() => setTerminalRegistryVersion((v) => v + 1)), []);

  // 联动集合同步给后端：ZMODEM 命中聚合（联动时多台同时 sz/rz 只弹一次对话框）。
  // 注意后端 ZmodemAggregator 按后端 terminalId 建表，必须把前端 sessionId 映射过去，
  // 未就绪的会话过滤掉并等待 registry 事件触发重发；后端 set_group 只增不删，
  // 集合收缩时先发空组整体清空再登记新集合。
  const lastBroadcastIdsRef = useRef<number[]>([]);
  const broadcastSyncedRef = useRef(false);
  const broadcastSyncRef = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    const nextIds = isBroadcastActive
      ? broadcastTargets
          .map((sid) => terminalSessionRegistry.getTerminalId(sid))
          .filter((id): id is number => typeof id === 'number')
      : [];
    broadcastSyncRef.current = broadcastSyncRef.current
      .then(async () => {
        const previous = lastBroadcastIdsRef.current;
        const unchanged =
          broadcastSyncedRef.current &&
          previous.length === nextIds.length &&
          previous.every((id, index) => id === nextIds[index]);
        if (unchanged) return;
        try {
          const needsReset = previous.some((id) => !nextIds.includes(id));
          if (needsReset) {
            await invoke('terminal_set_broadcast_group', { sessionIds: [] });
            if (nextIds.length === 0) {
              lastBroadcastIdsRef.current = nextIds;
              broadcastSyncedRef.current = true;
              return;
            }
          }
          await invoke('terminal_set_broadcast_group', { sessionIds: nextIds });
          lastBroadcastIdsRef.current = nextIds;
          broadcastSyncedRef.current = true;
        } catch {
          // 纯浏览器预览环境无后端：忽略
        }
      })
      .catch(() => {});
  }, [isBroadcastActive, broadcastTargets, terminalRegistryVersion]);

  const createSession = useCallback(
    (params?: { cwd?: string; hostId?: number; customTitle?: string }) => {
      let createdId = 0;
      updatePanelState((current) => {
        const { state, session } = addTerminalSession(current, params);
        createdId = session.id;
        return state;
      });
      return createdId;
    },
    [updatePanelState],
  );

  const closeSession = useCallback(
    (sessionId: number) => {
      // 先释放 xterm 实例与底层 Channel 会话，再更新 Tab 列表；关闭非重连，
      // 不保留滚动缓冲快照（sessionId 不复用，快照无处消费）
      terminalSessionRegistry.release(sessionId, { preserveSnapshot: false });
      setMaximizedSessionId((prev) => (prev === sessionId ? null : prev));
      setResourceMonitorBySession((prev) => {
        if (!(sessionId in prev)) return prev;
        const { [sessionId]: _closed, ...rest } = prev;
        return rest;
      });
      updatePanelState((current) => removeTerminalSession(current, sessionId).state);
    },
    [updatePanelState],
  );

  const activateSession = useCallback(
    (sessionId: number) => {
      updatePanelState((current) => {
        if (!current.sessions[sessionId] || current.activeSessionId === sessionId) {
          return current;
        }
        return {
          ...current,
          activeSessionId: sessionId,
        };
      });
    },
    [updatePanelState],
  );

  const updateShellLabel = useCallback(
    (sessionId: number, shellLabel: string | null) => {
      updatePanelState((current) => {
        const session = current.sessions[sessionId];
        if (!session || session.shellLabel === shellLabel) {
          return current;
        }
        return {
          ...current,
          sessions: {
            ...current.sessions,
            [sessionId]: {
              ...session,
              shellLabel,
            },
          },
        };
      });
    },
    [updatePanelState],
  );

  // 双击 Tab 重命名：写入 customTitle（null 清除，回退 shellLabel / 默认名）
  const renameSession = useCallback(
    (sessionId: number, customTitle: string | null) => {
      updatePanelState((current) => {
        const session = current.sessions[sessionId];
        const nextTitle = customTitle ?? undefined;
        if (!session || session.customTitle === nextTitle) {
          return current;
        }
        return {
          ...current,
          sessions: {
            ...current.sessions,
            [sessionId]: {
              ...session,
              customTitle: nextTitle,
            },
          },
        };
      });
    },
    [updatePanelState],
  );

  const clearSession = useCallback((sessionId: number) => {
    terminalSessionRegistry.clear(sessionId);
  }, []);

  const markDisconnected = useCallback(
    (sessionId: number, reason: string) => {
      updatePanelState((current) => markSessionDisconnected(current, sessionId, reason));
    },
    [updatePanelState],
  );

  // 重连 = 释放旧 xterm 实例与后端会话（保留滚动缓冲快照供新实例恢复），
  // 再将状态置回 active 并 bump reconnectNonce，强制 TerminalSession remount 走全新创建路径
  const reconnectSession = useCallback(
    (sessionId: number) => {
      terminalSessionRegistry.release(sessionId, { preserveSnapshot: true });
      updatePanelState((current) => markSessionReconnecting(current, sessionId));
    },
    [updatePanelState],
  );

  const sessions = useMemo(
    () =>
      panelState.sessionIds
        .map((id) => panelState.sessions[id])
        .filter((s): s is TerminalSessionDescriptor => Boolean(s)),
    [panelState.sessionIds, panelState.sessions],
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === panelState.activeSessionId) ?? sessions[0] ?? null,
    [panelState.activeSessionId, sessions],
  );

  const value = useMemo<TerminalContextValue>(
    () => ({
      transport,
      sessions,
      activeSession,
      activeSessionId: activeSession?.id ?? 0,
      layoutMode,
      setLayoutMode,
      toggleLayoutMode,
      resourceMonitorBySession,
      toggleResourceMonitor,
      maximizedSessionId,
      setMaximizedSessionId,
      isBroadcastActive,
      setIsBroadcastActive,
      toggleBroadcast,
      broadcastTargets,
      setBroadcastTargets,
      createSession,
      closeSession,
      activateSession,
      updateShellLabel,
      clearSession,
      renameSession,
      markDisconnected,
      reconnectSession,
    }),
    [
      activateSession,
      activeSession,
      clearSession,
      closeSession,
      createSession,
      isBroadcastActive,
      broadcastTargets,
      layoutMode,
      markDisconnected,
      maximizedSessionId,
      reconnectSession,
      resourceMonitorBySession,
      sessions,
      setLayoutMode,
      toggleBroadcast,
      toggleLayoutMode,
      toggleResourceMonitor,
      transport,
      updateShellLabel,
      renameSession,
    ],
  );

  return <TerminalContext value={value}>{children}</TerminalContext>;
}

export function useTerminalStore(): TerminalContextValue {
  const ctx = useContext(TerminalContext);
  if (!ctx) {
    throw new Error('useTerminalStore 必须在 TerminalProvider 内使用');
  }
  return ctx;
}
