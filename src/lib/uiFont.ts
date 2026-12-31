/**
 * 界面基础字号（`--ui-font-size`）读取工具。
 *
 * Monaco 等以数值配置字号的场景无法直接消费 CSS 变量，统一经此换算，
 * 让编辑器字号跟随界面字号缩放（默认 14px 时 `monacoFontSize(1)` = 13）。
 */
export function getUiFontSizePx(): number {
  if (typeof window === 'undefined') return 14;
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue('--ui-font-size')
    .trim();
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed >= 8 ? parsed : 14;
}

/** 以界面基础字号减去 `offsetPx` 得到 Monaco 字号（最低 9px 防不可读） */
export function monacoFontSize(offsetPx = 1): number {
  return Math.max(9, getUiFontSizePx() - offsetPx);
}
