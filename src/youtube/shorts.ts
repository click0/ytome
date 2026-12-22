/**
 * Чи є відео Short. Окремої ознаки в YouTube Data API немає, тож — за правилом YouTube
 * (support.google.com/youtube/answer/15424877): до 3 хвилин, квадратне або вертикальне,
 * завантажене з 15 жовтня 2024; раніше — до 60 секунд.
 *
 * Офіційні канали виконавців (Official Artist Channel) перейшли на це правило
 * 8 грудня 2025, але API не каже, який канал ним є.
 */
const MAX_SEC = 180;
const OLD_MAX_SEC = 60;
const THREE_MINUTES_SINCE = Date.parse('2024-10-15T00:00:00Z');

export function isShort(v: {
  durationSec: number | null;
  publishedAt?: string | null;
  /** Розмір плеєра з player.embedWidth/embedHeight; немає — пропорції невідомі */
  width?: number;
  height?: number;
  /** Назва й опис: #shorts вирішує, лише коли пропорції невідомі */
  text?: string;
}): boolean {
  if (v.durationSec === null || v.durationSec <= 0 || v.durationSec > MAX_SEC) return false;
  const vertical = v.width && v.height ? v.width <= v.height : undefined;
  if (vertical === false) return false;
  if (v.durationSec <= OLD_MAX_SEC) return true;
  if (!(Date.parse(v.publishedAt ?? '') >= THREE_MINUTES_SINCE)) return false;
  return vertical ?? /(?<![\p{L}\p{N}_])#shorts?(?![\p{L}\p{N}_])/iu.test(v.text ?? '');
}
