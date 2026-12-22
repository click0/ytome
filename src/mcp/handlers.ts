import fs from 'fs';
import path from 'path';
import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { createLogger } from '../logger';
import { validateArgs } from './validation';
import { getDb } from '../db/init';
import { redactCredentials, safeErrorMessage } from '../redact';
import { extractVideoId as parseVideoId } from '../youtube/ids';

const log = createLogger('mcp');

/** Експорт на тисячі каналів важить сотні кілобайт */
const MAX_OPML_BYTES = 10 * 1024 * 1024;

import {
  getChannels, addChannel, getChannel, findChannel, unsubscribeChannel, getNewVideos,
  markAsSeen, getTranscript, saveTranscriptForVideo,
  hasTranscript, createGroup, findGroup, findGroupByName, addChannelToGroup, removeChannelFromGroup, deleteGroup,
  getGroups, getGroupChannels, getKnownVideoIds,
} from '../db/queries';
import { parseIsoDate, parseSince } from '../db/time';
import {
  addToWatchLater, getWatchLater, updateWatchLaterStatus,
  updateWatchLaterPriority, updateWatchLaterNote, getWatchLaterStats,
  saveComments, getCachedComments, hasComments, watchLaterExists,
} from '../db/queries-v2';
import { getChannelInfo, fetchTranscript, getChannelVideos } from '../youtube/api';
import { fetchTopComments } from '../youtube/comments';
import { checkChannel, checkAllChannels } from '../scheduler/index';
import { exportOPML, exportJSON, parseOPML } from '../youtube/export';
import { addProxy, removeProxy, setProxyEnabled, listProxies, getProxyMode, setProxyMode, checkAllProxies, checkProxyHealth } from '../proxy/manager';
import { evaluateVideo, evaluateBatch, type VideoEvalInput } from '../evaluation/index';
import { getVideoCacheStatus, getBatchCacheStatus, getTranscriptCached, transcriptMatchesLanguage, getCommentsCached, getThumbnailCached, getMediaCached, getVideoMeta } from '../cache/resolver';
import { getRoutingInfo, getAIUsageStats, getMode } from '../ai/balancer';
import { checkAllProviders } from '../ai/providers';
import { checkClaudeModels } from '../ai/claude';
import { downloadVideo, downloadSubtitles, srtToText, checkYtDlp, searchVideos } from '../youtube/ytdlp';
import { addFilterRule, removeFilterRule, setFilterEnabled, listFilterRules, clearFilterRules } from '../filters/index';
import { getQuotaStatus, getQuotaHistory, getQuotaBreakdown, QUOTA_COSTS, type QuotaBucket } from '../db/quota';
import { addProfile, getProfile, removeProfile, listProfiles, setDefaultProfile, assignChannelProfile, profileOptsForVideo } from '../profiles/manager';
import { googleAuthAvailable } from '../google/auth';
import { backupDatabase, exportTranscriptToDrive, listDriveFiles } from '../google/drive';
import { exportSubscriptionsToSheet, exportWatchLaterToSheet, exportStatsToSheet, listSheetExports } from '../google/sheets';
import { extractPlaylistId, fetchPlaylistInfo, fetchPlaylistTracks } from '../youtube/music';
import { addMusicPlaylist, getMusicPlaylists, getMusicPlaylist, removeMusicPlaylist, saveMusicTracks, getMusicTracks } from '../db/queries-music';
import { exportLibrary } from '../export/library';
import { exportTranscriptToFile, formatTimestamp } from '../export/transcript';
import { TranscriptUnavailableError } from '../youtube/transcript-errors';
import { whisperProvider, transcribeWithWhisper } from '../youtube/whisper';
import { runDoctor } from '../doctor/index';
import {
  summarizeVideo, setChannelAutoSummary, pendingSummaries, processSummaryQueue, buildDigest,
  getTldrs, summaryAsText, chapterLink,
} from '../summary/index';


// =============================================
// Определение инструментов (Tools)
// =============================================

export const TOOLS: Tool[] = [
  // ----------- Подписки -----------
  {
    name: 'subscribe',
    description: 'Добавить канал YouTube в архив (подписаться)',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: '@handle, channel ID (UCxxx) или ссылка на канал' },
        visibility: { type: 'string', enum: ['private', 'public'], description: 'Новый канал без этого параметра — private; у существующего видимость не меняется' },
        notes: { type: 'string', description: 'Личные заметки о канале' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'list_subscriptions',
    description: 'Показать список подписок (все, приватные или публичные)',
    inputSchema: {
      type: 'object',
      properties: {
        visibility: { type: 'string', enum: ['all', 'private', 'public'], default: 'all' },
        group: { type: 'string', description: 'Только каналы этой группы (название или ID)' },
      },
    },
  },
  {
    name: 'unsubscribe',
    description: 'Удалить канал из подписок: он больше не проверяется. Архив (видео, транскрипты, файлы) остаётся; ' +
      'subscribe возвращает подписку',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: '@handle или channel ID' },
      },
      required: ['channel'],
    },
  },

  // ----------- Видео и фид -----------
  {
    name: 'get_feed',
    description: 'Показать новые видео и Shorts из подписок за период',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'ISO дата или период: "12h", "3d", "1w", "1m", "1y"' },
        type: { type: 'string', enum: ['all', 'video', 'short'], default: 'all' },
        visibility: { type: 'string', enum: ['all', 'private', 'public'], default: 'all' },
        group: { type: 'string', description: 'Только каналы этой группы (название или ID)' },
        unseen_only: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'mark_seen',
    description: 'Отметить видео как просмотренное',
    inputSchema: {
      type: 'object',
      properties: {
        video_id: { type: 'string', description: 'YouTube video ID (dQw4w9WgXcQ)' },
      },
      required: ['video_id'],
    },
  },

  // ----------- Транскрипции -----------
  {
    name: 'get_transcript',
    description: 'Получить транскрипцию видео (из кеша или загрузить)',
    inputSchema: {
      type: 'object',
      properties: {
        video_id: { type: 'string', description: 'YouTube video ID или URL' },
        language: { type: 'string', description: 'Мова субтитрів (uk, ru, en…). Пусто = перша доступна' },
        force_refresh: { type: 'boolean', default: false },
      },
      required: ['video_id'],
    },
  },
  {
    name: 'export_transcript',
    description: 'Зберегти транскрипт відео в локальний .txt (storage/exports/transcripts/). ' +
      'З кешу або з YouTube; працює й для відео поза архівом. Заголовок: назва, канал, посилання',
    inputSchema: {
      type: 'object',
      properties: {
        video_id:      { type: 'string', description: 'YouTube video ID або URL' },
        language:      { type: 'string', description: 'Мова субтитрів (uk, ru, en…). Пусто = перша доступна' },
        timestamps:    { type: 'boolean', description: 'Рядки з таймкодами [mm:ss] замість суцільного тексту' },
        force_refresh: { type: 'boolean', description: 'Ігнорувати кеш і завантажити заново' },
      },
      required: ['video_id'],
    },
  },
  {
    name: 'doctor',
    description: 'Діагностика ytome: yt-dlp і JS-середовище, ffmpeg, ключ YouTube API і квота, база й місце на диску, ' +
      'cookies профілів, проксі, AI-провайдери, Whisper, Google. Для кожної проблеми — як виправити',
    inputSchema: {
      type: 'object',
      properties: {
        network: { type: 'boolean', description: 'Також перевірити ключ YouTube API (1 одиниця квоти), проксі й AI-провайдерів через мережу' },
      },
    },
  },
  {
    name: 'search_videos',
    description: 'Пошук відео на YouTube через yt-dlp — без API-ключа й без витрат квоти ' +
      '(викликів search.list лише 100 на день). Порядок — за релевантністю. Позначає відео, що вже є в архіві',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Пошуковий запит' },
        limit: { type: 'number', description: 'Скільки результатів (1–50, за замовчуванням 10)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'transcribe_audio',
    description: 'Розпізнати мовлення відео через Whisper, коли субтитрів немає: аудіо качається через yt-dlp ' +
      'і надсилається ОДНОМУ провайдеру (Groq whisper-large-v3 — безкоштовно, або OpenAI whisper-1). ' +
      'Результат з таймкодами зберігається як транскрипт відео. Потрібен ffmpeg',
    inputSchema: {
      type: 'object',
      properties: {
        video_id: { type: 'string', description: 'YouTube video ID або URL' },
        language: { type: 'string', description: 'Мова мовлення (uk, en…) — підвищує точність. Пусто = автовизначення' },
        provider: { type: 'string', enum: ['groq', 'openai'], description: 'Пусто = перший з налаштованим ключем (Groq, потім OpenAI)' },
      },
      required: ['video_id'],
    },
  },
  {
    name: 'summarize_video',
    description: 'AI-підсумок відео за транскриптом: TL;DR, ключові тези, розділи з таймкодами й посиланнями. ' +
      'Зберігається в архіві (повторний виклик — з кешу). Модель — через AI-балансувальник (BALANCER_MODE)',
    inputSchema: {
      type: 'object',
      properties: {
        video_id: { type: 'string', description: 'YouTube video ID або URL' },
        language: { type: 'string', description: 'Мова підсумку (uk, en…). Пусто = SUMMARY_LANGUAGE' },
        force:    { type: 'boolean', description: 'Перегенерувати, навіть якщо підсумок уже є' },
      },
      required: ['video_id'],
    },
  },
  {
    name: 'summary_auto',
    description: 'Увімкнути/вимкнути автоматичні підсумки нових відео каналу (планувальник робить їх після синхронізації)',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel ID або @handle' },
        enabled: { type: 'boolean' },
      },
      required: ['channel', 'enabled'],
    },
  },
  {
    name: 'summary_run',
    description: 'Обробити чергу автопідсумків зараз (не чекаючи планувальника). Ліміт на день — SUMMARY_DAILY_LIMIT',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Скільки відео обробити (за замовчуванням — до денного ліміту)' },
      },
    },
  },
  {
    name: 'digest',
    description: 'Дайджест нових відео з підсумками, згрупований за каналами. Markdown + файл у storage/exports/digests/',
    inputSchema: {
      type: 'object',
      properties: {
        since:   { type: 'string', description: '1d / 1w / 1m або дата ISO. За замовчуванням 1d' },
        channel: { type: 'string', description: 'Лише цей канал (ID або @handle)' },
        group:   { type: 'string', description: 'Лише канали цієї групи (назва або ID)' },
      },
    },
  },
  {
    name: 'analyze_transcript',
    description: 'Загрузить и проанализировать транскрипцию видео',
    inputSchema: {
      type: 'object',
      properties: {
        video_id: { type: 'string' },
        task: {
          type: 'string',
          description: 'Что сделать: "summary" | "key_points" | "quotes" | "full"',
          default: 'summary',
        },
      },
      required: ['video_id'],
    },
  },


  // ----------- Watch Later (TODO) -----------
  {
    name: 'watch_later_add',
    description: 'Добавить видео в список посмотреть позже',
    inputSchema: {
      type: 'object',
      properties: {
        video_id:  { type: 'string', description: 'YouTube video ID или URL' },
        priority:  { type: 'string', enum: ['high', 'medium', 'low'] },
        remind_at: { type: 'string', description: 'ISO дата напоминания' },
        note:      { type: 'string', description: 'Зачем сохранил' },
        tags:      { type: 'array', items: { type: 'string' } },
      },
      required: ['video_id'],
    },
  },
  {
    name: 'watch_later_list',
    description: 'Показать список посмотреть позже',
    inputSchema: {
      type: 'object',
      properties: {
        status:   { type: 'string', enum: ['pending', 'done', 'skipped', 'all'] },
        priority: { type: 'string', enum: ['high', 'medium', 'low'] },
        tag:      { type: 'string' },
        overdue:  { type: 'boolean' },
      },
    },
  },
  {
    name: 'watch_later_update',
    description: 'Обновить статус, приоритет или заметку в Watch Later',
    inputSchema: {
      type: 'object',
      properties: {
        id:       { type: 'number' },
        status:   { type: 'string', enum: ['done', 'skipped', 'pending'] },
        priority: { type: 'string', enum: ['high', 'medium', 'low'] },
        note:     { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'watch_later_stats',
    description: 'Статистика Watch Later',
    inputSchema: { type: 'object', properties: {} },
  },

  // ----------- Комментарии -----------
  {
    name: 'get_comments',
    description: 'Получить топ комментарии видео (из кеша или загрузить с YouTube)',
    inputSchema: {
      type: 'object',
      properties: {
        video_id:      { type: 'string' },
        limit:         { type: 'number' },
        owner_only:    { type: 'boolean' },
        with_replies:  { type: 'boolean' },
        force_refresh: { type: 'boolean' },
      },
      required: ['video_id'],
    },
  },

  // ----------- Синхронизация -----------
  {
    name: 'sync',
    description: 'Принудительно проверить новые видео (один канал или все)',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'channel ID или @handle. Пусто = все каналы' },
      },
    },
  },

  // ----------- Группы -----------
  {
    name: 'create_group',
    description: 'Создать группу каналов. Добавить в неё каналы — add_to_group',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        visibility: { type: 'string', enum: ['private', 'public'], default: 'private' },
      },
      required: ['name'],
    },
  },
  {
    name: 'export_opml',
    description: 'Экспорт подписок в OPML файл (совместим с RSS-ридерами и другими экземплярами)',
    inputSchema: {
      type: 'object',
      properties: {
        visibility: { type: 'string', enum: ['public', 'private', 'all'], default: 'public' },
        include_groups: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'export_json',
    description: 'Экспорт подписок в JSON файл',
    inputSchema: {
      type: 'object',
      properties: {
        visibility: { type: 'string', enum: ['public', 'private', 'all'], default: 'all' },
      },
    },
  },
  {
    name: 'import_opml',
    description: 'Импорт подписок из OPML файла (ytome, Feedly, Inoreader…). Папки становятся группами каналов',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Путь к .opml файлу' },
        default_visibility: { type: 'string', enum: ['private', 'public'], default: 'private' },
        include_groups: { type: 'boolean', default: true, description: 'false — не создавать группы из папок' },
      },
      required: ['file_path'],
    },
  },

  // ----------- AI Балансер -----------
  {
    name: 'cache_status',
    description: 'Перевірити що є локально для відео: транскрипція, коментарі, thumbnail, аудіо/відео. fully_offline=true означає що запити в мережу не потрібні',
    inputSchema: {
      type: 'object',
      properties: {
        video_id:  { type: 'string', description: 'YouTube video ID або URL' },
        video_ids: { type: 'array', items: { type: 'string' }, description: 'Масив video ID для batch перевірки' },
      },
    },
  },

  {
    name: 'ai_usage',
    description: 'Статистика використання AI-провайдерів та витрати за період',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', default: 7, description: 'За скільки днів показати статистику' },
      },
    },
  },

  {
    name: 'ai_set_mode',
    description: 'Змінити режим балансера: priority | cost | roundrobin',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['priority', 'cost', 'roundrobin'] },
      },
      required: ['mode'],
    },
  },

  {
    name: 'ai_status',
    description: 'Показати стан AI-провайдерів та маршрутизацію по складності задач',
    inputSchema: { type: 'object', properties: { check_health: { type: 'boolean', description: 'Виконати health check кожного провайдера (повільніше)' } } },
  },

  // ----------- Оцінка відео -----------
  {
    name: 'evaluate_video',
    description: 'Оцінити відео для додавання в архів / knowledge base. Скор 0–100 по свіжості, якості, релевантності (AI stub). Повертає рекомендацію 🟢/🟡/🔴/⛔',
    inputSchema: {
      type: 'object',
      properties: {
        video_id: { type: 'string', description: 'YouTube video ID' },
      },
      required: ['video_id'],
    },
  },
  {
    name: 'evaluate_batch',
    description: 'Оцінити кілька відео одночасно, результат відсортований по скору',
    inputSchema: {
      type: 'object',
      properties: {
        video_ids: { type: 'array', items: { type: 'string' }, description: 'Масив YouTube video ID' },
      },
      required: ['video_ids'],
    },
  },

  // ----------- Завантаження -----------
  {
    name: 'download',
    description: 'Завантажити відео або аудіо через yt-dlp (з підтримкою проксі)',
    inputSchema: {
      type: 'object',
      properties: {
        video_id: { type: 'string', description: 'YouTube video ID або URL' },
        format:   { type: 'string', enum: ['audio', 'video', 'video_hd'], default: 'audio' },
        subtitles:{ type: 'boolean', default: false },
        lang:     { type: 'string', default: 'en', description: 'Мова субтитрів' },
      },
      required: ['video_id'],
    },
  },

  // ----------- Проксі -----------
  {
    name: 'proxy_add',
    description: 'Додати проксі-сервер. URL формат: http://user:pass@host:port або socks5://host:port',
    inputSchema: {
      type: 'object',
      properties: {
        url:     { type: 'string', description: 'Повний URL проксі' },
        label:   { type: 'string', description: 'Назва для зручності' },
        enabled: { type: 'boolean', default: true },
      },
      required: ['url'],
    },
  },
  {
    name: 'proxy_list',
    description: 'Показати список проксі-серверів та їх стан',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'proxy_remove',
    description: 'Видалити проксі-сервер за ID',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number' } },
      required: ['id'],
    },
  },
  {
    name: 'proxy_test',
    description: 'Перевірити доступність всіх проксі (health check)',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'proxy_set_mode',
    description: 'Встановити режим проксі: disabled / single / rotation / fallback',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['disabled', 'single', 'rotation', 'fallback'] },
      },
      required: ['mode'],
    },
  },

  // ----------- Фільтри (white/blacklist) -----------
  {
    name: 'filter_add',
    description: 'Додати правило white або blacklist',
    inputSchema: {
      type: 'object',
      properties: {
        type:  { type: 'string', enum: ['whitelist', 'blacklist'] },
        scope: { type: 'string', enum: ['channel', 'description'],
                 description: 'channel=ID або @handle каналу, description=ключове слово в описі відео' },
        value: { type: 'string', description: 'Значення: channel ID, @handle, або ключове слово' },
        case_sensitive: { type: 'boolean', default: false },
        note:  { type: 'string' },
      },
      required: ['type', 'scope', 'value'],
    },
  },
  {
    name: 'filter_list',
    description: 'Показати всі правила фільтрації',
    inputSchema: {
      type: 'object',
      properties: {
        type:  { type: 'string', enum: ['whitelist', 'blacklist'] },
        scope: { type: 'string', enum: ['channel', 'description'] },
      },
    },
  },
  {
    name: 'filter_remove',
    description: 'Видалити правило фільтрації за ID',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number' } },
      required: ['id'],
    },
  },
  {
    name: 'filter_clear',
    description: 'Очистити всі правила (або тільки whitelist/blacklist)',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['whitelist', 'blacklist'] },
      },
    },
  },

  {
    name: 'quota_status',
    description: 'Перевірити використання безкоштовної квоти YouTube API: 10 000 одиниць на день і окремо 100 викликів search.list (перша синхронізація каналів)',
    inputSchema: {
      type: 'object',
      properties: {
        history_days: { type: 'number', description: 'Показати історію за N днів (за замовчуванням 7)' },
        breakdown:    { type: 'boolean', description: 'Розбивка по операціях за сьогодні' },
      },
    },
  },

  {
    name: 'list_groups',
    description: 'Показать группы каналов и каналы в каждой',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'add_to_group',
    description: 'Добавить каналы из подписок в группу. Канал может быть в нескольких группах',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: 'Название или ID группы (list_groups)' },
        channels: { type: 'array', items: { type: 'string' }, description: '@handle, channel ID или ссылки' },
      },
      required: ['group', 'channels'],
    },
  },
  {
    name: 'remove_from_group',
    description: 'Убрать каналы из группы. Подписка остаётся',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: 'Название или ID группы' },
        channels: { type: 'array', items: { type: 'string' }, description: '@handle, channel ID или ссылки' },
      },
      required: ['group', 'channels'],
    },
  },
  {
    name: 'delete_group',
    description: 'Удалить группу. Каналы остаются в подписках',
    inputSchema: {
      type: 'object',
      properties: { group: { type: 'string', description: 'Название или ID группы' } },
      required: ['group'],
    },
  },

  // ----------- Профілі (браузерні сесії / Google-акаунти) -----------
  {
    name: 'profile_add',
    description: 'Додати профіль (Google-акаунт): cookies.txt для приватних відео + опційний власний API key',
    inputSchema: {
      type: 'object',
      properties: {
        name:            { type: 'string', description: 'Назва профілю ("Personal", "Work")' },
        youtube_api_key: { type: 'string', description: 'Власний YouTube API key (окрема квота). Пусто = глобальний' },
        cookie_path:     { type: 'string', description: 'Шлях до cookies.txt (Netscape format, експорт з браузера)' },
        notes:           { type: 'string' },
      },
      required: ['name'],
    },
  },
  {
    name: 'profile_list',
    description: 'Список профілів',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'profile_remove',
    description: 'Видалити профіль (канали відв\'язуються, не видаляються)',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number' } },
      required: ['id'],
    },
  },
  {
    name: 'profile_set_default',
    description: 'Встановити профіль за замовчуванням',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number' } },
      required: ['id'],
    },
  },
  {
    name: 'profile_assign_channel',
    description: 'Прив\'язати канал до профілю (null = глобальні налаштування)',
    inputSchema: {
      type: 'object',
      properties: {
        channel:    { type: 'string', description: 'channel ID або @handle' },
        profile_id: { type: ['number', 'null'] },
      },
      required: ['channel', 'profile_id'],
    },
  },

  // ----------- Google Drive -----------
  {
    name: 'drive_backup',
    description: 'Бекап archive.db на Google Drive (потрібен Service Account, див. GOOGLE_SERVICE_ACCOUNT_KEY_FILE)',
    inputSchema: {
      type: 'object',
      properties: {
        folder_id: { type: 'string', description: 'Drive folder ID. Пусто = GOOGLE_DRIVE_FOLDER_ID з .env' },
      },
    },
  },
  {
    name: 'drive_export_transcript',
    description: 'Експортувати транскрипт відео як .txt на Google Drive',
    inputSchema: {
      type: 'object',
      properties: {
        video_id:  { type: 'string' },
        folder_id: { type: 'string' },
      },
      required: ['video_id'],
    },
  },
  {
    name: 'drive_list',
    description: 'Список файлів у папці бекапів на Google Drive',
    inputSchema: {
      type: 'object',
      properties: { folder_id: { type: 'string' } },
    },
  },

  // ----------- Google Sheets -----------
  {
    name: 'export_subscriptions_sheets',
    description: 'Експорт підписок у Google Sheets (створює або оновлює таблицю)',
    inputSchema: {
      type: 'object',
      properties: {
        visibility:     { type: 'string', enum: ['all', 'private', 'public'], default: 'all' },
        spreadsheet_id: { type: 'string', description: 'ID існуючої таблиці для оновлення' },
      },
    },
  },
  {
    name: 'export_watch_later_sheets',
    description: 'Експорт watch later у Google Sheets',
    inputSchema: {
      type: 'object',
      properties: {
        status:         { type: 'string', enum: ['pending', 'done', 'skipped', 'all'], default: 'all' },
        spreadsheet_id: { type: 'string' },
      },
    },
  },
  {
    name: 'export_stats_sheets',
    description: 'Експорт статистики квоти API у Google Sheets',
    inputSchema: {
      type: 'object',
      properties: {
        days:           { type: 'number', default: 30 },
        spreadsheet_id: { type: 'string' },
      },
    },
  },
  {
    name: 'sheets_list',
    description: 'Список експортованих Google Sheets таблиць',
    inputSchema: { type: 'object', properties: {} },
  },

  // ----------- YouTube Music -----------
  {
    name: 'music_playlist_add',
    description: 'Архівувати YouTube Music плейлист (URL music.youtube.com або playlist ID). Квота: ~1 од./50 треків',
    inputSchema: {
      type: 'object',
      properties: {
        playlist:   { type: 'string', description: 'URL або playlist ID (PLxxx, OLAKxxx)' },
        visibility: { type: 'string', enum: ['private', 'public'], default: 'private' },
      },
      required: ['playlist'],
    },
  },
  {
    name: 'music_playlist_list',
    description: 'Список архівованих музичних плейлистів',
    inputSchema: {
      type: 'object',
      properties: {
        visibility: { type: 'string', enum: ['all', 'private', 'public'], default: 'all' },
      },
    },
  },
  {
    name: 'music_playlist_tracks',
    description: 'Треки архівованого плейлиста (з фільтром по артисту)',
    inputSchema: {
      type: 'object',
      properties: {
        playlist:            { type: 'string' },
        artist:              { type: 'string', description: 'Фільтр по артисту (підрядок)' },
        include_unavailable: { type: 'boolean', description: 'Показати видалені з плейлиста треки' },
      },
      required: ['playlist'],
    },
  },
  {
    name: 'music_playlist_sync',
    description: 'Пересинхронізувати плейлист: нові треки додаються, зниклі позначаються unavailable',
    inputSchema: {
      type: 'object',
      properties: { playlist: { type: 'string' } },
      required: ['playlist'],
    },
  },
  {
    name: 'music_playlist_remove',
    description: 'Видалити архівований плейлист разом із треками',
    inputSchema: {
      type: 'object',
      properties: { playlist: { type: 'string' } },
      required: ['playlist'],
    },
  },

  // ----------- Медіабібліотека (Jellyfin / Emby / Plex) -----------
  {
    name: 'library_export',
    description: 'Експорт завантажених відео в бібліотеку для Jellyfin/Emby/Plex: .nfo метадані, постери, ' +
      'структура "Канал/Season РРРР". Файли — хардлінки (0 байт додатково). Інкрементально й ідемпотентно',
    inputSchema: {
      type: 'object',
      properties: {
        channel:       { type: 'string', description: 'channel ID або @handle. Пусто = всі канали' },
        include_audio: { type: 'boolean', description: 'Включити аудіо-файли (Jellyfin TV-бібліотеки їх ігнорують)' },
      },
    },
  },
  {
    name: 'library_rebuild',
    description: 'Перебудувати бібліотеку з нуля (прибирає застарілі файли після перейменувань/видалень). ' +
      'Оригінали в storage/media не зачіпаються',
    inputSchema: {
      type: 'object',
      properties: {
        channel:       { type: 'string', description: 'Лише цей канал. Пусто = вся бібліотека' },
        include_audio: { type: 'boolean' },
        confirm:       { type: 'boolean', description: 'Має бути true' },
      },
      required: ['confirm'],
    },
  },
];

// =============================================
// Хелперы
// =============================================

/** Початок періоду; формат уже перевірила Zod-схема */
function sinceOr(value: string | undefined, def: string): string {
  return parseSince(value || def) ?? parseSince(def)!;
}

/** Дедлайн для SQLite: дата — як є, час — у UTC (без зони це місцевий час, а SQLite вважав би його UTC) */
function normalizeRemindAt(value?: string): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : parseIsoDate(v)?.toISOString();
}

/** ID відео з уже перевіреного Zod-схемою значення (ID або URL) */
function extractVideoId(input: string): string {
  const id = parseVideoId(input);
  if (!id) throw new Error(`Invalid YouTube video ID or URL: ${JSON.stringify(input.slice(0, 40))}`);
  return id;
}

/**
 * Відео з БД → вхід оцінки; однаково для evaluate_video і evaluate_batch.
 * Субтитри — за наявністю транскрипту (раніше бралось з наявності мініатюри).
 */
function evalInputFromRow(v: any): VideoEvalInput {
  const t = getTranscript(v.youtube_id);
  let tags: string[] = [];
  try { tags = v.tags ? JSON.parse(v.tags) : []; } catch { /* битий JSON — без тегів */ }
  return {
    youtube_id: v.youtube_id, title: v.title, description: v.description,
    published_at: v.published_at, duration_sec: v.duration_sec,
    view_count: v.view_count, like_count: v.like_count, comment_count: v.comment_count,
    has_captions: !!t,
    caption_type: !t ? 'none' : t.source === 'manual' ? 'manual' : 'auto',
    tags,
    contains_synthetic_media: !!v.contains_synthetic_media,
  };
}

/** Група, якої немає: одразу показуємо наявні, щоб не довелось окремо питати list_groups */
function groupNotFound(ref: string) {
  const names = getGroups().map(g => g.name);
  return err(`Group not found: ${ref}. ${names.length ? `Existing groups: ${names.join(', ')}` : 'There are no groups yet — use create_group'}`);
}

function buildBar(percent: number): string {
  const filled = Math.min(20, Math.round(percent / 5));
  const empty  = 20 - filled;
  const color  = percent >= 95 ? '🔴' : percent >= 80 ? '🟡' : '🟢';
  return `${color} [${'█'.repeat(filled)}${'░'.repeat(empty)}] ${percent}%`;
}

function ok(data: any) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function err(message: string) {
  return {
    content: [{ type: 'text' as const, text: `❌ Error: ${message}` }],
    isError: true,
  };
}

/** Причина недоступності транскрипту — у відповідь; решту помилок не ковтаємо */
function transcriptErr(e: unknown) {
  if (e instanceof TranscriptUnavailableError) return err(`[${e.reason}] ${e.message}`);
  throw e;
}

// =============================================
// Обработчики инструментов
// =============================================

export async function handleTool(name: string, rawArgs: any): Promise<any> {
  // Валідація вхідних даних через Zod
  let args: any;
  try {
    args = validateArgs(name, rawArgs || {});
  } catch (e: any) {
    log.warn({ tool: name, error: e.message }, 'validation failed');
    return err(e.message);
  }

  log.info({ tool: name }, 'handling tool call');

  switch (name) {

    case 'subscribe': {
      const info = await getChannelInfo(args.channel);
      if (!info) return err(`Channel not found: ${args.channel}`);
      const id = addChannel(info, args.visibility, args.notes);
      return ok({ success: true, channel: info.name, db_id: id, visibility: getChannel(info.youtube_id).visibility });
    }

    case 'unsubscribe': {
      const channel = findChannel(args.channel);
      if (!channel) return err(`Channel not found: ${args.channel}`);
      const r = unsubscribeChannel(channel.id);
      if (!r.was_subscribed) return err(`Not subscribed to ${channel.name}`);
      return ok({
        success: true, channel: channel.name, videos_kept: r.videos_kept,
        note: 'Канал більше не перевіряється; його відео й транскрипти лишились в архіві',
      });
    }

    case 'list_subscriptions': {
      const vis = args.visibility === 'all' ? undefined : args.visibility;
      const group = args.group ? findGroup(args.group) : undefined;
      if (args.group && !group) return groupNotFound(args.group);
      const channels = group
        ? getGroupChannels(group.id).filter(c => !vis || c.visibility === vis)
        : getChannels(vis);
      return ok({
        total: channels.length,
        channels: channels.map(c => ({
          id: c.youtube_id,
          name: c.name,
          handle: c.handle,
          visibility: c.visibility,
          last_checked: c.last_checked_at,
          notes: c.notes,
        })),
      });
    }

    case 'get_feed': {
      const since = sinceOr(args.since, '1w');
      const type = args.type === 'all' ? undefined : args.type;
      const group = args.group ? findGroup(args.group) : undefined;
      if (args.group && !group) return groupNotFound(args.group);
      let videos = getNewVideos(since, type);
      if (group) {
        const inGroup = new Set(getGroupChannels(group.id).map(c => c.id));
        videos = videos.filter((v: any) => inGroup.has(v.channel_id));
      }

      if (args.visibility && args.visibility !== 'all') {
        videos = videos.filter((v: any) => v.channel_visibility === args.visibility);
      }
      if (args.unseen_only) {
        videos = videos.filter((v: any) => !v.is_seen);
      }
      const tldrs = getTldrs(videos.map((v: any) => v.youtube_id));

      return ok({
        since,
        total: videos.length,
        videos: videos.map((v: any) => ({
          id: v.youtube_id,
          title: v.title,
          channel: v.channel_name,
          type: v.type,
          published_at: v.published_at,
          duration_sec: v.duration_sec,
          views: v.view_count,
          seen: !!v.is_seen,
          url: `https://youtube.com/watch?v=${v.youtube_id}`,
          has_transcript: hasTranscript(v.youtube_id),
          tldr: tldrs.get(v.youtube_id) ?? null,
        })),
      });
    }

    case 'mark_seen': {
      const videoId = extractVideoId(args.video_id);
      if (!markAsSeen(videoId)) return err(`Video not found in archive: ${videoId}`);
      return ok({ success: true, video_id: videoId });
    }

    case 'get_transcript': {
      const vid = extractVideoId(args.video_id);

      // 1. Перевіряємо локальний кеш
      if (!args.force_refresh) {
        const cached = getTranscriptCached(vid, args.language);
        if (cached.data && transcriptMatchesLanguage(cached.data.language, args.language)) {
          return ok({
            source:   '📦 local_cache',
            language: cached.data.language,
            text:     cached.data.text,
            segments: JSON.parse(cached.data.segments as any || '[]'),
            cached_source: cached.data.source,
          });
        }
      }

      // 2. Кешу немає або force_refresh — лізем в мережу (оригінальна логіка нижче)
      // fall through to original case
      /* ORIGINAL_GET_TRANSCRIPT_START */
      const videoId = extractVideoId(args.video_id);

      // Проверяем кеш
      if (!args.force_refresh) {
        const cached = getTranscript(videoId);
        if (cached && transcriptMatchesLanguage(cached.language, args.language)) {
          return ok({
            video_id: videoId,
            source: 'cache',
            language: cached.language,
            text: cached.text,
            fetched_at: cached.fetched_at,
          });
        }
      }

      // Загружаем (з cookies профілю якщо канал прив'язаний)
      let result;
      try {
        result = await fetchTranscript(videoId, args.language, profileOptsForVideo(videoId));
      } catch (e) {
        return transcriptErr(e);
      }
      saveTranscriptForVideo(videoId, result);

      return ok({
        video_id: videoId,
        source: 'youtube',
        language: result.language,
        text: result.text,
      });
    }

    case 'export_transcript': {
      const videoId = extractVideoId(args.video_id);
      try {
        const result = await exportTranscriptToFile(videoId, {
          language:     args.language,
          forceRefresh: args.force_refresh,
          timestamps:   args.timestamps,
          fetch:        profileOptsForVideo(videoId),
        });
        return ok({
          success: true,
          video_id: videoId,
          ...result,
          ...(args.timestamps && !result.timestamps
            ? { note: 'Таймкодів немає: цей транскрипт збережено без сегментів. force_refresh завантажить його заново' } : {}),
        });
      } catch (e) {
        return transcriptErr(e);
      }
    }

    case 'doctor': {
      return ok(await runDoctor({ network: args.network }));
    }

    case 'search_videos': {
      let results;
      try {
        results = await searchVideos(args.query, { limit: args.limit });
      } catch (e) {
        return err(safeErrorMessage(e));
      }
      const known = getKnownVideoIds(results.map(r => r.youtube_id));
      return ok({
        query: args.query,
        total: results.length,
        quota_used: 0,
        results: results.map(r => ({ ...r, in_archive: known.has(r.youtube_id) })),
      });
    }

    case 'transcribe_audio': {
      const videoId = extractVideoId(args.video_id);
      const provider = whisperProvider({ explicit: true, preferred: args.provider });
      if (!provider) {
        return err(`No Whisper provider: set ${args.provider === 'openai' ? 'OPENAI_API_KEY' : 'GROQ_API_KEY (free tier) or OPENAI_API_KEY'} in .env`);
      }
      let r;
      try {
        r = await transcribeWithWhisper(videoId, {
          provider, lang: args.language, cookiePath: profileOptsForVideo(videoId).cookiePath,
        });
      } catch (e) {
        return err(safeErrorMessage(e));
      }
      const saved = saveTranscriptForVideo(videoId, r);
      return ok({
        video_id: videoId,
        provider,
        source: r.source,
        language: r.language,
        saved,
        ...(saved ? {} : { note: 'Відео поза архівом — транскрипт не збережено' }),
        segments: r.segments.length,
        chars: r.text.length,
        text: r.text,
      });
    }

    case 'summarize_video': {
      const videoId = extractVideoId(args.video_id);
      let r;
      try {
        r = await summarizeVideo(videoId, { language: args.language, force: args.force });
      } catch (e) {
        return transcriptErr(e);
      }
      const s = r.summary;
      return ok({
        video_id: videoId,
        cached: r.cached,
        saved: r.saved,
        ...(r.saved ? {} : { note: 'Відео поза архівом — підсумок не збережено' }),
        language: s.language,
        provider: s.provider,
        tldr: s.tldr,
        key_points: s.key_points,
        chapters: s.chapters.map(c => ({
          time: c.start === null ? null : formatTimestamp(c.start),
          title: c.title,
          url: chapterLink(videoId, c.start),
        })),
        text: summaryAsText(s),
      });
    }

    case 'summary_auto': {
      const channel = findChannel(args.channel);
      if (!channel) return err(`Channel not found: ${args.channel}`);
      setChannelAutoSummary(channel.youtube_id, args.enabled);
      return ok({
        success: true, channel: channel.name, auto_summary: args.enabled,
        pending: args.enabled ? pendingSummaries(1000).length : undefined,
      });
    }

    case 'summary_run': {
      return ok(await processSummaryQueue({ limit: args.limit }));
    }

    case 'digest': {
      let channelYoutubeId: string | undefined;
      if (args.channel) {
        const channel = findChannel(args.channel);
        if (!channel) return err(`Channel not found: ${args.channel}`);
        channelYoutubeId = channel.youtube_id;
      }
      const group = args.group ? findGroup(args.group) : undefined;
      if (args.group && !group) return groupNotFound(args.group);
      const d = buildDigest({ since: sinceOr(args.since, '1d'), channelYoutubeId, group });
      return ok(d);
    }

    case 'analyze_transcript': {
      const videoId = extractVideoId(args.video_id);
      const cached = getTranscript(videoId);
      let text: string;

      if (cached) {
        text = cached.text;
      } else {
        try {
          text = (await fetchTranscript(videoId, undefined, profileOptsForVideo(videoId))).text;
        } catch (e) {
          return transcriptErr(e);
        }
      }

      // Возвращаем текст — Claude сам анализирует согласно task
      return ok({
        video_id: videoId,
        task: args.task || 'summary',
        transcript_length: text.length,
        transcript: text,
        instruction: `Please ${args.task || 'summarize'} the above transcript.`,
      });
    }


    case 'watch_later_add': {
      const videoId = extractVideoId(args.video_id);
      const result = addToWatchLater(videoId, {
        priority: args.priority,
        remindAt: normalizeRemindAt(args.remind_at),
        note:     args.note,
        tags:     args.tags,
      });
      if (!result) return err(`Video not found in archive: ${videoId}. Sync first.`);
      return ok({ success: true, watch_later_id: result.id });
    }

    case 'watch_later_list': {
      const items = getWatchLater({
        status:   args.status || 'pending',
        priority: args.priority,
        tag:      args.tag,
        overdue:  args.overdue,
      });
      return ok({
        total: items.length,
        items: items.map(i => ({
          id:         i.id,
          video_id:   i.youtube_id,
          title:      i.title,
          channel:    i.channel_name,
          priority:   i.priority,
          remind_at:  i.remind_at,
          note:       i.note,
          tags:       i.tags,
          status:     i.status,
          added_at:   i.added_at,
          url:        i.url,
          duration_sec: i.duration_sec,
        })),
      });
    }

    case 'watch_later_update': {
      if (!watchLaterExists(args.id)) return err(`Watch later item ${args.id} not found`);
      if (args.status)   updateWatchLaterStatus(args.id, args.status);
      if (args.priority) updateWatchLaterPriority(args.id, args.priority);
      if (args.note !== undefined) updateWatchLaterNote(args.id, args.note);
      return ok({ success: true, id: args.id });
    }

    case 'watch_later_stats': {
      return ok(getWatchLaterStats());
    }

    case 'get_comments': {
      const vid = extractVideoId(args.video_id);

      // 1. Перевіряємо локальний кеш (якщо немає force_refresh)
      if (!args.force_refresh) {
        const cached = getCommentsCached(vid, {
          limit:     args.limit,
          ownerOnly: args.owner_only,
        });
        if (cached.data && cached.data.count > 0) {
          return ok({
            source:     '📦 local_cache',
            stale:      cached.stale,
            total:      cached.data.count,
            cached_at:  cached.data.cached_at,
            comments:   cached.data.comments,
          });
        }
      }

      // 2. Кешу немає або force_refresh — лізем в мережу
      /* ORIGINAL_GET_COMMENTS_START */
      const videoId = extractVideoId(args.video_id);
      const limit       = args.limit        || 20;
      const ownerOnly   = args.owner_only   || false;
      const withReplies = args.with_replies !== false;

      // Проверяем кеш
      // (owner_only: у кеші може бути лише топ-5 без автора — це не «автор не коментував»)
      if (!args.force_refresh && !ownerOnly && hasComments(videoId)) {
        const cached = getCachedComments(videoId, { limit, ownerOnly, withReplies });
        return ok({
          video_id: videoId,
          source: 'cache',
          total: cached.length,
          comments: cached.map(c => ({
            id:           c.youtube_comment_id,
            author:       c.author_name,
            owner:        c.is_channel_owner,
            text:         c.text,
            likes:        c.like_count,
            reply_count:  c.reply_count,
            published_at: c.published_at,
            replies:      (c.replies || []).map(r => ({
              author: r.author_name,
              owner:  r.is_channel_owner,
              text:   r.text,
              likes:  r.like_count,
            })),
          })),
        });
      }

      // Загружаем с YouTube
      // owner_only: кешуємо всі завантажені коментарі, а відповідаємо лише гілками автора —
      // інакше кеш містив би тільки їх і подавав як «топ коментарі» наступним викликам
      const all = ownerOnly ? await fetchTopComments(videoId, 100, true) : null;
      const fetched = all
        ? all.filter(c => c.is_channel_owner || c.replies?.some(r => r.is_channel_owner)).slice(0, limit)
        : await fetchTopComments(videoId, limit, withReplies);
      if (all?.length) {
        saveComments(videoId, all.flatMap(c => [c, ...(c.replies || [])]));
      }

      if (!fetched.length) return err(`No comments available for ${videoId}`);

      // Flatten для сохранения в БД
      const allComments: any[] = [];
      for (const c of fetched) {
        allComments.push(c);
        if (c.replies) allComments.push(...c.replies);
      }
      saveComments(videoId, allComments);

      return ok({
        video_id: videoId,
        source: 'youtube',
        total: fetched.length,
        comments: fetched.map(c => ({
          id:           c.youtube_comment_id,
          author:       c.author_name,
          owner:        c.is_channel_owner,
          text:         c.text,
          likes:        c.like_count,
          reply_count:  c.reply_count,
          published_at: c.published_at,
          replies:      (c.replies || []).map(r => ({
            author: r.author_name,
            owner:  r.is_channel_owner,
            text:   r.text,
            likes:  r.like_count,
          })),
        })),
      });
    }

    case 'export_opml': {
      const result = exportOPML({
        visibility: args.visibility || 'public',
        includeGroups: args.include_groups !== false,
      });
      return ok({ success: true, path: result.path, channels_exported: result.count });
    }

    case 'export_json': {
      const result = exportJSON({ visibility: args.visibility || 'all' });
      return ok({ success: true, path: result.path, channels_exported: result.count });
    }

    case 'import_opml': {
      const resolved = path.resolve(args.file_path);
      if (!/\.(opml|xml)$/i.test(resolved)) {
        return err('Only .opml and .xml files are allowed');
      }
      if (!fs.existsSync(resolved)) return err(`File not found: ${resolved}`);
      // FIFO чи посилання на /dev/zero з назвою x.opml повісили б сервер
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size > MAX_OPML_BYTES) return err(`Not a regular file up to 10 MB: ${resolved}`);
      const channels = parseOPML(fs.readFileSync(resolved, 'utf-8'));
      let imported = 0;
      const newGroups: string[] = [];
      const failed: Array<{ channel: string; error: string }> = [];
      for (const ch of channels) {
        try {
          const info = await getChannelInfo(ch.youtube_id);
          if (!info) { failed.push({ channel: ch.name, error: 'channel not found' }); continue; }
          // Канал уже в архіві — видимість міняємо, лише якщо вона є у файлі
          const fallback = getChannel(info.youtube_id) ? undefined : args.default_visibility;
          const channelDbId = addChannel(info, ch.visibility ?? fallback, ch.notes);
          imported++;
          if (args.include_groups === false) continue;
          for (const g of ch.groups ?? []) {
            let groupId = findGroupByName(g.name)?.id;
            if (groupId === undefined) {
              groupId = createGroup(g.name, g.visibility ?? args.default_visibility);
              newGroups.push(g.name);
            }
            addChannelToGroup(groupId, channelDbId);
          }
        } catch (e) {
          failed.push({ channel: ch.name, error: safeErrorMessage(e) });
        }
      }
      return ok({
        success: failed.length === 0, found: channels.length, imported,
        ...(newGroups.length ? { groups_created: newGroups } : {}),
        ...(failed.length ? { failed: failed.length, errors: failed.slice(0, 20) } : {}),
      });
    }

    case 'cache_status': {
      if (!args.video_ids?.length && !args.video_id) return err('Pass video_id or video_ids');
      if (args.video_ids?.length) {
        const ids = (args.video_ids as string[]).map(extractVideoId);
        return ok(getBatchCacheStatus(ids));
      }
      const vid = extractVideoId(args.video_id);
      const status = getVideoCacheStatus(vid);
      return ok({
        ...status,
        summary: status.fully_offline
          ? '✅ Повністю офлайн — мережа не потрібна'
          : `⚠ Потрібна мережа для: ${['transcript','comments'].filter(f => {
              if (f === 'transcript') return !status.has_transcript;
              if (f === 'comments')  return !status.has_comments;
              return false;
            }).join(', ') || 'оновлення застарілих даних'}`,
      });
    }

    case 'ai_usage': {
      const stats = getAIUsageStats(args.days || 7);
      const totalCost = stats.reduce((s, r) => s + r.total_cost_usd, 0);
      return ok({ total_cost_usd: +totalCost.toFixed(6), stats });
    }

    case 'ai_set_mode': {
      process.env.BALANCER_MODE = args.mode;
      return ok({ success: true, mode: args.mode, note: 'Зміна діє до рестарту. Для постійної зміни — оновіть BALANCER_MODE в .env' });
    }

    case 'ai_status': {
      const routing = getRoutingInfo();
      const mode = getMode();
      if (args.check_health) {
        const [health, claude] = await Promise.all([checkAllProviders(), checkClaudeModels()]);
        return ok({ mode, routing, health, claude });
      }
      return ok({ mode, routing });
    }

    case 'evaluate_video': {
      const video = getDb()
        .prepare('SELECT * FROM videos WHERE youtube_id = ?').get(extractVideoId(args.video_id)) as any;
      if (!video) return err(`Video ${args.video_id} not found in archive. Run sync first.`);
      return ok(await evaluateVideo(evalInputFromRow(video)));
    }

    case 'evaluate_batch': {
      const db3 = getDb();
      const ids = [...new Set((args.video_ids as string[]).map(extractVideoId))];
      const rows = ids.map((id: string) => db3.prepare('SELECT * FROM videos WHERE youtube_id = ?').get(id)).filter(Boolean) as any[];
      if (rows.length === 0) return err('No matching videos found in archive');
      const results = await evaluateBatch(rows.map(evalInputFromRow));
      return ok({ total: results.length, results });
    }

    case 'download': {
      const videoId = extractVideoId(args.video_id);
      const result  = await downloadVideo(videoId, {
        format:     args.format || 'audio',
        subtitles:  args.subtitles,
        lang:       args.lang,
        cookiePath: profileOptsForVideo(videoId).cookiePath,
      });
      // Зберігаємо шлях в БД якщо відео є в архіві
      const dbInst = getDb();
      const vid = dbInst.prepare('SELECT id FROM videos WHERE youtube_id = ?').get(videoId) as any;
      if (vid) {
        if (result.format === 'audio') {
          dbInst.prepare('UPDATE videos SET audio_path = ? WHERE id = ?').run(result.filePath, vid.id);
        } else {
          dbInst.prepare('UPDATE videos SET video_path = ?, is_archived = 1 WHERE id = ?').run(result.filePath, vid.id);
        }
      }
      return ok({
        success:   true,
        video_id:  videoId,
        format:    result.format,
        file_path: result.filePath,
        file_size: `${(result.fileSize / 1024 / 1024).toFixed(1)} MB`,
      });
    }

    case 'proxy_add': {
      const p = addProxy({ url: args.url, label: args.label, enabled: args.enabled });
      return ok({ success: true, proxy: { id: p.id, url: redactCredentials(p.url), label: p.label, protocol: p.protocol } });
    }

    case 'proxy_list': {
      const mode    = getProxyMode();
      const proxies = listProxies();
      return ok({
        mode,
        total: proxies.length,
        proxies: proxies.map(p => ({
          id:        p.id,
          label:     p.label,
          protocol:  p.protocol,
          host:      p.host,
          port:      p.port,
          enabled:   p.enabled,
          healthy:   p.healthy,
          fail_count: p.fail_count,
          last_used: p.last_used_at,
          last_check: p.last_check_at,
          last_error: p.last_error,
        })),
      });
    }

    case 'proxy_remove': {
      if (!removeProxy(args.id)) return err(`Proxy ${args.id} not found`);
      return ok({ success: true });
    }

    case 'proxy_test': {
      const results = await checkAllProxies();
      return ok({
        total:   results.length,
        healthy: results.filter(r => r.ok).length,
        results: results.map(r => ({
          id:        r.id,
          label:     r.label,
          url:       redactCredentials(r.url),
          status:    r.ok ? '✅ ok' : '❌ fail',
          latency:   r.latencyMs ? `${r.latencyMs}ms` : undefined,
          error:     r.error && redactCredentials(r.error),
        })),
      });
    }

    case 'proxy_set_mode': {
      setProxyMode(args.mode);
      return ok({ success: true, mode: args.mode });
    }

    case 'filter_add': {
      const rule = addFilterRule({
        type:          args.type,
        scope:         args.scope,
        value:         args.value,
        caseSensitive: args.case_sensitive,
        note:          args.note,
      });
      return ok({ success: true, rule });
    }

    case 'filter_list': {
      const rules = listFilterRules({ type: args.type, scope: args.scope });
      const whitelist = rules.filter(r => r.type === 'whitelist');
      const blacklist = rules.filter(r => r.type === 'blacklist');
      return ok({
        total: rules.length,
        whitelist: whitelist.length,
        blacklist: blacklist.length,
        rules,
      });
    }

    case 'filter_remove': {
      if (!removeFilterRule(args.id)) return err(`Filter rule ${args.id} not found`);
      return ok({ success: true });
    }

    case 'filter_clear': {
      clearFilterRules(args.type);
      return ok({ success: true, cleared: args.type || 'all' });
    }

    case 'quota_status': {
      const status    = getQuotaStatus();
      const history   = getQuotaHistory(args.history_days || 7);
      const breakdown = args.breakdown ? getQuotaBreakdown() : undefined;

      const show = (b: QuotaBucket) => ({
        used:      b.used,
        remaining: b.remaining,
        limit:     b.limit,
        percent:   `${b.percent}%`,
        bar:       buildBar(b.percent),
        status:    b.critical ? '🔴 критично' : b.warning ? '🟡 увага' : '🟢 норма',
      });

      return ok({
        today: { date: status.date, ...show(status), search: show(status.search) },
        costs_reference: QUOTA_COSTS,
        history,
        ...(breakdown ? { breakdown_today: breakdown } : {}),
      });
    }

    case 'sync': {
      if (args.channel) {
        const channel = findChannel(args.channel);
        if (!channel) return err(`Channel not found: ${args.channel}`);
        const count = await checkChannel(channel);
        return ok({ success: true, channel: channel.name, new_videos: count });
      } else {
        await checkAllChannels();
        return ok({ success: true, message: 'All channels checked' });
      }
    }

    case 'create_group': {
      const same = findGroupByName(args.name);
      if (same) return err(`Group already exists: ${same.name} (ID ${same.id})`);
      const id = createGroup(args.name, args.visibility || 'private');
      return ok({ success: true, group_id: id, name: args.name });
    }

    case 'list_groups': {
      return ok({
        groups: getGroups().map(g => {
          const members = getGroupChannels(g.id);
          return { ...g, total: members.length, channels: members.map(c => ({ id: c.youtube_id, name: c.name, handle: c.handle })) };
        }),
      });
    }

    case 'add_to_group':
    case 'remove_from_group': {
      const group = findGroup(args.group);
      if (!group) return groupNotFound(args.group);
      const adding = name === 'add_to_group';
      const changed: string[] = [], unchanged: string[] = [], notFound: string[] = [];
      for (const ref of args.channels as string[]) {
        const channel = findChannel(ref);
        // Відписаний канал у групі не видно — додавати його туди немає сенсу
        if (!channel || (adding && !channel.is_subscribed)) { notFound.push(ref); continue; }
        const done = adding ? addChannelToGroup(group.id, channel.id) : removeChannelFromGroup(group.id, channel.id);
        (done ? changed : unchanged).push(channel.name);
      }
      if (!changed.length && !unchanged.length) return err(`Not in subscriptions: ${notFound.join(', ')}`);
      return ok({
        success: notFound.length === 0, group: group.name,
        [adding ? 'added' : 'removed']: changed,
        ...(unchanged.length ? { [adding ? 'already_in_group' : 'not_in_group']: unchanged } : {}),
        ...(notFound.length ? { not_in_subscriptions: notFound } : {}),
        total: getGroupChannels(group.id).length,
      });
    }

    case 'delete_group': {
      const group = findGroup(args.group);
      if (!group) return groupNotFound(args.group);
      const total = getGroupChannels(group.id).length;
      deleteGroup(group.id);
      return ok({ success: true, group: group.name, channels_kept: total });
    }

    // ----------- Профілі -----------

    case 'profile_add': {
      const profile = addProfile({
        name:          args.name,
        youtubeApiKey: args.youtube_api_key,
        cookiePath:    args.cookie_path,
        notes:         args.notes,
      });
      // Ключ API не повертаємо — лише факт, що він є
      return ok({
        success: true,
        profile: {
          id: profile.id, name: profile.name, has_api_key: !!profile.youtube_api_key,
          has_cookies: !!profile.cookie_path, is_default: profile.is_default, enabled: profile.enabled,
          notes: profile.notes,
        },
      });
    }

    case 'profile_list': {
      const profiles = listProfiles();
      return ok({
        total: profiles.length,
        profiles: profiles.map(p => ({
          id: p.id,
          name: p.name,
          has_api_key: !!p.youtube_api_key,
          has_cookies: !!p.cookie_path,
          is_default: p.is_default,
          enabled: p.enabled,
          last_used: p.last_used_at,
          notes: p.notes,
        })),
      });
    }

    case 'profile_remove': {
      if (!removeProfile(args.id)) return err(`Profile ${args.id} not found`);
      return ok({ success: true });
    }

    case 'profile_set_default': {
      if (!setDefaultProfile(args.id)) return err(`Profile ${args.id} not found — default unchanged`);
      return ok({ success: true, default_profile_id: args.id });
    }

    case 'profile_assign_channel': {
      const channel = findChannel(args.channel);
      if (!channel) return err(`Channel not found: ${args.channel}`);
      if (args.profile_id !== null && !getProfile(args.profile_id)) return err(`Profile ${args.profile_id} not found`);
      assignChannelProfile(channel.youtube_id, args.profile_id);
      return ok({ success: true, channel: channel.name, profile_id: args.profile_id });
    }

    // ----------- Google Drive -----------

    case 'drive_backup': {
      if (!googleAuthAvailable()) {
        return err('Google Service Account not configured. Set GOOGLE_SERVICE_ACCOUNT_KEY_FILE in .env (see .env.example)');
      }
      const result = await backupDatabase(args.folder_id);
      return ok({ success: true, ...result });
    }

    case 'drive_export_transcript': {
      if (!googleAuthAvailable()) {
        return err('Google Service Account not configured. Set GOOGLE_SERVICE_ACCOUNT_KEY_FILE in .env');
      }
      const result = await exportTranscriptToDrive(extractVideoId(args.video_id), args.folder_id);
      return ok({ success: true, ...result });
    }

    case 'drive_list': {
      if (!googleAuthAvailable()) {
        return err('Google Service Account not configured. Set GOOGLE_SERVICE_ACCOUNT_KEY_FILE in .env');
      }
      const files = await listDriveFiles(args.folder_id);
      return ok({ total: files.length, files });
    }

    // ----------- Google Sheets -----------

    case 'export_subscriptions_sheets': {
      if (!googleAuthAvailable()) {
        return err('Google Service Account not configured. Set GOOGLE_SERVICE_ACCOUNT_KEY_FILE in .env');
      }
      const vis = args.visibility === 'all' ? undefined : args.visibility;
      const result = await exportSubscriptionsToSheet({ visibility: vis, spreadsheetId: args.spreadsheet_id });
      return ok({ success: true, ...result });
    }

    case 'export_watch_later_sheets': {
      if (!googleAuthAvailable()) {
        return err('Google Service Account not configured. Set GOOGLE_SERVICE_ACCOUNT_KEY_FILE in .env');
      }
      const result = await exportWatchLaterToSheet({ status: args.status, spreadsheetId: args.spreadsheet_id });
      return ok({ success: true, ...result });
    }

    case 'export_stats_sheets': {
      if (!googleAuthAvailable()) {
        return err('Google Service Account not configured. Set GOOGLE_SERVICE_ACCOUNT_KEY_FILE in .env');
      }
      const result = await exportStatsToSheet({ days: args.days, spreadsheetId: args.spreadsheet_id });
      return ok({ success: true, ...result });
    }

    case 'sheets_list': {
      return ok({ exports: listSheetExports() });
    }

    // ----------- YouTube Music -----------

    case 'music_playlist_add': {
      const playlistId = extractPlaylistId(args.playlist);
      const info = await fetchPlaylistInfo(playlistId);
      if (!info) return err(`Playlist not found or not public: ${playlistId}`);

      info.source_url = args.playlist.startsWith('http') ? args.playlist : undefined;
      const dbId = addMusicPlaylist(info, args.visibility || 'private');
      const tracks = await fetchPlaylistTracks(playlistId);
      const { saved } = saveMusicTracks(dbId, tracks);

      return ok({
        success: true,
        playlist: info.title,
        playlist_id: playlistId,
        tracks_archived: saved,
      });
    }

    case 'music_playlist_list': {
      const vis = args.visibility === 'all' ? undefined : args.visibility;
      const playlists = getMusicPlaylists(vis);
      return ok({
        total: playlists.length,
        playlists: playlists.map((p: any) => ({
          playlist_id: p.playlist_id,
          title: p.title,
          track_count: p.track_count,
          visibility: p.visibility,
          last_synced: p.last_synced_at,
          url: `https://music.youtube.com/playlist?list=${p.playlist_id}`,
        })),
      });
    }

    case 'music_playlist_tracks': {
      const playlistId = extractPlaylistId(args.playlist);
      const pl = getMusicPlaylist(playlistId);
      if (!pl) return err(`Playlist not archived: ${playlistId}. Use music_playlist_add first.`);

      const tracks = getMusicTracks(pl.id, {
        artist: args.artist,
        includeUnavailable: args.include_unavailable,
      });
      return ok({
        playlist: pl.title,
        total: tracks.length,
        tracks: tracks.map((t: any) => ({
          position: t.position,
          title: t.title,
          artist: t.artist,
          duration_sec: t.duration_sec,
          available: !!t.is_available,
          url: `https://music.youtube.com/watch?v=${t.video_youtube_id}`,
        })),
      });
    }

    case 'music_playlist_sync': {
      const playlistId = extractPlaylistId(args.playlist);
      const pl = getMusicPlaylist(playlistId);
      if (!pl) return err(`Playlist not archived: ${playlistId}. Use music_playlist_add first.`);

      const tracks = await fetchPlaylistTracks(playlistId);
      const { saved, removed } = saveMusicTracks(pl.id, tracks);
      return ok({ success: true, playlist: pl.title, tracks_synced: saved, tracks_removed: removed });
    }

    case 'music_playlist_remove': {
      const playlistId = extractPlaylistId(args.playlist);
      const removed = removeMusicPlaylist(playlistId);
      if (!removed) return err(`Playlist not found: ${playlistId}`);
      return ok({ success: true, playlist_id: playlistId });
    }

    // ----------- Медіабібліотека -----------

    case 'library_export':
    case 'library_rebuild': {
      let channelYoutubeId: string | undefined;
      if (args.channel) {
        const channel = findChannel(args.channel);
        if (!channel) return err(`Channel not found: ${args.channel}`);
        channelYoutubeId = channel.youtube_id;
      }
      const result = await exportLibrary({
        channelYoutubeId,
        includeAudio: args.include_audio,
        rebuild: name === 'library_rebuild',
      });
      return ok({ success: result.errors.length === 0, ...result });
    }

    default:
      return err(`Unknown tool: ${name}`);
  }
}

// =============================================
// MCP Server
// =============================================
