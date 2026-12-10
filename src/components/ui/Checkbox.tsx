import { Check, Minus } from 'lucide-react';
import type { MouseEvent } from 'react';
import { cn } from '@/lib/utils';

export interface CheckboxProps {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
  className?: string;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
}

/**
 * 自绘复选框（替代原生 `<input type="checkbox">`）：
 * 统一使用工程主题 token（border-border / bg-input / bg-terminal-blue），
 * 适配深浅色模式与三态（checked / indeterminate）。
 */
export function Checkbox({
  checked,
  indeterminate = false,
  onChange,
  disabled = false,
  id,
  'aria-label': ariaLabel,
  className,
  onClick,
}: CheckboxProps) {
  const active = checked || indeterminate;
  return (
    <button
      id={id}
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? 'mixed' : checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={(e) => {
        onClick?.(e);
        if (!disabled) {
          onChange(!checked);
        }
      }}
      className={cn(
        'inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors outline-none',
        'focus-visible:ring-2 focus-visible:ring-terminal-blue/40',
        active
          ? 'border-terminal-blue bg-terminal-blue text-white'
          : 'border-border bg-input text-transparent hover:border-terminal-blue/70',
        disabled && 'cursor-not-allowed opacity-50',
        className,
      )}
    >
      {indeterminate ? (
        <Minus className="size-3 stroke-[2.5]" />
      ) : checked ? (
        <Check className="size-3 stroke-[2.5]" />
      ) : null}
    </button>
  );
}
