import { google, youtube_v3 } from 'googleapis';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import dotenv from 'dotenv';
import { trackQuota, assertQuota } from '../db/quota';
import { axiosProxyConfig, googleApiProxyConfig, selectProxy, buildAgent } from '../proxy/manager';
import { downloadSubtitles, parseSrt, srtToText } from './ytdlp';
import { parseChannelRef } from './ids';
import { parseIsoDuration } from './duration';
import { isShort } from './shorts';
import { decodeEntities } from '../text';
import { envInt } from '../env';
import { getTranscriptCached, transcriptMatchesLanguage } from '../cache/resolver';
import { createLogger } from '../logger';
import { safeErrorMessage } from '../redact';
import { classifyTranscriptFailure, TranscriptUnavailableError, type TranscriptDiagnostics } from './transcript-errors';
import { whisperProvider, transcribeWithWhisper } from './whisper';
import type { FetchParams, TranscriptConfig } from 'youtube-transcript-plus';

dotenv.config({ quiet: true });

const log = createLogger('youtube');

const API_TIMEOUT = envInt('YOUTUBE_API_TIMEOUT', 15_000);

// YouTube client без проксі
const youtube = google.youtube({
  version: 'v3',
  auth: process.env.YOUTUBE_API_KEY,
  timeout: API_TIMEOUT,
} as any);

/**
 * Повертає youtube-клієнт з або без проксі-агента.
 * apiKey — власний ключ профілю (ізоляція квоти); пусто = глобальний з .env
 */
export async function getYoutube(apiKey?: string) {
  const proxyOpts = await googleApiProxyConfig();
  if (!proxyOpts.agent && !apiKey) return youtube;
  return google.youtube({
    version: 'v3',
    auth: apiKey || process.env.YOUTUBE_API_KEY,
    timeout: API_TIMEOUT,
    // gaxios бере агент із верхнього рівня; fetchOptions.agent ігнорувався — запити йшли повз проксі
    ...(proxyOpts.agent ? { agent: proxyOpts.agent } : {}),
  } as any);
}

const STORAGE_PATH = process.env.STORAGE_PATH || './storage';

// =============================================
// Типы
// =============================================

export interface ChannelInfo {
  youtube_id: string;
  handle?: string;
  name: string;
  description?: string;
  thumbnail_url?: string;
  subscriber_count?: number;
  video_count?: number;
}

export interface VideoInfo {
  youtube_id: string;
  channel_youtube_id: string;
  title: string;
  description?: string;
  published_at: string;
  duration_sec?: number;
  type: 'video' | 'short';
  view_count?: number;
  like_count?: number;
  thumbnail_url?: string;
  tags?: string[];
  language?: string;
  live_status?: 'none' | 'upcoming' | 'live';   // стрім ще йде/заплановано
}

// =============================================
// Получение информации о канале
// =============================================

/**
 * Канал за ID, @handle чи посиланням. null — каналу немає; помилки API (квота, ключ, мережа)
 * кидаються далі, щоб не видаватись за «канал не знайдено».
 */
export async function getChannelInfo(channelIdOrHandle: string): Promise<ChannelInfo | null> {
  const yt = await getYoutube();
  assertQuota('channels.list');
  const params: youtube_v3.Params$Resource$Channels$List = {
    part: ['snippet', 'statistics'],
    maxResults: 1,
  };

  const ref = parseChannelRef(channelIdOrHandle);
  if ('id' in ref) params.id = [ref.id];
  else if ('username' in ref) params.forUsername = ref.username;
  else params.forHandle = ref.handle;

  let res;
  try {
    res = await yt.channels.list(params);
  } catch (err) {
    throw new Error(`YouTube API: ${safeErrorMessage(err)}`);
  }
  trackQuota('channels.list', channelIdOrHandle);
  const channel = res.data.items?.[0];
  if (!channel) return null;

  return {
    youtube_id:       channel.id!,
    handle:           channel.snippet?.customUrl ?? undefined,
    name:             channel.snippet?.title || 'Unknown',
    description:      channel.snippet?.description ?? undefined,
    thumbnail_url:    (channel.snippet?.thumbnails?.high?.url
                   || channel.snippet?.thumbnails?.default?.url) ?? undefined,
    subscriber_count: parseInt(channel.statistics?.subscriberCount || '0'),
    video_count:      parseInt(channel.statistics?.videoCount || '0'),
  };
}

// =============================================
// Відео каналу
// =============================================

/**
 * Останні завантаження каналу, від нових до старих. Шлях із документації: channels.list
 * називає плейлист завантажень, playlistItems.list віддає його — 1 од. квоти за 50 відео.
 * Не search.list: у того 100 викликів на день на всі канали разом.
 */
export async function getChannelUploads(
  channelId: string,
  limit: number,
  apiKey?: string,          // власний ключ профілю
): Promise<Array<{ video_id: string; published_at?: string }>> {
  const yt = await getYoutube(apiKey);

  assertQuota('channels.list');
  const channels = await yt.channels.list({ part: ['contentDetails'], id: [channelId] });
  trackQuota('channels.list', channelId);
  const channel = channels.data.items?.[0];
  if (!channel) throw new Error('channel not found on YouTube — it may be deleted or terminated');
  const playlistId = channel.contentDetails?.relatedPlaylists?.uploads;

  const uploads = new Map<string, { video_id: string; published_at?: string }>();
  let pageToken: string | undefined;
  // Рахуємо запитані, а не отримані: через одне приховане відео не просимо ще одну сторінку
  for (let left = limit; playlistId && left > 0; left -= 50) {
    assertQuota('playlistItems.list');
    const page = await yt.playlistItems.list({
      part: ['contentDetails'], playlistId, maxResults: Math.min(50, left), pageToken,
    }).catch((e: any) => {
      if (e?.response?.status === 404) return null;   // канал ще не має жодного відео
      throw e;
    });
    trackQuota('playlistItems.list', channelId);

    for (const { contentDetails: d } of page?.data.items ?? []) {
      if (d?.videoId) uploads.set(d.videoId, { video_id: d.videoId, published_at: d.videoPublishedAt ?? undefined });
    }
    pageToken = page?.data.nextPageToken ?? undefined;
    if (!pageToken) break;
  }
  return [...uploads.values()];
}

/**
 * Деталі відео за ID — videos.list, 1 одиниця квоти на 50 відео.
 * Порядок результату = порядок videoIds; зниклі/приватні відео відкидаються.
 */
export async function getVideosByIds(
  videoIds: string[],
  channelId: string,
  apiKey?: string,
): Promise<VideoInfo[]> {
  if (videoIds.length === 0) return [];
  const yt = await getYoutube(apiKey);
  const details = new Map<string, youtube_v3.Schema$Video>();

  for (let i = 0; i < videoIds.length; i += 50) {
    const batch = videoIds.slice(i, i + 50);
    assertQuota('videos.list');
    const res = await yt.videos.list({
      part: ['snippet', 'contentDetails', 'statistics', 'player'],
      id: batch,
      // З ними API віддає player.embedWidth/embedHeight — єдиний спосіб дізнатись
      // пропорції чужого відео. Вартість запиту та сама
      maxWidth: 720,
      maxHeight: 720,
    });
    trackQuota('videos.list', channelId);
    for (const v of res.data.items || []) if (v.id) details.set(v.id, v);
  }

  return videoIds.flatMap(vid => {
    const d = details.get(vid);
    if (!d) return [];
    const durationSec = parseIsoDuration(d.contentDetails?.duration);
    const short = isShort({
      durationSec,
      publishedAt: d.snippet?.publishedAt,
      width:  Number(d.player?.embedWidth) || undefined,
      height: Number(d.player?.embedHeight) || undefined,
      text: `${d.snippet?.title ?? ''} ${d.snippet?.description ?? ''}`,
    });
    const live = d.snippet?.liveBroadcastContent;

    return [{
      youtube_id:         vid,
      channel_youtube_id: channelId,
      title:              d.snippet?.title || 'Untitled',
      description:        d.snippet?.description ?? undefined,
      published_at:       d.snippet?.publishedAt || new Date().toISOString(),
      duration_sec:       durationSec ?? undefined,
      type:               short ? 'short' : 'video',
      view_count:         parseInt(d.statistics?.viewCount || '0'),
      like_count:         parseInt(d.statistics?.likeCount || '0'),
      thumbnail_url:      (d.snippet?.thumbnails?.high?.url
                        || d.snippet?.thumbnails?.default?.url) ?? undefined,
      tags:               d.snippet?.tags ?? undefined,
      language:           d.snippet?.defaultAudioLanguage ?? undefined,
      live_status:        live === 'live' || live === 'upcoming' ? live : 'none',
    } satisfies VideoInfo];
  });
}

// =============================================
// Транскрипция
// =============================================

/**
 * Offline-first: спочатку перевіряємо локальний кеш транскрипцій.
 * В мережу лізем тільки якщо кешу немає або forceRefresh=true.
 */
export async function fetchTranscriptOfflineFirst(
  videoId: string,
  lang?: string,
  forceRefresh = false,
  opts: TranscriptFetchOptions = {}
): Promise<TranscriptResult> {
  if (!forceRefresh) {
    const cached = getTranscriptCached(videoId, lang);
    // Кеш іншою мовою не видаємо за запитану — йдемо в мережу
    if (cached.data && transcriptMatchesLanguage(cached.data.language, lang)) {
      const segments = typeof cached.data.segments === 'string'
        ? JSON.parse(cached.data.segments)
        : cached.data.segments;
      return {
        text:     cached.data.text,
        segments: segments || [],
        language: cached.data.language,
        source:   `local:${cached.data.source}`,
      };
    }
  }
  return fetchTranscript(videoId, lang, opts);
}

export interface TranscriptFetchOptions {
  cookieHeader?: string;   // Cookie-заголовок профілю (для приватних/age-restricted відео)
  cookiePath?: string;     // шлях до cookies.txt (для yt-dlp fallback)
}

export interface TranscriptResult {
  text: string;
  segments: Array<{ start: number; dur: number; text: string }>;
  language: string;
  source: string;
}

/**
 * Транскрипт з YouTube; якщо не вийшло — yt-dlp.
 * Кидає TranscriptUnavailableError з причиною (блок IP, вхід, немає субтитрів…).
 */
export async function fetchTranscript(
  videoId: string,
  lang?: string,
  opts: TranscriptFetchOptions = {}
): Promise<TranscriptResult> {
  const diag: TranscriptDiagnostics = {};
  let primaryError: unknown;

  try {
    const { fetchTranscript: fetchYT } = await import('youtube-transcript-plus');
    const proxy = selectProxy();
    const agent = proxy ? await buildAgent(proxy) : undefined;

    // Бібліотека чекає від хуків Response-подібний об'єкт (ok/status/text/json).
    // Хуки додають проксі-агент і Cookie профілю та записують, що відповів YouTube.
    const request = async (p: FetchParams, record: (status: number, body: string) => void): Promise<Response> => {
      const res = await axios.request<string>({
        url: p.url,
        method: p.method || 'GET',
        data: p.body,
        headers: {
          ...(p.userAgent ? { 'User-Agent': p.userAgent } : {}),
          ...(p.lang ? { 'Accept-Language': p.lang } : {}),
          ...p.headers,
          ...(opts.cookieHeader ? { Cookie: opts.cookieHeader } : {}),
        },
        responseType: 'text',
        transformResponse: [(d: string) => d],
        validateStatus: () => true,
        timeout: 30_000,
        // timeout axios спрацьовує лише після підключення; проксі, що «мовчить» на
        // CONNECT, інакше тримав би запит вічно
        signal: AbortSignal.timeout(35_000),
        ...(agent ? { httpAgent: agent, httpsAgent: agent, proxy: false as const } : {}),
      });
      const body = typeof res.data === 'string' ? res.data : String(res.data ?? '');
      record(res.status, body);
      // Бібліотека читає з відповіді лише ok / status / text() / json()
      const response: Pick<Response, 'ok' | 'status' | 'text' | 'json'> = {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        text: async () => body,
        json: async () => JSON.parse(body),
      };
      return response as Response;
    };

    const config: TranscriptConfig = {
      lang: lang || undefined,
      videoFetch: p => request(p, (status, body) => {
        diag.videoPageStatus = status;
        diag.recaptcha = body.includes('class="g-recaptcha"');
      }),
      playerFetch: p => request(p, (status, body) => {
        diag.playerStatus = status;
        try { diag.playability = JSON.parse(body).playabilityStatus; } catch { /* не JSON */ }
      }),
      transcriptFetch: p => request(p, status => { diag.transcriptStatus = status; }),
    };
    const segments = await fetchYT(videoId, config);

    // YouTube екранує текст двічі ("don&amp;#39;t"), а бібліотека розекрановує один раз
    const clean = segments.map(s => ({ start: s.offset, dur: s.duration, text: decodeEntities(s.text) }));
    return {
      text: clean.map(s => s.text).join(' '),
      segments: clean,
      language: segments[0]?.lang || lang || 'auto',
      source:   'youtube-transcript-plus',
    };
  } catch (err) {
    primaryError = err;
    log.warn({ videoId, error: safeErrorMessage(err), playability: diag.playability?.status },
      'youtube-transcript-plus failed, trying yt-dlp fallback');
    try {
      const subs = await downloadSubtitles(videoId, lang, opts.cookiePath);
      const text = subs ? srtToText(subs.srt) : '';
      // Мова — та, яку справді завантажено: замість відсутньої може прийти англійська
      if (subs && text) return { text, segments: parseSrt(subs.srt), language: subs.language, source: 'yt-dlp' };
    } catch (e2) {
      log.error({ videoId, error: safeErrorMessage(e2) }, 'yt-dlp fallback also failed');
    }
    // Причина — з основної спроби: там видно відповідь плеєра YouTube
    const failure = classifyTranscriptFailure(videoId, primaryError, diag);

    // Субтитрів немає зовсім — розпізнаємо аудіо, якщо користувач це дозволив
    const provider = failure.reason === 'no_captions' ? whisperProvider() : null;
    if (provider) {
      try {
        return await transcribeWithWhisper(videoId, { provider, lang, cookiePath: opts.cookiePath });
      } catch (e3) {
        // 'error', а не 'no_captions': збій розпізнавання може минути — черга повторить
        throw new TranscriptUnavailableError(videoId, 'error',
          `${videoId}: субтитрів немає, а розпізнати аудіо (Whisper, ${provider}) не вдалось: ${(e3 as Error).message}`);
      }
    }
    throw failure;
  }
}

// =============================================
// Скачивание thumbnail
// =============================================

/**
 * Мініатюра відео/каналу в storage/thumbnails/<id>.jpg; null — не вдалось.
 * Пишеться в тимчасовий файл і перейменовується лише після повного завантаження:
 * обірване з'єднання не лишає «кешованого» обрізаного файла. Жорсткий дедлайн —
 * завислий проксі чи сервер не зупиняє планувальник.
 */
export async function downloadThumbnail(
  id: string,
  url: string
): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const dir = path.join(STORAGE_PATH, 'thumbnails');
  const filePath = path.join(dir, `${id}.jpg`);
  const tmpPath = `${filePath}.${process.pid}.part`;
  try {
    if (fs.existsSync(filePath)) return filePath;
    fs.mkdirSync(dir, { recursive: true });

    const res = await axios.get(url, {
      responseType: 'stream',
      timeout: 30_000,
      signal: AbortSignal.timeout(60_000),
      maxContentLength: 10 * 1024 * 1024,
      ...(await axiosProxyConfig()),
    });
    await pipeline(res.data, fs.createWriteStream(tmpPath));
    fs.renameSync(tmpPath, filePath);
    return filePath;
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    log.error({ id, error: safeErrorMessage(err) }, 'thumbnail download failed');
    return null;
  }
}
