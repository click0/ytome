/**
 * Google Sheets: експорт підписок, watch later та статистики.
 */
import { getSheetsClient, getDriveClient } from './auth';
import { getDb } from '../db/init';
import { getChannels } from '../db/queries';
import { getWatchLater } from '../db/queries-v2';
import { getQuotaHistory, getQuotaBreakdown } from '../db/quota';
import { createLogger } from '../logger';

const log = createLogger('sheets');

export type SheetExportType = 'subscriptions' | 'watch_later' | 'stats';

interface SheetData {
  title: string;
  headers: string[];
  rows: (string | number | null)[][];
}

/**
 * spreadsheet_id з виклику інструмента — лише таблиця, яку ytome вже створював
 * (sheet_exports), або зі списку GOOGLE_SHEETS_ALLOWED_IDS. Інакше модель могла б
 * очистити чужу таблицю й вивантажити туди приватні підписки.
 */
function assertAllowedSpreadsheet(id?: string): void {
  if (!id) return;
  const allowed = (process.env.GOOGLE_SHEETS_ALLOWED_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  const known = getDb().prepare('SELECT 1 FROM sheet_exports WHERE spreadsheet_id = ?').get(id);
  if (!known && !allowed.includes(id)) {
    throw new Error(`Spreadsheet ${id} was not created by ytome. Add it to GOOGLE_SHEETS_ALLOWED_IDS in .env to export into it`);
  }
}

/**
 * Записати в таблицю, яку вказав користувач, інакше в ту, що була минулого разу.
 * Її могли видалити з Drive — тоді створюємо нову, а не падаємо щоразу з 404.
 */
async function exportSheet(type: SheetExportType, data: SheetData, requestedId?: string) {
  const previous = requestedId ? undefined : lastExportId(type);
  let result;
  try {
    result = await writeSheet(data, requestedId || previous);
  } catch (e: any) {
    const status = e?.response?.status ?? e?.status ?? Number(e?.code);
    if (!previous || status !== 404) throw e;
    log.warn({ type }, 'the previous spreadsheet no longer exists — creating a new one');
    getDb().prepare('DELETE FROM sheet_exports WHERE spreadsheet_id = ?').run(previous);
    result = await writeSheet(data);
  }
  trackExport(result.spreadsheetId, type, result.url, data.title);
  return result;
}

/** Створити або оновити spreadsheet і записати дані */
async function writeSheet(data: SheetData, spreadsheetId?: string): Promise<{
  spreadsheetId: string; url: string; rowCount: number;
}> {
  const sheets = getSheetsClient();

  let id = spreadsheetId;
  if (!id) {
    const created = await sheets.spreadsheets.create({
      requestBody: { properties: { title: data.title } },
      fields: 'spreadsheetId',
    });
    id = created.data.spreadsheetId!;

    const shareWith = process.env.GOOGLE_SHEETS_SHARE_WITH;
    if (shareWith) {
      await getDriveClient().permissions.create({
        fileId: id,
        requestBody: { type: 'user', role: 'writer', emailAddress: shareWith },
      });
    }
  }

  await sheets.spreadsheets.values.clear({ spreadsheetId: id, range: 'A:Z' });
  await sheets.spreadsheets.values.update({
    spreadsheetId: id,
    range: 'A1',
    valueInputOption: 'RAW',
    requestBody: { values: [data.headers, ...data.rows] },
  });

  const url = `https://docs.google.com/spreadsheets/d/${id}`;
  return { spreadsheetId: id, url, rowCount: data.rows.length };
}

/** Зберегти/оновити запис про експортовану таблицю */
function trackExport(spreadsheetId: string, type: SheetExportType, url: string, title: string): void {
  getDb().prepare(`
    INSERT INTO sheet_exports (spreadsheet_id, export_type, url, title)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(spreadsheet_id, export_type) DO UPDATE SET
      last_exported = CURRENT_TIMESTAMP
  `).run(spreadsheetId, type, url, title);
}

/** Останній spreadsheet цього типу (для повторного використання) */
function lastExportId(type: SheetExportType): string | undefined {
  const row = getDb().prepare(
    'SELECT spreadsheet_id FROM sheet_exports WHERE export_type = ? ORDER BY last_exported DESC LIMIT 1'
  ).get(type) as any;
  return row?.spreadsheet_id;
}

export async function exportSubscriptionsToSheet(opts: {
  visibility?: 'private' | 'public';
  spreadsheetId?: string;
} = {}) {
  assertAllowedSpreadsheet(opts.spreadsheetId);
  const channels = getChannels(opts.visibility);
  const data: SheetData = {
    title: 'ytome — Subscriptions',
    headers: ['Name', 'Handle', 'YouTube ID', 'Subscribers', 'Videos', 'Visibility', 'Notes', 'Last Checked', 'URL'],
    rows: channels.map((c: any) => [
      c.name, c.handle, c.youtube_id, c.subscriber_count, c.video_count,
      c.visibility, c.notes, c.last_checked_at,
      `https://youtube.com/channel/${c.youtube_id}`,
    ]),
  };
  const result = await exportSheet('subscriptions', data, opts.spreadsheetId);
  log.info({ rows: result.rowCount }, 'subscriptions exported to Sheets');
  return result;
}

export async function exportWatchLaterToSheet(opts: {
  status?: 'pending' | 'done' | 'skipped' | 'all';
  spreadsheetId?: string;
} = {}) {
  assertAllowedSpreadsheet(opts.spreadsheetId);
  const items = getWatchLater({ status: opts.status || 'all' });
  const data: SheetData = {
    title: 'ytome — Watch Later',
    headers: ['Title', 'Channel', 'Priority', 'Status', 'Duration (s)', 'Tags', 'Note', 'Added', 'URL'],
    rows: items.map(i => [
      i.title, i.channel_name, i.priority, i.status, i.duration_sec,
      i.tags?.join(', ') ?? null, i.note, i.added_at, i.url,
    ]),
  };
  const result = await exportSheet('watch_later', data, opts.spreadsheetId);
  log.info({ rows: result.rowCount }, 'watch later exported to Sheets');
  return result;
}

export async function exportStatsToSheet(opts: {
  days?: number;
  spreadsheetId?: string;
} = {}) {
  assertAllowedSpreadsheet(opts.spreadsheetId);
  const history = getQuotaHistory(opts.days || 30);
  const breakdown = getQuotaBreakdown();
  const data: SheetData = {
    title: 'ytome — API Usage Stats',
    headers: ['Date', 'Units Used', 'Percent of Limit', 'Searches', '', 'Operation (today)', 'Calls', 'Units'],
    // Дві таблиці поруч: рядків стільки, скільки в довшій
    rows: Array.from({ length: Math.max(history.length, breakdown.length) }, (_, i) => [
      history[i]?.date ?? '', history[i]?.total_used ?? '', history[i] ? `${history[i].percent}%` : '', history[i]?.searches ?? '', '',
      breakdown[i]?.operation ?? '', breakdown[i]?.calls ?? '', breakdown[i]?.total_units ?? '',
    ]),
  };
  const result = await exportSheet('stats', data, opts.spreadsheetId);
  log.info({ rows: result.rowCount }, 'stats exported to Sheets');
  return result;
}

export function listSheetExports() {
  return getDb().prepare(
    'SELECT * FROM sheet_exports ORDER BY last_exported DESC'
  ).all() as any[];
}
