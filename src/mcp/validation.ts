/**
 * Zod-схеми валідації вхідних даних для MCP-інструментів.
 *
 * Кожен інструмент має свою схему. handleTool() парсить args
 * через відповідну схему перед виконанням бізнес-логіки.
 */

import { z } from 'zod';
import { extractVideoId } from '../youtube/ids';
import { parseIsoDate, parseSince } from '../db/time';
import { UNSAFE_FOR_OS } from '../text';

// =============================================
// Helpers
// =============================================

const videoIdOrUrl = z.string().min(1, 'video_id is required').max(500)
  .refine(v => extractVideoId(v) !== null, 'video_id must be an 11-character YouTube video ID or a video URL');
/** ISO 639-1/2 з необов'язковим регіоном — потрапляє в імена файлів і в регулярні вирази yt-dlp */
const languageCode = z.string().regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/, 'language: ISO code like uk, en, pt-BR')
  .refine(v => v !== 'all', 'language: ISO code like uk, en, pt-BR ("all" would request every translated track)');
const channelIdOrHandle = z.string().trim().min(1, 'channel is required');
// Без default: інакше повторна підписка без visibility робила б публічний канал приватним
const visibility = z.enum(['private', 'public']);
const since = z.string().refine(v => !v.trim() || parseSince(v) !== null, 'since: ISO date (2026-12-31) or a period like 12h, 3d, 2w, 1m, 1y');
const filePath = z.string().max(4096).refine(v => !UNSAFE_FOR_OS.test(v), 'file path contains characters that are not allowed');
/** Група: назва або ID; моделі надсилають ID і числом, і рядком */
const groupRef = z.union([z.string(), z.number().int()]).transform(v => String(v).trim())
  .refine(v => v !== '', 'group: name or ID is required');
const groupFilter = z.union([z.string(), z.number().int()]).transform(v => String(v).trim() || undefined);
const visibilityFilter = z.enum(['all', 'private', 'public']).default('all');

// =============================================
// Підписки
// =============================================

export const subscribeSchema = z.object({
  channel:    channelIdOrHandle,
  visibility: visibility.optional(),
  notes:      z.string().optional(),
});

export const listSubscriptionsSchema = z.object({
  visibility: visibilityFilter.optional(),
  group:      groupFilter.optional(),
});

export const unsubscribeSchema = z.object({
  channel: channelIdOrHandle,
});

// =============================================
// Фід
// =============================================

export const getFeedSchema = z.object({
  since:       since.optional(),
  type:        z.enum(['all', 'video', 'short']).default('all').optional(),
  visibility:  visibilityFilter.optional(),
  group:       groupFilter.optional(),
  unseen_only: z.boolean().default(false).optional(),
});

export const markSeenSchema = z.object({
  video_id: videoIdOrUrl,
});

// =============================================
// Транскрипції
// =============================================

export const getTranscriptSchema = z.object({
  video_id:      videoIdOrUrl,
  language:      languageCode.optional(),
  force_refresh: z.boolean().default(false).optional(),
});

export const exportTranscriptSchema = z.object({
  video_id:      videoIdOrUrl,
  language:      languageCode.optional(),
  timestamps:    z.boolean().optional(),
  force_refresh: z.boolean().optional(),
});

export const analyzeTranscriptSchema = z.object({
  video_id: videoIdOrUrl,
  task:     z.enum(['summary', 'key_points', 'quotes', 'full']).default('summary').optional(),
});

// =============================================
// Watch Later
// =============================================

export const watchLaterAddSchema = z.object({
  video_id:  videoIdOrUrl,
  priority:  z.enum(['high', 'medium', 'low']).optional(),
  remind_at: z.string().refine(v => !v.trim() || parseIsoDate(v) !== null, 'remind_at: ISO date or date-time, e.g. 2026-12-31 or 2026-12-31T18:00:00+02:00').optional(),
  note:      z.string().optional(),
  tags:      z.array(z.string()).optional(),
});

export const watchLaterListSchema = z.object({
  status:   z.enum(['pending', 'done', 'skipped', 'all']).optional(),
  priority: z.enum(['high', 'medium', 'low']).optional(),
  tag:      z.string().optional(),
  overdue:  z.boolean().optional(),
});

export const watchLaterUpdateSchema = z.object({
  id:       z.number().int().positive('id must be a positive integer'),
  status:   z.enum(['done', 'skipped', 'pending']).optional(),
  priority: z.enum(['high', 'medium', 'low']).optional(),
  note:     z.string().optional(),
});

export const watchLaterStatsSchema = z.object({});

// =============================================
// Коментарі
// =============================================

export const getCommentsSchema = z.object({
  video_id:      videoIdOrUrl,
  limit:         z.number().int().min(1).max(100).optional(),
  owner_only:    z.boolean().optional(),
  with_replies:  z.boolean().optional(),
  force_refresh: z.boolean().optional(),
});

// =============================================
// Синхронізація
// =============================================

export const syncSchema = z.object({
  channel: z.string().optional(),
});

// =============================================
// Групи
// =============================================

export const createGroupSchema = z.object({
  name:       z.string().trim().min(1, 'name is required'),
  visibility: visibility.optional(),
});

export const listGroupsSchema = z.object({});

const groupMembersSchema = z.object({
  group:    groupRef,
  channels: z.array(channelIdOrHandle).min(1, 'channels: at least one channel').max(200),
});
export const addToGroupSchema = groupMembersSchema;
export const removeFromGroupSchema = groupMembersSchema;
export const deleteGroupSchema = z.object({ group: groupRef });

// =============================================
// Експорт / Імпорт
// =============================================

export const exportOpmlSchema = z.object({
  visibility:     z.enum(['public', 'private', 'all']).default('public').optional(),
  include_groups: z.boolean().default(true).optional(),
});

export const exportJsonSchema = z.object({
  visibility: z.enum(['public', 'private', 'all']).default('all').optional(),
});

export const importOpmlSchema = z.object({
  file_path:          filePath.min(1, 'file_path is required'),
  default_visibility: z.enum(['private', 'public']).default('private').optional(),
  include_groups:     z.boolean().default(true).optional(),
});

// =============================================
// Кеш
// =============================================

export const cacheStatusSchema = z.object({
  video_id:  videoIdOrUrl.optional(),
  video_ids: z.array(videoIdOrUrl).max(200, 'at most 200 video_ids').optional(),
});

// =============================================
// AI
// =============================================

export const aiUsageSchema = z.object({
  days: z.number().int().min(1).max(365).default(7).optional(),
});

export const aiSetModeSchema = z.object({
  mode: z.enum(['priority', 'cost', 'roundrobin']),
});

export const aiStatusSchema = z.object({
  check_health: z.boolean().optional(),
});

// =============================================
// Оцінка
// =============================================

export const evaluateVideoSchema = z.object({
  video_id: videoIdOrUrl,
});

export const evaluateBatchSchema = z.object({
  video_ids: z.array(videoIdOrUrl).min(1, 'video_ids must contain at least 1 ID').max(50, 'at most 50 video_ids per batch'),
});

// =============================================
// Завантаження
// =============================================

export const downloadSchema = z.object({
  video_id:  videoIdOrUrl,
  format:    z.enum(['audio', 'video', 'video_hd']).optional().default('audio'),
  subtitles: z.boolean().optional().default(false),
  lang:      languageCode.optional().default('en'),
});

// =============================================
// Проксі
// =============================================

export const proxyAddSchema = z.object({
  // yt-dlp отримує цю адресу через змінну середовища
  url:     z.string().url('Invalid proxy URL').refine(v => !UNSAFE_FOR_OS.test(v), 'Invalid proxy URL'),
  label:   z.string().optional(),
  enabled: z.boolean().default(true).optional(),
});

export const proxyListSchema = z.object({});
export const proxyRemoveSchema = z.object({
  id: z.number().int().positive('id must be a positive integer'),
});
export const proxyTestSchema = z.object({});

export const proxySetModeSchema = z.object({
  mode: z.enum(['disabled', 'single', 'rotation', 'fallback']),
});

// =============================================
// Фільтри
// =============================================

export const filterAddSchema = z.object({
  type:           z.enum(['whitelist', 'blacklist']),
  scope:          z.enum(['channel', 'description']),
  value:          z.string().trim().min(1, 'value is required'),   // пробіл збігався б з кожним описом
  case_sensitive: z.boolean().default(false).optional(),
  note:           z.string().optional(),
});

export const filterListSchema = z.object({
  type:  z.enum(['whitelist', 'blacklist']).optional(),
  scope: z.enum(['channel', 'description']).optional(),
});

export const filterRemoveSchema = z.object({
  id: z.number().int().positive('id must be a positive integer'),
});

export const filterClearSchema = z.object({
  type: z.enum(['whitelist', 'blacklist']).optional(),
});

// =============================================
// Квота
// =============================================

export const quotaStatusSchema = z.object({
  history_days: z.number().int().min(1).max(365).optional(),
  breakdown:    z.boolean().optional(),
});

// =============================================
// Профілі
// =============================================

export const profileAddSchema = z.object({
  name:            z.string().min(1, 'name is required'),
  youtube_api_key: z.string().optional(),
  cookie_path:     filePath.optional(),
  notes:           z.string().optional(),
});

export const profileListSchema = z.object({});

export const profileRemoveSchema = z.object({
  id: z.number().int().positive('id must be a positive integer'),
});

export const profileSetDefaultSchema = z.object({
  id: z.number().int().positive('id must be a positive integer'),
});

export const profileAssignChannelSchema = z.object({
  channel:    z.string().min(1, 'channel is required'),
  profile_id: z.number().int().positive().nullable(),
});

// =============================================
// Google Drive
// =============================================

export const driveBackupSchema = z.object({
  folder_id: z.string().optional(),
});

export const driveExportTranscriptSchema = z.object({
  video_id:  videoIdOrUrl,
  folder_id: z.string().optional(),
});

export const driveListSchema = z.object({
  folder_id: z.string().optional(),
});

// =============================================
// Google Sheets
// =============================================

export const sheetsExportSubscriptionsSchema = z.object({
  visibility:     z.enum(['all', 'private', 'public']).optional(),
  spreadsheet_id: z.string().optional(),
});

export const sheetsExportWatchLaterSchema = z.object({
  status:         z.enum(['pending', 'done', 'skipped', 'all']).optional(),
  spreadsheet_id: z.string().optional(),
});

export const sheetsExportStatsSchema = z.object({
  days:           z.number().int().min(1).max(365).optional(),
  spreadsheet_id: z.string().optional(),
});

export const sheetsListSchema = z.object({});

// =============================================
// YouTube Music
// =============================================

export const musicPlaylistAddSchema = z.object({
  playlist:   z.string().min(1, 'playlist URL or ID is required'),
  visibility: z.enum(['private', 'public']).optional(),
});

export const musicPlaylistListSchema = z.object({
  visibility: z.enum(['all', 'private', 'public']).optional(),
});

export const musicPlaylistTracksSchema = z.object({
  playlist:            z.string().min(1, 'playlist URL or ID is required'),
  artist:              z.string().optional(),
  include_unavailable: z.boolean().optional(),
});

export const musicPlaylistSyncSchema = z.object({
  playlist: z.string().min(1, 'playlist URL or ID is required'),
});

export const musicPlaylistRemoveSchema = z.object({
  playlist: z.string().min(1, 'playlist URL or ID is required'),
});

// =============================================
// Медіабібліотека (Jellyfin / Emby / Plex)
// =============================================

export const libraryExportSchema = z.object({
  channel:       z.string().optional(),
  include_audio: z.boolean().optional(),
});

export const libraryRebuildSchema = z.object({
  channel:       z.string().optional(),
  include_audio: z.boolean().optional(),
  confirm:       z.literal(true, { message: 'set confirm: true — rebuild deletes the library folder first' }),
});

// =============================================
// Маппінг: tool name → schema
// =============================================

// =============================================
// AI-підсумки транскриптів
// =============================================


export const summarizeVideoSchema = z.object({
  video_id: videoIdOrUrl,
  language: languageCode.optional(),
  force:    z.boolean().optional(),
});

export const summaryAutoSchema = z.object({
  channel: channelIdOrHandle,
  enabled: z.boolean(),
});

export const summaryRunSchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
});

export const digestSchema = z.object({
  since:   since.optional(),
  channel: z.string().optional(),
  group:   groupFilter.optional(),
});

export const transcribeAudioSchema = z.object({
  video_id: videoIdOrUrl,
  language: languageCode.optional(),
  provider: z.enum(['groq', 'openai']).optional(),
});

export const searchVideosSchema = z.object({
  query: z.string().trim().min(1, 'query is required').max(200),
  limit: z.number().int().min(1).max(50).optional(),
});

export const doctorSchema = z.object({
  network: z.boolean().optional(),
});

export const SCHEMAS: Record<string, z.ZodType> = {
  subscribe:          subscribeSchema,
  list_subscriptions: listSubscriptionsSchema,
  unsubscribe:        unsubscribeSchema,
  get_feed:           getFeedSchema,
  mark_seen:          markSeenSchema,
  get_transcript:     getTranscriptSchema,
  analyze_transcript: analyzeTranscriptSchema,
  export_transcript:  exportTranscriptSchema,
  watch_later_add:    watchLaterAddSchema,
  watch_later_list:   watchLaterListSchema,
  watch_later_update: watchLaterUpdateSchema,
  watch_later_stats:  watchLaterStatsSchema,
  get_comments:       getCommentsSchema,
  sync:               syncSchema,
  create_group:       createGroupSchema,
  list_groups:        listGroupsSchema,
  add_to_group:       addToGroupSchema,
  remove_from_group:  removeFromGroupSchema,
  delete_group:       deleteGroupSchema,
  export_opml:        exportOpmlSchema,
  export_json:        exportJsonSchema,
  import_opml:        importOpmlSchema,
  cache_status:       cacheStatusSchema,
  ai_usage:           aiUsageSchema,
  ai_set_mode:        aiSetModeSchema,
  ai_status:          aiStatusSchema,
  evaluate_video:     evaluateVideoSchema,
  evaluate_batch:     evaluateBatchSchema,
  download:           downloadSchema,
  proxy_add:          proxyAddSchema,
  proxy_list:         proxyListSchema,
  proxy_remove:       proxyRemoveSchema,
  proxy_test:         proxyTestSchema,
  proxy_set_mode:     proxySetModeSchema,
  filter_add:         filterAddSchema,
  filter_list:        filterListSchema,
  filter_remove:      filterRemoveSchema,
  filter_clear:       filterClearSchema,
  quota_status:       quotaStatusSchema,

  profile_add:            profileAddSchema,
  profile_list:           profileListSchema,
  profile_remove:         profileRemoveSchema,
  profile_set_default:    profileSetDefaultSchema,
  profile_assign_channel: profileAssignChannelSchema,

  drive_backup:            driveBackupSchema,
  drive_export_transcript: driveExportTranscriptSchema,
  drive_list:              driveListSchema,

  export_subscriptions_sheets: sheetsExportSubscriptionsSchema,
  export_watch_later_sheets:   sheetsExportWatchLaterSchema,
  export_stats_sheets:         sheetsExportStatsSchema,
  sheets_list:                 sheetsListSchema,

  music_playlist_add:    musicPlaylistAddSchema,
  music_playlist_list:   musicPlaylistListSchema,
  music_playlist_tracks: musicPlaylistTracksSchema,
  music_playlist_sync:   musicPlaylistSyncSchema,
  music_playlist_remove: musicPlaylistRemoveSchema,

  library_export:  libraryExportSchema,
  library_rebuild: libraryRebuildSchema,

  summarize_video: summarizeVideoSchema,
  summary_auto:    summaryAutoSchema,
  summary_run:     summaryRunSchema,
  digest:          digestSchema,

  transcribe_audio: transcribeAudioSchema,
  search_videos:    searchVideosSchema,
  doctor:           doctorSchema,
};

/**
 * Валідувати аргументи інструменту.
 * Повертає розпарсені дані або кидає помилку.
 */
export function validateArgs(toolName: string, args: unknown): any {
  const schema = SCHEMAS[toolName];
  if (!schema) return args; // невідомий інструмент — пропускаємо

  const result = schema.safeParse(args);
  if (!result.success) {
    const issues = result.error.issues
      .map(i => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Validation error: ${issues}`);
  }
  return result.data;
}
