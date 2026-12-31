import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAnchoredPanel } from '@/hooks/useAnchoredPanel';
import { useDismissOnOutsidePointer } from '@/hooks/useDismissOnOutsidePointer';
import { cn } from '@/lib/utils';

export interface DateTimePickerProps {
  /** 格式：YYYY-MM-DDTHH:mm（与原 datetime-local 值格式兼容） */
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  /** 附加到触发按钮的样式（如校验失败时的 border-destructive/50）；外框固定 relative */
  className?: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseValue(val: string): Date {
  if (val) {
    const parsed = new Date(val);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const now = new Date();
  now.setSeconds(0, 0);
  return now;
}

function formatIsoLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 自绘日期时间选择器（替代原生 `<input type="datetime-local">`）：
 * 样式对齐 SelectMenu 弹层（bg-menu / border-border），适配深浅色主题。
 */
export function DateTimePicker({
  value,
  onChange,
  placeholder = 'YYYY-MM-DD HH:mm',
  disabled = false,
  className,
}: DateTimePickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const current = useMemo(() => parseValue(value), [value]);
  const [viewYear, setViewYear] = useState(current.getFullYear());
  const [viewMonth, setViewMonth] = useState(current.getMonth());

  const { anchorRef, panelRef, position, measure } = useAnchoredPanel(open);

  useDismissOnOutsidePointer(open, [anchorRef, panelRef], () => setOpen(false));

  const calendarDays = useMemo(() => {
    const firstDay = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells: Array<number | null> = [];
    for (let i = 0; i < firstDay; i += 1) cells.push(null);
    for (let d = 1; d <= daysInMonth; d += 1) cells.push(d);
    return cells;
  }, [viewYear, viewMonth]);

  const selectDate = (day: number) => {
    const next = new Date(current);
    next.setFullYear(viewYear, viewMonth, day);
    onChange(formatIsoLocal(next));
  };

  const adjustTime = (field: 'hour' | 'minute', delta: number) => {
    const next = new Date(current);
    if (field === 'hour') {
      next.setHours((next.getHours() + delta + 24) % 24);
    } else {
      next.setMinutes((next.getMinutes() + delta + 60) % 60);
    }
    onChange(formatIsoLocal(next));
  };

  const displayText = value
    ? `${current.getFullYear()}-${pad2(current.getMonth() + 1)}-${pad2(current.getDate())} ${pad2(current.getHours())}:${pad2(current.getMinutes())}`
    : '';

  const weekdayLabels = [
    t('common.weekdaySun', '日'),
    t('common.weekdayMon', '一'),
    t('common.weekdayTue', '二'),
    t('common.weekdayWed', '三'),
    t('common.weekdayThu', '四'),
    t('common.weekdayFri', '五'),
    t('common.weekdaySat', '六'),
  ];

  return (
    <div ref={anchorRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open) {
            setViewYear(current.getFullYear());
            setViewMonth(current.getMonth());
            // 展开前先按锚点 rect 测位（与 SelectMenu 同口径），position 就绪后弹层才挂载
            measure();
          }
          setOpen((v) => !v);
        }}
        className={cn(
          'flex h-8 w-full items-center justify-between gap-2 rounded-md border border-border bg-input px-2.5 font-mono text-ui-xs text-foreground outline-none transition-colors hover:border-border-hover focus-visible:ring-2 focus-visible:ring-terminal-blue/40',
          disabled && 'cursor-not-allowed opacity-50',
          className,
        )}
      >
        <span className={displayText ? 'text-foreground' : 'text-foreground-subtlest'}>
          {displayText || placeholder}
        </span>
        <Calendar className="size-3.5 shrink-0 text-foreground-subtle" />
      </button>

      {open &&
        position &&
        createPortal(
          <div
            ref={panelRef}
            style={{
              position: 'fixed',
              top: position.top,
              left: position.left,
            }}
            className="z-[80] w-64 rounded-xl border border-border bg-menu p-3 text-ui-xs text-foreground shadow-xl"
          >
            <div className="mb-2 flex items-center justify-between">
              <button
                type="button"
                onClick={() => {
                  if (viewMonth === 0) {
                    setViewYear((y) => y - 1);
                    setViewMonth(11);
                  } else {
                    setViewMonth((m) => m - 1);
                  }
                }}
                className="rounded p-1 text-foreground-subtle hover:bg-menu-hover hover:text-foreground"
              >
                <ChevronLeft className="size-3.5" />
              </button>
              <span className="font-mono font-semibold">
                {viewYear}-{pad2(viewMonth + 1)}
              </span>
              <button
                type="button"
                onClick={() => {
                  if (viewMonth === 11) {
                    setViewYear((y) => y + 1);
                    setViewMonth(0);
                  } else {
                    setViewMonth((m) => m + 1);
                  }
                }}
                className="rounded p-1 text-foreground-subtle hover:bg-menu-hover hover:text-foreground"
              >
                <ChevronRight className="size-3.5" />
              </button>
            </div>

            <div className="mb-1 grid grid-cols-7 text-center text-ui-xs text-foreground-subtlest">
              {weekdayLabels.map((label) => (
                <span key={label}>{label}</span>
              ))}
            </div>

            <div className="grid grid-cols-7 gap-0.5 text-center font-mono text-ui-2xs">
              {calendarDays.map((day, idx) => {
                if (day === null) return <span key={`empty-${idx}`} />;
                const isSelected =
                  current.getFullYear() === viewYear &&
                  current.getMonth() === viewMonth &&
                  current.getDate() === day;
                return (
                  <button
                    key={day}
                    type="button"
                    onClick={() => selectDate(day)}
                    className={cn(
                      'rounded py-1 transition-colors',
                      isSelected
                        ? 'bg-terminal-blue font-semibold text-white'
                        : 'hover:bg-menu-hover',
                    )}
                  >
                    {day}
                  </button>
                );
              })}
            </div>

            <div className="mt-2.5 flex items-center justify-between border-t border-border/60 pt-2 font-mono">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => adjustTime('hour', -1)}
                  className="rounded border border-border/60 px-1.5 py-0.5 hover:bg-menu-hover"
                >
                  -
                </button>
                <span className="w-6 text-center font-semibold">{pad2(current.getHours())}</span>
                <button
                  type="button"
                  onClick={() => adjustTime('hour', 1)}
                  className="rounded border border-border/60 px-1.5 py-0.5 hover:bg-menu-hover"
                >
                  +
                </button>
              </div>
              <span>:</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => adjustTime('minute', -1)}
                  className="rounded border border-border/60 px-1.5 py-0.5 hover:bg-menu-hover"
                >
                  -
                </button>
                <span className="w-6 text-center font-semibold">{pad2(current.getMinutes())}</span>
                <button
                  type="button"
                  onClick={() => adjustTime('minute', 1)}
                  className="rounded border border-border/60 px-1.5 py-0.5 hover:bg-menu-hover"
                >
                  +
                </button>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded bg-terminal-blue px-2 py-0.5 text-ui-2xs font-sans font-medium text-white"
              >
                {t('common.ok', '确定')}
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
