import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from 'react';

interface ModalLayerEntry {
  id: symbol;
  /** React 树中的嵌套深度：ModalLayerScope 每包裹一层 +1，深层弹层优先响应 */
  depth: number;
  /** 注册顺序（同深度时的后进先出依据） */
  order: number;
}

/** 当前打开中的模态层栈（按 depth/order 求栈顶，只有栈顶层响应 Escape） */
const modalLayerStack: ModalLayerEntry[] = [];
const ModalDepthContext = createContext(0);
let nextModalLayerOrder = 0;

function topModalLayerId(): symbol | null {
  if (modalLayerStack.length === 0) return null;
  let top = modalLayerStack[0]!;
  for (const entry of modalLayerStack) {
    if (entry.depth > top.depth || (entry.depth === top.depth && entry.order > top.order)) {
      top = entry;
    }
  }
  return top.id;
}

/**
 * 模态内容作用域：为子树里的嵌套 Modal / ConfirmDialog 提供深度 +1 的上下文。
 * React 的 effect 是子先父后执行，单靠注册顺序无法判定嵌套弹层的栈顶，故用
 * Context 深度兜底（子弹层永远优先于父弹层）。
 */
export function ModalLayerScope({ children }: { children: ReactNode }) {
  const depth = useContext(ModalDepthContext);
  return createElement(ModalDepthContext.Provider, { value: depth + 1, children });
}

/**
 * 模态层的 Escape 关闭与栈管理（Modal / ConfirmDialog 共用）。
 *
 * - 监听挂 `document` 冒泡阶段：先于 `window` 上的全局快捷键处理器（终端页 Esc
 *   退出最大化/关闭联动等），命中后 `stopPropagation()` 阻止事件继续上抛——
 *   避免关闭弹窗的同时触发背景快捷键。
 * - 嵌套弹层（Modal 内再开 Modal / ConfirmDialog）只有栈顶响应，防止 Esc 一次关两层；
 *   自定义捕获阶段的弹层（如 HostFormDialog 的密码历史）仍可先阻断本监听。
 * - `enabled=false`（如确认弹窗 busy 中）时仍消费 Escape（阻止下层误关），但不触发回调。
 */
export function useEscapeLayer(active: boolean, onEscape: () => void, enabled = true): void {
  const depth = useContext(ModalDepthContext);
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (!active) return;
    const layerId = Symbol('modal-layer');
    modalLayerStack.push({ id: layerId, depth, order: nextModalLayerOrder++ });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (topModalLayerId() !== layerId) return;
      event.stopPropagation();
      if (enabledRef.current) {
        onEscapeRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const index = modalLayerStack.findIndex((entry) => entry.id === layerId);
      if (index >= 0) {
        modalLayerStack.splice(index, 1);
      }
    };
  }, [active, depth]);
}
