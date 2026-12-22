import cron from 'node-cron';
import dotenv from 'dotenv';
import { getChannels, updateChannelChecked, upsertVideo, logCheck, updateThumbnailPath, getKnownVideoIds } from '../db/queries';
import { getChannelVideos, getVideosByIds, downloadThumbnail, type VideoInfo } from '../youtube/api';
import { fetchChannelFeed } from '../youtube/rss';
import { getVideoCacheStatus } from '../cache/resolver';
import { getQuotaStatus, canAfford } from '../db/quota';
import { filterVideos } from '../filters/index';
import { resolveProfileForChannel, markProfileUsed } from '../profiles/manager';
import { parseSqliteTime } from '../db/time';
import { safeErrorMessage } from '../redact';
import { ensureSchema } from '../db/schema';
import { withLease } from '../db/lease';
import { processSummaryQueue } from '../summary/index';
import { recheckShorts } from './recheck-shorts';
import { createLogger } from '../logger';
import { envInt } from '../env';

dotenv.config({ quiet: true });

const log = createLogger('scheduler');

const CHECK_INTERVAL = process.env.CHECK_INTERVAL || '0 */2 * * *';
const AUTO_THUMBNAILS = process.env.AUTO_DOWNLOAD_THUMBNAILS !== 'false';
// RSS-детекція: ~1 одиниця квоти на канал замість search.list (їх 100 на день)
const RSS_DETECTION = process.env.RSS_DETECTION !== 'false';

/**
 * RSS для вже синхронізованих каналів; search.list — для першої синхронізації
 * (фід дає лише ~15 останніх, а початковий бекфіл глибший).
 */
function usesRss(channel: any): boolean {
  return RSS_DETECTION && !!channel.last_checked_at;
}

async function detectNewVideos(
  channel: any,
  since: string | undefined,
  apiKey: string | undefined,
): Promise<{ videos: VideoInfo[]; via: 'rss' | 'search' }> {
  if (usesRss(channel)) {
    // Фолбек лише на збій самого фіду: помилка videos.list (квота, API) — не привід
    // витрачати ще й search.list
    let entries: Awaited<ReturnType<typeof fetchChannelFeed>> | null = null;
    try {
      entries = await fetchChannelFeed(channel.youtube_id);
    } catch (e: any) {
      // 404 — канал видалено чи заблоковано: search.list щоразу тут не допоможе
      if (e?.response?.status === 404) {
        throw new Error('channel feed returned 404 — the channel may be deleted or terminated');
      }
      log.warn({ channel: channel.name, error: safeErrorMessage(e) }, 'RSS failed — falling back to search.list');
    }
    if (entries) {
      const known = getKnownVideoIds(entries.map(e => e.video_id));
      const newIds = entries.map(e => e.video_id).filter(id => !known.has(id));
      return { videos: await getVideosByIds(newIds, channel.youtube_id, apiKey), via: 'rss' };
    }
  }
  // Перша синхронізація — до INITIAL_FETCH_LIMIT відео; кожні 50 — ще один search.list (їх 100 на день)
  const limit = channel.last_checked_at ? 50 : envInt('INITIAL_FETCH_LIMIT', 50, { max: 500 });
  const videos: VideoInfo[] = [];
  let pageToken: string | undefined;
  // Рахуємо запитані, а не отримані: через одне приховане відео не платимо за ще одну сторінку
  for (let left = limit; left > 0; left -= 50) {
    const page = await getChannelVideos(channel.youtube_id, {
      publishedAfter: since,
      maxResults: Math.min(50, left),
      apiKey,
      ...(pageToken ? { pageToken } : {}),
    });
    videos.push(...page.videos);
    pageToken = page.nextPageToken;
    if (!pageToken || !canAfford('search.list')) break;
  }
  return { videos, via: 'search' };
}

// =============================================
// Проверка одного канала
// =============================================

export async function checkChannel(channel: any): Promise<number> {
  log.info({ channel: channel.name, id: channel.youtube_id }, 'checking channel');

  const since = parseSqliteTime(channel.last_checked_at)?.toISOString();

  // Профіль каналу: власний API key = окрема квота
  const profile = resolveProfileForChannel(channel.youtube_id);
  if (profile) markProfileUsed(profile.id);

  try {
    const { videos: detected, via } = await detectNewVideos(
      channel, since, profile?.youtube_api_key ?? undefined,
    );

    // Стріми, що ще йдуть або заплановані, відкладаємо: тривалість невідома.
    // Вони лишаються у фіді й підхопляться RSS-перевіркою після завершення.
    const videos = detected.filter(v => !v.live_status || v.live_status === 'none');
    const deferred = detected.length - videos.length;
    if (deferred > 0) {
      log.info({ channel: channel.name, deferred }, 'live/upcoming streams deferred');
    }

    // Застосовуємо фільтри
    const { allowed, blocked } = filterVideos(videos);
    if (blocked.length > 0) {
      log.info({ channel: channel.name, filtered: blocked.length }, 'videos filtered out');
    }

    let newCount = 0;
    for (const video of allowed) {
      const videoDbId = upsertVideo(video, channel.id);
      newCount++;

      // Скачиваем thumbnail автоматически
      if (AUTO_THUMBNAILS && video.thumbnail_url) {
        const localPath = await downloadThumbnail(video.youtube_id, video.thumbnail_url);
        if (localPath) updateThumbnailPath(videoDbId, localPath);
      }
    }

    updateChannelChecked(channel.id);
    logCheck(channel.id, newCount, 'ok');

    log.info({ channel: channel.name, newVideos: newCount, via }, 'channel check complete');
    return newCount;

  } catch (err: any) {
    const isQuota = err?.message?.includes('quota');
    const message = safeErrorMessage(err);
    logCheck(channel.id, 0, isQuota ? 'quota_exceeded' : 'error', message);
    log.error({ channel: channel.name, error: message }, 'channel check failed');
    return 0;
  }
}

// =============================================
// Проверка всех каналов
// =============================================

export async function checkAllChannels(): Promise<void> {
  // Один запуск одночасно — і в межах процесу, і між планувальником та MCP-сервером
  const done = await withLease('channel-check', 2 * 3600, async () => { await checkAllChannelsLocked(); return true; });
  if (done === null) log.info('another channel check is still running — skipped');
}

async function checkAllChannelsLocked(): Promise<void> {
  const quota = getQuotaStatus();
  if (quota.critical) {
    log.warn({ used: quota.used, limit: quota.limit }, 'quota critical — skipping scheduled check');
    return;
  }
  if (quota.warning) {
    log.warn({ used: quota.used, limit: quota.limit, percent: quota.percent }, 'quota warning');
  }

  await recheckShorts();

  const channels = getChannels();
  log.info({
    totalChannels: channels.length, quotaRemaining: quota.remaining, searchesRemaining: quota.search.remaining,
  }, 'starting scheduled check');

  let totalNew = 0;
  let noSearchLeft = 0;
  for (const [i, channel] of channels.entries()) {
    if (!canAfford('videos.list')) {
      log.warn({ newVideosSoFar: totalNew }, 'quota exhausted mid-run — stopping');
      break;
    }
    // Пошук має окремий ліміт: без нього чекають лише нові канали, решта йде через RSS
    if (!usesRss(channel) && !canAfford('search.list')) { noSearchLeft++; continue; }

    const count = await checkChannel(channel);
    totalNew += count;

    // Пауза между каналами, чтобы не исчерпать квоту YouTube API
    if (i < channels.length - 1) await sleep(1000);
  }

  if (noSearchLeft) {
    log.warn({ channels: noSearchLeft, limit: quota.search.limit }, 'daily search.list limit reached — first sync postponed');
  }
  log.info({ totalNew }, 'scheduled check complete');
}

// =============================================
// Запуск планировщика
// =============================================

export function startScheduler(): void {
  ensureSchema();
  log.info({ interval: CHECK_INTERVAL }, 'scheduler started');

  cron.schedule(CHECK_INTERVAL, async () => {
    log.info('running scheduled check');
    await checkAllChannels();
    await runAutoSummaries();
  }, { noOverlap: true });

  // Первая проверка сразу при запуске
  checkAllChannels()
    .then(runAutoSummaries)
    .catch(e => log.error({ error: safeErrorMessage(e) }, 'initial check failed'));
}

/**
 * Підсумки нових відео з каналів з auto_summary. Квоту YouTube Data API не
 * витрачає (транскрипти йдуть не через неї), тож працює і при вичерпаній квоті.
 */
export async function runAutoSummaries(): Promise<void> {
  if (process.env.AUTO_SUMMARY === 'false') return;
  try {
    await processSummaryQueue();
  } catch (e: any) {
    log.error({ error: safeErrorMessage(e) }, 'summary queue failed');
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Запуск напрямую
if (require.main === module) {
  startScheduler();
}
