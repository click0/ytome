/**
 * Час із SQLite: CURRENT_TIMESTAMP зберігає UTC як "YYYY-MM-DD HH:MM:SS" без зони,
 * а new Date() розбирає такий рядок як локальний час — зсув на часовий пояс.
 */
export function parseSqliteTime(value?: string | null): Date | null {
  if (!value) return null;
  const hasZone = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(value);
  const d = new Date(hasZone ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

const ISO_DATE = /^\d{4}-\d{2}(-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?)?$/i;

/** Дата в ISO 8601 → Date або null. Без ISO-форми new Date("foo 1") дає 2001 рік */
export function parseIsoDate(value: string): Date | null {
  const v = value.trim();
  if (!ISO_DATE.test(v)) return null;
  const d = new Date(v.replace(' ', 'T'));
  // 2026-02-31 JS мовчки переносить на березень
  const day = v.slice(8, 10);
  if (Number.isNaN(d.getTime())) return null;
  if (day && new Date(`${v.slice(0, 10)}T00:00:00Z`).getUTCDate() !== parseInt(day)) return null;
  return d;
}

const UNIT_MS: Record<string, number> = { h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000, m: 30 * 86_400_000, y: 365 * 86_400_000 };

/** Початок періоду: "12h", "3d", "2w", "1m" (30 днів), "1y" або ISO-дата; null — не розпізнано */
export function parseSince(value: string, now = Date.now()): string | null {
  const v = value.trim();
  const m = v.match(/^(\d{1,4})\s*([hdwmy])$/i);
  if (m) return new Date(now - parseInt(m[1]) * UNIT_MS[m[2].toLowerCase()]).toISOString();
  return parseIsoDate(v)?.toISOString() ?? null;
}
