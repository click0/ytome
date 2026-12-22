/**
 * Одноразова перевірка вже збережених відео. До 1.1 Shorts визначались лише за
 * тривалістю (до 60 с): вертикальні відео на 1–3 хвилини лежать як звичайні, а
 * горизонтальні ролики до хвилини — як Shorts.
 *
 * Пропорцій у базі немає, тож питаємо API: 1 одиниця квоти на 50 відео, від нових до
 * старих, не більше BATCHES порцій за раз. Прогрес — у settings, тож збій чи
 * вичерпана квота лише відкладають решту до наступної перевірки каналів.
 */
import { getDb } from '../db/init';
import { canAfford } from '../db/quota';
import { getVideosByIds } from '../youtube/api';
import { createLogger } from '../logger';
import { safeErrorMessage } from '../redact';

const log = createLogger('scheduler');

const KEY = 'shorts_recheck_below';   // перевірено все з videos.id від цього й вище; 0 — готово
const BATCHES = 10;

export async function recheckShorts(): Promise<number> {
  const db = getDb();
  const saved = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY) as { value: string } | undefined;
  let below = saved ? Number(saved.value) || 0
    : ((db.prepare('SELECT MAX(id) AS id FROM videos').get() as { id: number | null }).id ?? 0) + 1;

  let changed = 0;
  try {
    for (let i = 0; below > 0 && i < BATCHES && canAfford('videos.list'); i++) {
      const rows = db.prepare(`
        SELECT id, youtube_id FROM videos
        WHERE id < ? AND duration_sec BETWEEN 1 AND 180 ORDER BY id DESC LIMIT 50
      `).all(below) as Array<{ id: number; youtube_id: string }>;

      const found = rows.length ? await getVideosByIds(rows.map(r => r.youtube_id), 'shorts-recheck') : [];
      const set = db.prepare('UPDATE videos SET type = @type WHERE youtube_id = @youtube_id AND type <> @type');
      for (const v of found) changed += set.run({ type: v.type, youtube_id: v.youtube_id }).changes;

      below = rows.length === 50 ? rows[rows.length - 1].id : 0;
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(KEY, String(below));
    }
  } catch (e) {
    log.warn({ error: safeErrorMessage(e) }, 'Shorts recheck stopped — will continue on the next run');
  }
  if (changed) log.info({ changed }, 'archived videos reclassified between Shorts and regular videos');
  return changed;
}
