/**
 * Числові налаштування з .env. parseInt("30хв") дає 30, а parseInt("abc") — NaN,
 * який далі мовчки вимикав обмеження (порівняння з NaN завжди false): rate limit,
 * ліміт сесій, найдовше відео для Whisper — або ламав виклик незрозумілою помилкою.
 */
import { createLogger } from './logger';

const log = createLogger('env');
const warned = new Set<string>();

/** Ціле число в межах min..max; порожнє — def, некоректне — def і попередження в лог */
export function envInt(
  name: string,
  def: number,
  opts: { min?: number; max?: number; env?: NodeJS.ProcessEnv } = {},
): number {
  const { min = 1, max = Number.MAX_SAFE_INTEGER, env = process.env } = opts;
  const raw = env[name]?.trim();
  if (!raw) return def;
  const n = /^[+-]?\d+$/.test(raw) ? Number(raw) : NaN;
  if (n >= min && n <= max) return n;
  if (!warned.has(name)) {
    warned.add(name);
    log.warn({ name, value: raw, default: def }, `${name} must be a whole number ≥ ${min} — using the default`);
  }
  return def;
}
