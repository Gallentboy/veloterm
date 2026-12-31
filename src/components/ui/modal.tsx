import { X } from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ModalLayerScope, useEscapeLayer } from '@/hooks/useEscapeLayer';
import { cn } from '@/lib/utils';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.tabIndex !== -1 && el.getClientRects().length > 0,
  );
}

interface ModalProps {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  className?: string;
  /** Portal 目标容器选择器（如 'main'）：遮罩 absolute 覆盖该容器，
   * 居中与百分比宽度都相对它而非视口（容器需 relative 定位）；
   * 不传 = 挂 body、fixed inset-0 全屏遮罩 */
  containerSelector?: string;
}

/** 通用模态框：遮罩 + 面板卡片，Escape/关闭按钮关闭。 */
export function Modal({
  title,
  children,
  footer,
  onClose,
  className,
  containerSelector,
}: ModalProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  // 最新回调存 ref：两个 effect 都只在挂载时跑，重渲染不重跑
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 挂载时聚焦首个可交互元素。**依赖必须为空**：调用方传的 onClose 多为 inline 箭头
  // （每次渲染新身份），若进了依赖数组，受控输入每敲一键 effect 就重跑、焦点被
  // 抢回首元素——症状是「输一个字符就得重新点一次输入框」
  // 优先级：显式 data-autofocus → 表单控件 → 按钮；子元素自身 autoFocus 已在 commit
  // 阶段聚焦（如 SafetyGuardModal 的确认码输入框），焦点已在弹层内则不再覆盖。
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const active = document.activeElement;
    if (active && root.contains(active)) return;
    const target =
      root.querySelector<HTMLElement>('[data-autofocus]') ??
      root.querySelector<HTMLElement>(
        'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])',
      ) ??
      root.querySelector<HTMLElement>(
        'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      );
    target?.focus();
  }, []);

  // Escape 关闭：模态层栈保证只有栈顶响应，关闭时阻止事件冒泡到 window 全局
  // 快捷键处理器（终端页 Esc 退出最大化等）——见 useEscapeLayer。
  useEscapeLayer(true, () => onCloseRef.current());

  // 挂载时惰性解析一次（Modal 都是条件渲染，挂载时页面 DOM 树已就绪；
  // 不用 effect 是避免「先全屏渲染一帧再 portal」的闪烁）
  const [portalTarget] = useState<{ container: HTMLElement; scoped: boolean }>(() => {
    if (containerSelector) {
      const el = document.querySelector<HTMLElement>(containerSelector);
      if (el) return { container: el, scoped: true };
    }
    return { container: document.body, scoped: false };
  });

  // 模态焦点陷阱：Tab 只在弹层内循环（保守版——焦点经 portal 落到子弹层
  // SelectMenu/DateTimePicker 面板等弹层外节点时不做拦截，避免破坏其键盘导航）
  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const root = rootRef.current;
    if (!root) return;
    const active = document.activeElement;
    if (!active || !root.contains(active)) return;
    const focusables = getFocusableElements(root);
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (event.shiftKey) {
      if (active === first) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const dialog = (
    <ModalLayerScope>
      <div
        ref={rootRef}
        onKeyDown={handleDialogKeyDown}
        className={cn(
          'z-[70] flex items-center justify-center bg-black/25 p-6',
          // 容器模式：遮罩只盖该容器（容器需 relative，AppShell 的 main 已挂）；
          // 全屏模式：portal 到 body、fixed inset-0 覆盖视口
          portalTarget.scoped ? 'absolute inset-0' : 'fixed inset-0',
        )}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div
          className={cn(
            'flex max-h-full w-[420px] max-w-full flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl',
            className,
          )}
        >
          <header className="flex h-11 shrink-0 items-center justify-between border-b border-border/50 pl-4 pr-2">
            <span className="text-ui-base font-medium text-foreground select-none">{title}</span>
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={onClose}
              className="inline-flex size-7 items-center justify-center rounded-lg text-foreground-subtle outline-none transition-colors hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-terminal-blue/40"
            >
              <X className="size-4" />
            </button>
          </header>
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">{children}</div>
          {footer ? (
            <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border/50 p-3">
              {footer}
            </footer>
          ) : null}
        </div>
      </div>
    </ModalLayerScope>
  );

  return createPortal(dialog, portalTarget.container);
}
