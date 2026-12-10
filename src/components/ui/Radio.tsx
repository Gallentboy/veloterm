import { cn } from '@/lib/utils';

export interface RadioProps {
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
  className?: string;
}

/**
 * 自绘单选框（替代原生 `<input type="radio">`）：
 * 适配深浅色主题 token。
 */
export function Radio({
  checked,
  onChange,
  disabled = false,
  id,
  'aria-label': ariaLabel,
  className,
}: RadioProps) {
  return (
    <button
      id={id}
      type="button"
      role="radio"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => {
        if (!disabled && !checked) {
          onChange();
        }
      }}
      className={cn(
        'inline-flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors outline-none',
        'focus-visible:ring-2 focus-visible:ring-terminal-blue/40',
        checked
          ? 'border-terminal-blue bg-input'
          : 'border-border bg-input hover:border-terminal-blue/70',
        disabled && 'cursor-not-allowed opacity-50',
        className,
      )}
    >
      {checked ? <span className="size-2 rounded-full bg-terminal-blue" /> : null}
    </button>
  );
}
