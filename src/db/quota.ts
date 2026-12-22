import { getDb } from './init';

// =============================================
// Вартість операцій YouTube Data API v3
// https://developers.google.com/youtube/v3/determine_quota_cost
//
// search.list тут немає навмисно: з 1 червня 2026 у нього власний ліміт, 100
// викликів на день, і ytome його не викликає.
// =============================================

export const QUOTA_COSTS = {
  // videos.list — дешева, batch до 50 відео за раз
  'videos.list':            1,

  // channels.list
  'channels.list':          1,

  // playlists.list, playlistItems.list — сторінка до 50 елементів
  'playlists.list':         1,
  'playlistItems.list':     1,

  // commentThreads.list
  'commentThreads.list':    1,

  // comments.list (replies)
  'comments.list':          1,

  // captions.list
  'captions.list':          50,
} as const;

export type QuotaOperation = keyof typeof QUOTA_COSTS;

export const DAILY_QUOTA_LIMIT = 10_000;

// Старі версії записували search.list, та ще й по 100 одиниць, а спільного ліміту він не витрачає
const COUNTED = "operation <> 'search.list'";

// =============================================
// Схема таблиці (додається в migrate-003)
// =============================================

export function createQuotaTable(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS quota_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      date        TEXT    NOT NULL,              -- YYYY-MM-DD (PT, див. quotaDay)
      operation   TEXT    NOT NULL,              -- videos.list, channels.list, ...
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

export function getQuotaStatus(): {
  date: string;
  used: number;
  remaining: number;
  limit: number;
  percent: number;
  warning: boolean;       // >= 80%
  critical: boolean;      // >= 95%
} {
  const date = quotaDay();
  const { used } = getDb().prepare(
    `SELECT COALESCE(SUM(units), 0) AS used FROM quota_log WHERE date = ? AND ${COUNTED}`
  ).get(date) as { used: number };
  const percent = Math.round((used / DAILY_QUOTA_LIMIT) * 100);

  return {
    date,
    used,
    remaining: Math.max(0, DAILY_QUOTA_LIMIT - used),
    limit:     DAILY_QUOTA_LIMIT,
    percent,
    warning:   percent >= 80,
    critical:  percent >= 95,
  };
}

// =============================================
// Перевірка перед операцією
// =============================================

export function canAfford(operation: QuotaOperation): boolean {
  return getQuotaStatus().remaining >= QUOTA_COSTS[operation];
}

export function assertQuota(operation: QuotaOperation): void {
  if (canAfford(operation)) return;
  const { used, limit } = getQuotaStatus();
  throw new Error(`YouTube API quota exceeded for today (${used}/${limit} units used). Resets at midnight Pacific time.`);
}

// =============================================
// Статистика за період
// =============================================

export function getQuotaHistory(days = 7): Array<{
  date: string;
  total_used: number;
  percent: number;
}> {
  const rows = getDb().prepare(`
    SELECT date, SUM(units) AS total_used
    FROM quota_log
    WHERE date >= date('now', ?) AND ${COUNTED}
    GROUP BY date
    ORDER BY date DESC
  `).all(`-${days} days`) as Array<{ date: string; total_used: number }>;

  return rows.map(r => ({ ...r, percent: Math.round((r.total_used / DAILY_QUOTA_LIMIT) * 100) }));
}

export function getQuotaBreakdown(date?: string): Array<{
  operation: string;
  calls: number;
  total_units: number;
}> {
  return getDb().prepare(`
    SELECT
      operation,
      COUNT(*)    AS calls,
      SUM(units)  AS total_units
    FROM quota_log
    WHERE date = ? AND ${COUNTED}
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
