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
  addSftpSession,
  activateSftpSession,
  persistSftpPanelState,
  readStoredSftpPanelState,
  removeSftpSession,
  renameSftpSession,
  updateSftpSessionPath,
  type SftpPanelState,
  type SftpSessionDescriptor,
} from './sftpPanelState';
import { closeSftpIfUnused } from './sftpService';

export interface SftpContextValue {
  sessions: SftpSessionDescriptor[];
  activeSession: SftpSessionDescriptor | null;
  activeSessionId: number;
  createSession: (params: { hostId: number; hostName: string; initialPath?: string }) => number;
  closeSession: (sessionId: number) => void;
  activateSession: (sessionId: number) => void;
  updateSessionPath: (sessionId: number, path: string) => void;
  /** 双击 Tab 重命名（customTitle 为空回退 hostName） */
  renameSession: (sessionId: number, customTitle: string | null) => void;
}

const SftpContext = createContext<SftpContextValue | null>(null);

export function SftpProvider({ children }: { children: ReactNode }) {
  const [panelState, setPanelState] = useState<SftpPanelState>(() =>
    readStoredSftpPanelState(),
  );
  // panelState 的同步镜像：createSession 需要立即返回新 id（不能依赖 React
  // 批处理执行 updater，也不能在 updater 里做副作用——StrictMode 会双调用）
  const panelStateRef = useRef(panelState);

  const updatePanelState = useCallback(
    (updater: (current: SftpPanelState) => SftpPanelState): SftpPanelState => {
      const next = updater(panelStateRef.current);
      if (next !== panelStateRef.current) {
        panelStateRef.current = next;
        setPanelState(next);
      }
      return next;
    },
    [],
  );

  useEffect(() => {
    persistSftpPanelState(panelState);
  }, [panelState]);

  const createSession = useCallback(
    (params: { hostId: number; hostName: string; initialPath?: string }) => {
      const { state, session } = addSftpSession(panelStateRef.current, params);
      updatePanelState(() => state);
      return session.id;
    },
    [updatePanelState],
  );

  const closeSession = useCallback(
    (sessionId: number) => {
      updatePanelState((current) => removeSftpSession(current, sessionId).state);
    },
    [updatePanelState],
  );

  // 关闭 Tab 后的后端清理放在状态提交后的副作用里（不在 setState updater 内做副作用：
  // StrictMode 会双调用 updater、并发渲染也可能丢弃更新）。后端会话以 String(hostId)
  // 为键被其他功能共享（远程文件选择器/归档编辑器/预览等），只有该主机最后一个 Tab
  // 关闭且无在途共享操作时才关闭连接；否则保留连接供其他消费方继续使用。
  const prevPanelStateRef = useRef(panelState);
  useEffect(() => {
    const prev = prevPanelStateRef.current;
    prevPanelStateRef.current = panelState;
    if (prev === panelState) return;
    const collectHostIds = (state: SftpPanelState): Set<number> => {
      const ids = new Set<number>();
      for (const id of state.sessionIds) {
        const session = state.sessions[id];
        if (session) ids.add(session.hostId);
      }
      return ids;
    };
    const prevHostIds = collectHostIds(prev);
    const nextHostIds = collectHostIds(panelState);
    for (const hostId of prevHostIds) {
      if (nextHostIds.has(hostId)) continue;
      void closeSftpIfUnused(String(hostId)).catch((err) => {
        console.warn('[SFTP] Failed to close backend session on tab close:', err);
      });
    }
  }, [panelState]);

  const activateSession = useCallback(
    (sessionId: number) => {
      updatePanelState((current) => activateSftpSession(current, sessionId));
    },
    [updatePanelState],
  );

  const updateSessionPath = useCallback(
    (sessionId: number, path: string) => {
      updatePanelState((current) => updateSftpSessionPath(current, sessionId, path));
    },
    [updatePanelState],
  );

  const renameSession = useCallback(
    (sessionId: number, customTitle: string | null) => {
      updatePanelState((current) => renameSftpSession(current, sessionId, customTitle));
    },
    [updatePanelState],
  );

  const sessions = useMemo(
    () =>
      panelState.sessionIds
        .map((id) => panelState.sessions[id])
        .filter((s): s is SftpSessionDescriptor => Boolean(s)),
    [panelState.sessionIds, panelState.sessions],
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === panelState.activeSessionId) ?? sessions[0] ?? null,
    [panelState.activeSessionId, sessions],
  );

  const value = useMemo<SftpContextValue>(
    () => ({
      sessions,
      activeSession,
      activeSessionId: activeSession?.id ?? 0,
      createSession,
      closeSession,
      activateSession,
      updateSessionPath,
      renameSession,
    }),
    [
      activateSession,
      activeSession,
      closeSession,
      createSession,
      renameSession,
      sessions,
      updateSessionPath,
    ],
  );

  return <SftpContext value={value}>{children}</SftpContext>;
}

export function useSftpStore(): SftpContextValue {
  const ctx = useContext(SftpContext);
  if (!ctx) {
    throw new Error('useSftpStore 必须在 SftpProvider 内使用');
  }
  return ctx;
}
