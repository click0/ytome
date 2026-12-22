import { getDb } from './init';

// =============================================
// Вартість операцій YouTube Data API v3
// https://developers.google.com/youtube/v3/determine_quota_cost
//
// З 1 червня 2026 search.list має власний ліміт — 100 викликів на день — і
// не витрачає спільні 10 000 одиниць. Решта методів ділить спільний ліміт.
// =============================================

export const QUOTA_COSTS = {
  // search.list — 1 виклик із 100 (окремий ліміт)
  'search.list':            1,

  // videos.list — дешева, batch до 50 відео за раз
  'videos.list':            1,

  // channels.list
  'channels.list':          1,

  // commentThreads.list
  'commentThreads.list':    1,

  // comments.list (replies)
  'comments.list':          1,

  // captions.list
  'captions.list':          50,
} as const;

export type QuotaOperation = keyof typeof QUOTA_COSTS;

export const DAILY_QUOTA_LIMIT = 10_000;
export const DAILY_SEARCH_LIMIT = 100;

// Старі записи пошуку мають по 100 одиниць, тож рахуємо виклики, а не units
const UNITS  = "CASE operation WHEN 'search.list' THEN 1 ELSE units END";
const SHARED = "COALESCE(SUM(CASE operation WHEN 'search.list' THEN 0 ELSE units END), 0)";
const SEARCH = "COALESCE(SUM(operation = 'search.list'), 0)";

// =============================================
// Схема таблиці (додається в migrate-003)
// =============================================

export function createQuotaTable(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS quota_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      date        TEXT    NOT NULL,              -- YYYY-MM-DD (PT, див. quotaDay)
      operation   TEXT    NOT NULL,              -- search.list, videos.list, ...
      units       INTEGER NOT NULL,              -- скільки одиниць витрачено
      context     TEXT,                          -- channel_id / video_id / etc
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_quota_date ON quota_log(date);

    -- Не використовується: усе рахується з quota_log. Лишається, щоб нову базу
    -- могла відкрити й старіша версія
    CREATE TABLE IF NOT EXISTS quota_daily (
      date        TEXT PRIMARY KEY,
      total_used  INTEGER NOT NULL DEFAULT 0,
      updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

// =============================================
// Запис використання квоти
// =============================================

export function trackQuota(operation: QuotaOperation, context?: string): void {
  getDb().prepare(`
    INSERT INTO quota_log (date, operation, units, context)
    VALUES (?, ?, ?, ?)
  `).run(quotaDay(), operation, QUOTA_COSTS[operation], context || null);
}

// =============================================
// Перевірка залишку квоти
// =============================================

export interface QuotaBucket {
  used: number;
  remaining: number;
  limit: number;
  percent: number;
  warning: boolean;       // >= 80%
  critical: boolean;      // >= 95%
}

function bucket(used: number, limit: number): QuotaBucket {
  const percent = Math.round((used / limit) * 100);
  return {
    used, limit, percent,
    remaining: Math.max(0, limit - used),
    warning:   percent >= 80,
    critical:  percent >= 95,
  };
}

/** Спільний ліміт одиниць і окремо (search) — виклики search.list */
export function getQuotaStatus(): QuotaBucket & { date: string; search: QuotaBucket } {
  const date = quotaDay();
  const row = getDb().prepare(
    `SELECT ${SHARED} AS used, ${SEARCH} AS searches FROM quota_log WHERE date = ?`
  ).get(date) as { used: number; searches: number };

  return {
    date,
    ...bucket(row.used, DAILY_QUOTA_LIMIT),
    search: bucket(row.searches, DAILY_SEARCH_LIMIT),
  };
}

// =============================================
// Перевірка перед операцією
// =============================================

export function canAfford(operation: QuotaOperation): boolean {
  const status = getQuotaStatus();
  const { remaining } = operation === 'search.list' ? status.search : status;
  return remaining >= QUOTA_COSTS[operation];
}

export function assertQuota(operation: QuotaOperation): void {
  if (canAfford(operation)) return;
  const status = getQuotaStatus();
  const spent = operation === 'search.list'
    ? `${status.search.used}/${status.search.limit} search.list calls`
    : `${status.used}/${status.limit} units`;
  throw new Error(`YouTube API quota exceeded for today (${spent} used). Resets at midnight Pacific time.`);
}

// =============================================
// Статистика за період
// =============================================

export function getQuotaHistory(days = 7): Array<{
  date: string;
  total_used: number;     // спільні одиниці, без пошуку
  percent: number;
  searches: number;       // виклики search.list
}> {
  const rows = getDb().prepare(`
    SELECT date, ${SHARED} AS total_used, ${SEARCH} AS searches
    FROM quota_log
    WHERE date >= date('now', ?)
    GROUP BY date
    ORDER BY date DESC
  `).all(`-${days} days`) as Array<{ date: string; total_used: number; searches: number }>;

  return rows.map(r => ({
    date:       r.date,
    total_used: r.total_used,
    percent:    bucket(r.total_used, DAILY_QUOTA_LIMIT).percent,
    searches:   r.searches,
  }));
}

export function getQuotaBreakdown(date?: string): Array<{
  operation: string;
  calls: number;
  total_units: number;
}> {
  return getDb().prepare(`
    SELECT
      operation,
      COUNT(*)        AS calls,
      SUM(${UNITS})   AS total_units
    FROM quota_log
    WHERE date = ?
    GROUP BY operation
    ORDER BY total_units DESC, operation
  `).all(date || quotaDay()) as Array<{ operation: string; calls: number; total_units: number }>;
}

// =============================================
// Утиліти
// =============================================

/**
 * День квоти: YouTube скидає квоту опівночі за тихоокеанським часом (PT),
 * а не UTC — інакше лічильник «скидався» на 7–8 год не тоді.
 */
export function quotaDay(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);   // YYYY-MM-DD
}
