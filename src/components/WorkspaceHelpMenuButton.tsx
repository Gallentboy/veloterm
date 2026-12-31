import { BookOpen, CircleHelp, Info } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { Button } from '@/components/ui/button';
import { useAnchoredPanel } from '@/hooks/useAnchoredPanel';
import { useDismissOnOutsidePointer } from '@/hooks/useDismissOnOutsidePointer';

function DropdownItem({
  icon,
  children,
  onSelect,
}: {
  icon: ReactNode;
  children: ReactNode;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      // 条目 hover 圆角与 ZCode 下拉菜单一致（rounded-md）；容器为 rounded-lg。
      // whitespace-nowrap 必须有：弹层按内容收缩宽度，没有 nowrap 时菜单项会折行
      className="flex w-full cursor-default items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-1.5 text-left text-ui-sm text-foreground outline-none transition-colors hover:bg-menu-hover focus-visible:bg-menu-hover"
    >
      {icon}
      <div className="min-w-0 flex-1">{children}</div>
    </button>
  );
}

interface WorkspaceHelpMenuButtonProps {
  onShowAbout: () => void;
  onOpenManual: () => void;
}

/**
 * 头部帮助菜单（移植自 ZCode WorkspaceHelpMenuButton）：
 * ghost icon-md 问号按钮 + ControlHintTooltip，下拉包含「使用说明」与「关于」。
 *
 * 弹层经 portal 挂到 document.body + fixed 定位（useAnchoredPanel，视口夹取）；
 * 外部点击/Escape 关闭走共享 useDismissOnOutsidePointer（document 捕获阶段，
 * 不受 header 拖拽区与子树 stopPropagation 影响）。
 */
export function WorkspaceHelpMenuButton({ onShowAbout, onOpenManual }: WorkspaceHelpMenuButtonProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { anchorRef, panelRef, position, measure } = useAnchoredPanel(open);
  useDismissOnOutsidePointer(open, [anchorRef, panelRef], () => setOpen(false));

  const toggle = () => {
    if (!open) measure();
    setOpen((value) => !value);
  };

  return (
    <div ref={anchorRef} className="relative">
      <ControlHintTooltip title={t('help.menu')} side="bottom">
        <Button
          variant="ghost"
          size="icon-md"
          aria-label={t('help.menu')}
          aria-expanded={open}
          onClick={toggle}
        >
          <CircleHelp />
        </Button>
      </ControlHintTooltip>

      {open && position
        ? createPortal(
            <div
              ref={panelRef}
              style={{ position: 'fixed', top: position.top, left: position.left }}
              className="z-[80] w-max rounded-lg border border-border bg-menu p-1 shadow-lg"
            >
              <DropdownItem
                icon={<BookOpen className="size-4 shrink-0 text-foreground-subtle" />}
                onSelect={() => {
                  setOpen(false);
                  onOpenManual();
                }}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="truncate">{t('help.manual', '使用说明')}</span>
                  {/* leading-none：键帽高度收在文字行高内，两行菜单项行高一致 */}
                  <kbd className="rounded border border-border/60 bg-surface px-1 py-px font-mono text-ui-xs leading-none text-foreground-subtle">
                    F1
                  </kbd>
                </div>
              </DropdownItem>
              <DropdownItem
                icon={<Info className="size-4 shrink-0 text-foreground-subtle" />}
                onSelect={() => {
                  setOpen(false);
                  onShowAbout();
                }}
              >
                {t('help.about')}
              </DropdownItem>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
