import { getDb } from './init';
import type { ChannelInfo, VideoInfo } from '../youtube/api';
import { parseChannelRef } from '../youtube/ids';

// =============================================
// КАНАЛЫ
// =============================================

/**
 * Підписатись на канал. Для вже відомого — оновити дані й підписати знову;
 * видимість і нотатки змінюються, лише якщо їх передали.
 */
export function addChannel(
  info: ChannelInfo,
  visibility?: 'private' | 'public',
  notes?: string
): number {
  const db = getDb();
  const row = db.prepare(`
    INSERT INTO channels (youtube_id, handle, name, description, thumbnail_url,
                          subscriber_count, video_count, visibility, notes)
    VALUES (@youtube_id, @handle, @name, @description, @thumbnail_url,
            @subscriber_count, @video_count, COALESCE(@visibility, 'private'), @notes)
    ON CONFLICT(youtube_id) DO UPDATE SET
      name             = excluded.name,
      handle           = excluded.handle,
      description      = excluded.description,
      thumbnail_url    = excluded.thumbnail_url,
      subscriber_count = excluded.subscriber_count,
      video_count      = excluded.video_count,
      visibility       = COALESCE(@visibility, visibility),
      notes            = COALESCE(@notes, notes),
      -- RSS віддає лише 15 останніх відео: після перерви в підписці синхронізуємо як новий канал
      last_checked_at  = CASE WHEN is_subscribed = 0 THEN NULL ELSE last_checked_at END,
      is_subscribed    = 1
    RETURNING id
  `).get({
    // Необов'язкові поля ChannelInfo можуть бути відсутні — better-sqlite3 вимагає всі ключі
    handle: null, description: null, thumbnail_url: null, subscriber_count: null, video_count: null,
    ...info, visibility: visibility ?? null, notes: notes ?? null,
  }) as { id: number };
  return row.id;
}

/** Канали, на які є підписка */
export function getChannels(visibility?: 'private' | 'public') {
  const db = getDb();
  return visibility
    ? db.prepare('SELECT * FROM channels WHERE is_subscribed = 1 AND visibility = ? ORDER BY name').all(visibility) as any[]
    : db.prepare('SELECT * FROM channels WHERE is_subscribed = 1 ORDER BY visibility, name').all() as any[];
}

export function getChannel(youtubeId: string) {
  return getDb().prepare('SELECT * FROM channels WHERE youtube_id = ?').get(youtubeId) as any;
}

/**
 * Канал з архіву (зокрема відписаний) за ID, @handle чи посиланням. Handle — без
 * урахування регістру: YouTube віддає @mrbeast, а користувач пише @MrBeast.
 */
export function findChannel(input: string): any {
  const ref = parseChannelRef(input);
  if ('id' in ref) return getChannel(ref.id);
  const exact = getChannel(input);
  if (exact || !('handle' in ref)) return exact;
  // lower() у SQLite знає лише ASCII, а handle бувають і кирилицею
  const wanted = ref.handle.toLowerCase();
  const rows = getDb().prepare('SELECT * FROM channels WHERE handle IS NOT NULL').all() as any[];
  return rows.find(c => c.handle.replace(/^@/, '').toLowerCase() === wanted);
}

/** Відписатись; архів каналу (відео, транскрипти, файли) лишається */
export function unsubscribeChannel(channelDbId: number): { was_subscribed: boolean; videos_kept: number } {
  const db = getDb();
  const changed = db.prepare('UPDATE channels SET is_subscribed = 0 WHERE id = ? AND is_subscribed = 1').run(channelDbId).changes;
  const videos = db.prepare('SELECT COUNT(*) AS n FROM videos WHERE channel_id = ?').get(channelDbId) as { n: number };
  return { was_subscribed: changed > 0, videos_kept: videos.n };
}

export function updateChannelChecked(channelId: number) {
  getDb().prepare('UPDATE channels SET last_checked_at = CURRENT_TIMESTAMP WHERE id = ?').run(channelId);
}

// =============================================
// ВИДЕО
// =============================================

export function upsertVideo(video: VideoInfo, channelDbId: number): number {
  const row = getDb().prepare(`
    INSERT INTO videos (youtube_id, channel_id, title, description, published_at,
                        duration_sec, type, view_count, like_count, thumbnail_url,
                        tags, language)
    VALUES (@youtube_id, @channel_id, @title, @description, @published_at,
            @duration_sec, @type, @view_count, @like_count, @thumbnail_url,
            @tags, @language)
    ON CONFLICT(youtube_id) DO UPDATE SET
      title       = excluded.title,
      type        = excluded.type,
      view_count  = excluded.view_count,
      like_count  = excluded.like_count,
      updated_at  = CURRENT_TIMESTAMP
    RETURNING id
  `).get({
    description: null, duration_sec: null, view_count: null, like_count: null,
    thumbnail_url: null, language: null,
    ...video,
    channel_id: channelDbId,
    tags: video.tags ? JSON.stringify(video.tags) : null,
  }) as { id: number };
  return row.id;
}

export function getNewVideos(since: string, type?: 'video' | 'short') {
  const db = getDb();
  if (type) {
    return db.prepare(`
      SELECT v.*, c.name as channel_name, c.visibility as channel_visibility
      FROM videos v JOIN channels c ON c.id = v.channel_id
      WHERE c.is_subscribed = 1 AND v.published_at > ? AND v.type = ?
      ORDER BY v.published_at DESC
    `).all(since, type) as any[];
  }
  return db.prepare(`
    SELECT v.*, c.name as channel_name, c.visibility as channel_visibility
    FROM videos v JOIN channels c ON c.id = v.channel_id
    WHERE c.is_subscribed = 1 AND v.published_at > ?
    ORDER BY v.published_at DESC
  `).all(since) as any[];
}

export function getUnseenVideos(channelId?: number) {
  const db = getDb();
  if (channelId) {
    return db.prepare(`
      SELECT v.*, c.name as channel_name
      FROM videos v JOIN channels c ON c.id = v.channel_id
      WHERE v.is_seen = 0 AND v.channel_id = ?
      ORDER BY v.published_at DESC LIMIT 100
    `).all(channelId) as any[];
  }
  return db.prepare(`
    SELECT v.*, c.name as channel_name
    FROM videos v JOIN channels c ON c.id = v.channel_id
    WHERE v.is_seen = 0
    ORDER BY v.published_at DESC LIMIT 100
  `).all() as any[];
}

/** Які з переданих video ID вже є в архіві */
export function getKnownVideoIds(youtubeIds: string[]): Set<string> {
  if (youtubeIds.length === 0) return new Set();
  const placeholders = youtubeIds.map(() => '?').join(',');
  const rows = getDb().prepare(
    `SELECT youtube_id FROM videos WHERE youtube_id IN (${placeholders})`
  ).all(...youtubeIds) as { youtube_id: string }[];
  return new Set(rows.map(r => r.youtube_id));
}

/** false — такого відео в архіві немає */
export function markAsSeen(videoYoutubeId: string): boolean {
  return getDb().prepare('UPDATE videos SET is_seen = 1 WHERE youtube_id = ?').run(videoYoutubeId).changes > 0;
}

export function updateThumbnailPath(videoId: number, filePath: string) {
  getDb().prepare('UPDATE videos SET thumbnail_path = ? WHERE id = ?').run(filePath, videoId);
}

// =============================================
// ТРАНСКРИПЦИИ
// =============================================

export function saveTranscript(
  videoDbId: number,
  text: string,
  segments: any[],
  language = 'auto',
  source: 'youtube' | 'whisper' | 'manual' = 'youtube'
) {
  getDb().prepare(`
    INSERT INTO transcripts (video_id, language, text, segments, source)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET
      text      = excluded.text,
      segments  = excluded.segments,
      language  = excluded.language,
      source    = excluded.source,
      fetched_at = CURRENT_TIMESTAMP
  `).run(videoDbId, language, text, JSON.stringify(segments), source);
}

/** Закешувати транскрипт, якщо відео є в архіві; true — збережено */
export function saveTranscriptForVideo(
  videoYoutubeId: string,
  t: { text: string; segments: any[]; language: string; source?: string },
): boolean {
  const video = getDb().prepare('SELECT id FROM videos WHERE youtube_id = ?').get(videoYoutubeId) as
    { id: number } | undefined;
  if (!video) return false;
  saveTranscript(video.id, t.text, t.segments, t.language, t.source?.startsWith('whisper') ? 'whisper' : 'youtube');
  return true;
}

export function getTranscript(videoYoutubeId: string) {
  return getDb().prepare(`
    SELECT t.* FROM transcripts t
    JOIN videos v ON v.id = t.video_id
    WHERE v.youtube_id = ?
  `).get(videoYoutubeId) as any;
}

export function hasTranscript(videoYoutubeId: string): boolean {
  return !!getDb().prepare(`
    SELECT 1 FROM transcripts t
    JOIN videos v ON v.id = t.video_id
    WHERE v.youtube_id = ?
  `).get(videoYoutubeId);
}

// =============================================
// ГРУППЫ КАНАЛОВ
// =============================================

export function createGroup(name: string, visibility: 'private' | 'public' = 'private') {
  const row = getDb().prepare(
    'INSERT INTO channel_groups (name, visibility) VALUES (?, ?) RETURNING id'
  ).get(name, visibility) as { id: number };
  return row.id;
}

/** Група за назвою, без урахування регістру (lower() у SQLite не знає кирилиці) */
export function findGroupByName(name: string): any {
  const wanted = name.trim().toLowerCase();
  return getGroups().find(g => g.name.trim().toLowerCase() === wanted);
}

/** Група за назвою або ID; назва важливіша: група може називатись "2024" */
export function findGroup(ref: string): any {
  return findGroupByName(ref) ?? getGroups().find(g => String(g.id) === ref.trim());
}

/** false — канал уже в групі */
export function addChannelToGroup(groupId: number, channelId: number): boolean {
  return getDb().prepare('INSERT OR IGNORE INTO channel_group_members (group_id, channel_id) VALUES (?, ?)')
    .run(groupId, channelId).changes > 0;
}

/** false — каналу в групі не було */
export function removeChannelFromGroup(groupId: number, channelId: number): boolean {
  return getDb().prepare('DELETE FROM channel_group_members WHERE group_id = ? AND channel_id = ?')
    .run(groupId, channelId).changes > 0;
}

/** Видалити групу; канали лишаються в підписках */
export function deleteGroup(groupId: number): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM channel_group_members WHERE group_id = ?').run(groupId);
    db.prepare('DELETE FROM channel_groups WHERE id = ?').run(groupId);
  })();
}

/** Канали групи, на які є підписка (членство відписаного лишається — на випадок повернення) */
export function getGroupChannels(groupId: number): any[] {
  return getDb().prepare(`
    SELECT c.* FROM channel_group_members m JOIN channels c ON c.id = m.channel_id
    WHERE m.group_id = ? AND c.is_subscribed = 1 ORDER BY c.name
  `).all(groupId) as any[];
}

export function getGroups() {
  return getDb().prepare('SELECT * FROM channel_groups ORDER BY name').all() as any[];
}


// =============================================
// ЛОГИРОВАНИЕ ПРОВЕРОК
// =============================================

export function logCheck(
  channelId: number | null,
  newVideos: number,
  status: 'ok' | 'error' | 'quota_exceeded',
  errorMessage?: string
) {
  getDb().prepare(`
    INSERT INTO check_log (channel_id, new_videos, status, error_message)
    VALUES (?, ?, ?, ?)
  `).run(channelId, newVideos, status, errorMessage || null);
}
