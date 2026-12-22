/**
 * Спільна робота з текстом із зовнішніх джерел: XML-сутності, XML 1.0, обрізання.
 */

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Символ за номером або null: поза Unicode, сурогати й NUL — не символи */
function fromCodePoint(n: number): string | null {
  if (!Number.isInteger(n) || n <= 0 || n > 0x10FFFF || (n >= 0xD800 && n <= 0xDFFF)) return null;
  return String.fromCodePoint(n);
}

/**
 * XML/HTML-сутності → символи, рівно один раз ("&#38;lt;" → "&lt;", а не "<").
 * Невідома чи неможлива сутність лишається як є — одна бита не ламає весь документ.
 */
export function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,10})|#x([0-9a-f]{1,8})|(amp|lt|gt|quot|apos|nbsp));/gi, (whole, dec, hex, name) => {
    if (name) return NAMED[name.toLowerCase()];
    return fromCodePoint(dec ? parseInt(dec, 10) : parseInt(hex, 16)) ?? whole;
  });
}

/**
 * Символи, яких не можна передавати системі — у шляху до файлу, аргументі чи змінній
 * середовища процесу: NUL і «несимволи» Unicode (U+FFFE, U+10FFFF…). U+10FFFF на Windows
 * аварійно завершує весь процес Node — assert у libuv, який не перехопити через try/catch.
 */
export const UNSAFE_FOR_OS = /[\0\p{Noncharacter_Code_Point}]/u;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Текст для XML 1.0: розмітка екранована, заборонені символи прибрані */
export function escapeXml(s: string): string {
  return s
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replace(LONE_SURROGATE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Те саме для значення атрибута: переноси рядків і табуляція інакше стали б пробілами */
export function escapeXmlAttr(s: string): string {
  return escapeXml(s).replace(/[\t\n\r]/g, c => `&#${c.charCodeAt(0)};`);
}

/** Позиція розрізу не далі за end, що не розриває емодзі (сурогатну пару) */
export function safeCut(s: string, end: number): number {
  if (end <= 0 || end >= s.length) return Math.max(0, Math.min(end, s.length));
  const before = s.charCodeAt(end - 1);
  const after = s.charCodeAt(end);
  return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF ? end - 1 : end;
}

/** Перші max символів; половинка емодзі в кінці робила б рядок некоректним для JSON API */
export function truncateText(s: string, max: number): string {
  return s.slice(0, safeCut(s, max));
}
