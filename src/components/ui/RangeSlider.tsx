import { useCallback, useRef, type KeyboardEvent, type PointerEvent } from 'react';
import { cn } from '@/lib/utils';

export interface RangeSliderProps {
  min?: number;
  max: number;
  step?: number;
  value: number;
  onChange: (value: number) => void;
  disabled?: boolean;
  'aria-label'?: string;
  className?: string;
}

/**
 * 自绘滑块（替代原生 `<input type="range">`）：
 * 支持点击定位、指针拖拽与键盘方向键微调，适配深浅色主题。
 */
export function RangeSlider({
  min = 0,
  max,
  step = 0.05,
  value,
  onChange,
  disabled = false,
  'aria-label': ariaLabel,
  className,
}: RangeSliderProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const safeMax = Math.max(max, min + 0.0001);
  const clamped = Math.min(safeMax, Math.max(min, value));
  const percent = ((clamped - min) / (safeMax - min)) * 100;

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el || disabled) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const raw = min + ratio * (safeMax - min);
      const snapped = step > 0 ? Math.round(raw / step) * step : raw;
      onChange(Number(Math.min(safeMax, Math.max(min, snapped)).toFixed(4)));
    },
    [disabled, min, safeMax, step, onChange],
  );

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    updateFromClientX(e.clientX);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    updateFromClientX(e.clientX);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const delta = step > 0 ? step : (safeMax - min) / 50;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      onChange(Math.min(safeMax, clamped + delta));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      onChange(Math.max(min, clamped - delta));
    }
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={safeMax}
      aria-valuenow={clamped}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onKeyDown={handleKeyDown}
      className={cn(
        'relative flex h-4 min-w-28 cursor-pointer items-center select-none outline-none',
        'focus-visible:ring-2 focus-visible:ring-terminal-blue/40 rounded',
        disabled && 'cursor-not-allowed opacity-50',
        className,
      )}
    >
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface border border-border/60">
        <div
          className="h-full rounded-full bg-terminal-blue transition-[width] duration-75"
          style={{ width: `${percent}%` }}
        />
      </div>
      <div
        className="pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border border-terminal-blue bg-background shadow-xs"
        style={{ left: `${percent}%` }}
      />
    </div>
  );
}
