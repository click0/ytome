/**
 * Планувальник: перша синхронізація через search.list, далі RSS, відкладені
 * стріми, фільтри, мініатюри, профілі, квота, журнал перевірок.
 * YouTube API та RSS підмінено, БД справжня.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach, onTestFinished } from 'vitest';
import { useTempStorage, initTestDb, cleanup, spendQuota } from './helpers/temp-db';

const net = vi.hoisted(() => ({
  getChannelVideos: vi.fn(),
  getVideosByIds: vi.fn(),
  downloadThumbnail: vi.fn(),
  fetchChannelFeed: vi.fn(),
}));

vi.mock('../src/youtube/api', () => ({
  getChannelVideos: net.getChannelVideos,
  getVideosByIds: net.getVideosByIds,
  downloadThumbnail: net.downloadThumbnail,
}));
vi.mock('../src/youtube/rss', () => ({ fetchChannelFeed: net.fetchChannelFeed }));

const { tmp } = useTempStorage('scheduler');

let s: typeof import('../src/scheduler/index');
let q: typeof import('../src/db/queries');
let quota: typeof import('../src/db/quota');
let init: Awaited<ReturnType<typeof initTestDb>>;

const video = (id: string, extra: Record<string, unknown> = {}) => ({
  youtube_id: id, channel_youtube_id: 'UCs', title: `T ${id}`, description: 'ok',
  published_at: '2026-10-01T00:00:00Z', type: 'video', thumbnail_url: `https://i/${id}.jpg`,
  live_status: 'none', ...extra,
});
const channel = (id: string) => q.getChannel(id);
const lastLog = () => init.getDb().prepare('SELECT * FROM check_log ORDER BY id DESC LIMIT 1').get() as any;

beforeAll(async () => {
  init = await initTestDb();
  s = await import('../src/scheduler/index');
  q = await import('../src/db/queries');
  quota = await import('../src/db/quota');
  q.addChannel({ youtube_id: 'UCs', name: 'Sched' } as any);
});

afterAll(() => cleanup(tmp, init.closeDb));

beforeEach(() => {
  for (const fn of Object.values(net)) fn.mockReset();
  net.downloadThumbnail.mockImplementation(async (id: string) => `/thumbs/${id}.jpg`);
});

describe('checkChannel', () => {
  it('first sync uses search.list, saves videos with thumbnails, defers live streams, applies filters', async () => {
    const { addFilterRule } = await import('../src/filters/index');
    const rule = addFilterRule({ type: 'blacklist', scope: 'description', value: 'casino' });
    net.getChannelVideos.mockResolvedValueOnce({ videos: [
      video('v1'), video('live1', { live_status: 'live' }), video('spam1', { description: 'Casino promo' }),
      video('nothumb', { thumbnail_url: undefined }),
    ] });

    expect(await s.checkChannel(channel('UCs'))).toBe(2);
    expect(net.getChannelVideos).toHaveBeenCalledWith('UCs', { publishedAfter: undefined, maxResults: 50, apiKey: undefined });
    expect(net.fetchChannelFeed).not.toHaveBeenCalled();
    expect(q.getKnownVideoIds(['v1', 'live1', 'spam1', 'nothumb'])).toEqual(new Set(['v1', 'nothumb']));
    expect(net.downloadThumbnail).toHaveBeenCalledTimes(1);
    expect((init.getDb().prepare("SELECT thumbnail_path FROM videos WHERE youtube_id = 'v1'").get() as any).thumbnail_path)
      .toBe('/thumbs/v1.jpg');
    expect(channel('UCs').last_checked_at).toBeTruthy();
    expect(lastLog()).toMatchObject({ new_videos: 2, status: 'ok' });

    const { removeFilterRule } = await import('../src/filters/index');
    removeFilterRule(rule.id);
  });

  it('INITIAL_FETCH_LIMIT pages through the first sync, but stops when quota or videos run out', async () => {
    process.env.INITIAL_FETCH_LIMIT = '120';
    onTestFinished(() => {
      delete process.env.INITIAL_FETCH_LIMIT;
      init.getDb().prepare("DELETE FROM videos WHERE youtube_id LIKE 'pg%'").run();
    });
    const fresh = { ...channel('UCs'), last_checked_at: null };
    const requested = () => net.getChannelVideos.mock.calls.map(([, o]) => [o.maxResults, o.pageToken]);

    net.getChannelVideos
      .mockResolvedValueOnce({ videos: [video('pg1')], nextPageToken: 'A' })
      .mockResolvedValueOnce({ videos: [video('pg2')], nextPageToken: 'B' })
      .mockResolvedValueOnce({ videos: [video('pg3')], nextPageToken: 'C' });
    expect(await s.checkChannel(fresh)).toBe(3);
    expect(requested()).toEqual([[50, undefined], [50, 'A'], [20, 'B']]);

    net.getChannelVideos.mockReset().mockResolvedValueOnce({ videos: [video('pg4')] });   // сторінок більше немає
    expect(await s.checkChannel(fresh)).toBe(1);
    expect(net.getChannelVideos).toHaveBeenCalledTimes(1);

    process.env.INITIAL_FETCH_LIMIT = '50 відео';                                         // не число → 50
    net.getChannelVideos.mockReset().mockResolvedValueOnce({ videos: [], nextPageToken: 'A' });
    await s.checkChannel(fresh);
    expect(requested()).toEqual([[50, undefined]]);
  });

  it('later syncs read the RSS feed and fetch details only for unknown ids', async () => {
    net.fetchChannelFeed.mockResolvedValueOnce([
      { video_id: 'v2' }, { video_id: 'v1' }, { video_id: 'live1' },
    ]);
    net.getVideosByIds.mockResolvedValueOnce([video('v2'), video('live1')]);

    expect(await s.checkChannel(channel('UCs'))).toBe(2);
    expect(net.getVideosByIds).toHaveBeenCalledWith(['v2', 'live1'], 'UCs', undefined);
    expect(net.getChannelVideos).not.toHaveBeenCalled();
  });

  it('falls back to search.list with publishedAfter = last check (UTC) when RSS fails', async () => {
    // Зсув часового поясу проявляється лише поза UTC — CI працює в UTC
    const tz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    onTestFinished(() => { process.env.TZ = tz; if (tz === undefined) delete process.env.TZ; });
    init.getDb().prepare("UPDATE channels SET last_checked_at = '2026-10-05 10:00:00' WHERE youtube_id = 'UCs'").run();
    net.fetchChannelFeed.mockRejectedValueOnce(new Error('404'));
    net.getChannelVideos.mockResolvedValueOnce({ videos: [] });

    expect(await s.checkChannel(channel('UCs'))).toBe(0);
    expect(net.getChannelVideos.mock.calls[0][1].publishedAfter).toBe('2026-10-05T10:00:00.000Z');
  });

  it('a feed that returns 404 (deleted channel) does not fall back to search.list every run', async () => {
    net.fetchChannelFeed.mockRejectedValueOnce(Object.assign(new Error('404'), { response: { status: 404 } }));
    expect(await s.checkChannel(channel('UCs'))).toBe(0);
    expect(net.getChannelVideos).not.toHaveBeenCalled();
    expect(lastLog()).toMatchObject({ status: 'error', error_message: expect.stringMatching(/404/) });
  });

  it('uses the channel profile API key', async () => {
    const { addProfile, assignChannelProfile, getProfile } = await import('../src/profiles/manager');
    const p = addProfile({ name: 'quota2', youtubeApiKey: 'KEY2' });
    assignChannelProfile('UCs', p.id);
    net.fetchChannelFeed.mockResolvedValueOnce([]);
    net.getVideosByIds.mockResolvedValueOnce([]);

    await s.checkChannel(channel('UCs'));
    expect(net.getVideosByIds).toHaveBeenCalledWith([], 'UCs', 'KEY2');
    expect(getProfile(p.id)!.last_used_at).toBeTruthy();
    assignChannelProfile('UCs', null);
  });

  it('logs quota and other errors instead of throwing', async () => {
    net.fetchChannelFeed.mockResolvedValueOnce([{ video_id: 'v9' }]);
    net.getVideosByIds.mockRejectedValueOnce(new Error('YouTube API quota exceeded for today'));
    expect(await s.checkChannel(channel('UCs'))).toBe(0);
    expect(lastLog()).toMatchObject({ status: 'quota_exceeded' });
    expect(net.getChannelVideos).not.toHaveBeenCalled(); // без дорогого фолбеку на search.list

    net.fetchChannelFeed.mockResolvedValueOnce([{ video_id: 'v9' }]);
    net.getVideosByIds.mockRejectedValueOnce(new Error('socket hang up'));
    await s.checkChannel(channel('UCs'));
    expect(lastLog()).toMatchObject({ status: 'error', error_message: 'socket hang up' });
  });
});

describe('checkAllChannels', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    init.getDb().exec('DELETE FROM quota_log;');
  });
  afterEach(() => vi.useRealTimers());

  async function runAll() {
    const p = s.checkAllChannels();
    await vi.runAllTimersAsync();
    await p;
  }

  it('checks every channel', async () => {
    q.addChannel({ youtube_id: 'UCnew', name: 'Fresh' } as any);
    net.fetchChannelFeed.mockResolvedValue([]);
    net.getVideosByIds.mockResolvedValue([]);
    net.getChannelVideos.mockResolvedValue({ videos: [] });
    await runAll();
    expect(net.fetchChannelFeed).toHaveBeenCalledWith('UCs');   // вже синхронізований → RSS
    expect(net.getChannelVideos.mock.calls.map(c => c[0])).toEqual(['UCnew']); // новий → search
  });

  it('skips the run at critical quota', async () => {
    await spendQuota({ units: 9600 });
    await runAll();
    expect(net.fetchChannelFeed).not.toHaveBeenCalled();
    expect(net.getChannelVideos).not.toHaveBeenCalled();
  });

  it('100 searches used up: new channels wait, the rest are still checked', async () => {
    q.addChannel({ youtube_id: 'UCa', name: 'A new one' } as any);      // обидва за абеткою перед UCs
    q.addChannel({ youtube_id: 'UCb', name: 'B new one' } as any);
    await spendQuota({ searches: 99 });
    net.fetchChannelFeed.mockResolvedValue([]);
    net.getVideosByIds.mockResolvedValue([]);
    net.getChannelVideos.mockImplementation(async () => { quota.trackQuota('search.list'); return { videos: [] }; });
    await runAll();
    expect(net.getChannelVideos.mock.calls.map(c => c[0])).toEqual(['UCa']);
    expect(net.fetchChannelFeed.mock.calls.map(c => c[0])).toContain('UCs');
    expect(channel('UCb').last_checked_at).toBeNull();                  // наступного дня — знову перша синхронізація
    init.getDb().exec("DELETE FROM check_log WHERE channel_id IN (SELECT id FROM channels WHERE youtube_id IN ('UCa', 'UCb')); DELETE FROM channels WHERE youtube_id IN ('UCa', 'UCb')");
  });

  it('stops when the shared quota runs out mid-run', async () => {
    q.addChannel({ youtube_id: 'UCz', name: 'Z' } as any);
    init.getDb().exec("UPDATE channels SET last_checked_at = CURRENT_TIMESTAMP");
    await spendQuota({ units: 9400 });
    net.fetchChannelFeed.mockImplementation(async () => { await spendQuota({ units: 600 }); return []; });
    net.getVideosByIds.mockResolvedValue([]);
    await runAll();
    expect(net.fetchChannelFeed).toHaveBeenCalledTimes(1);
    init.getDb().exec("DELETE FROM check_log WHERE channel_id IN (SELECT id FROM channels WHERE youtube_id = 'UCz'); DELETE FROM channels WHERE youtube_id = 'UCz'");
  });
});

describe('runAutoSummaries', () => {
  const summaryRows = () => (init.getDb().prepare('SELECT COUNT(*) AS n FROM summaries').get() as any).n;

  it('is off with AUTO_SUMMARY=false; otherwise processes the queue without throwing', async () => {
    const { setChannelAutoSummary } = await import('../src/summary/index');
    setChannelAutoSummary('UCs', true);

    process.env.AUTO_SUMMARY = 'false';
    await s.runAutoSummaries();
    expect(summaryRows()).toBe(0);

    delete process.env.AUTO_SUMMARY;
    await s.runAutoSummaries(); // транскрипт тут недоступний → відео лягають у повтор, не виняток
    expect(summaryRows()).toBeGreaterThan(0);
    expect(init.getDb().prepare("SELECT COUNT(*) AS n FROM summaries WHERE status = 'ok'").get()).toEqual({ n: 0 });
  });
});

describe('recheckShorts (videos archived before the three-minute rule)', () => {
  it('asks once per video, newest first, resumes after a failure and then never asks again', async () => {
    const { recheckShorts } = await import('../src/scheduler/recheck-shorts');
    const db = init.getDb();
    db.exec("DELETE FROM quota_log; DELETE FROM videos; DELETE FROM settings WHERE key = 'shorts_recheck_below'");
    const { id } = channel('UCs');
    const add = db.prepare("INSERT INTO videos (youtube_id, channel_id, title, published_at, duration_sec, type) VALUES (?, ?, 'T', '2026-01-01', ?, ?)");
    for (let i = 1; i <= 60; i++) add.run(`s${i}`, id, i === 60 ? 45 : 120, i === 60 ? 'short' : 'video');
    add.run('long', id, 900, 'video');
    add.run('unknown', id, null, 'video');

    const asked = () => net.getVideosByIds.mock.calls.map(([ids]) => ids);
    const typeOf = (vid: string) => (db.prepare('SELECT type FROM videos WHERE youtube_id = ?').get(vid) as any).type;
    // s60 виявився горизонтальним, решта — вертикальні; s59 видалено з YouTube
    net.getVideosByIds
      .mockImplementationOnce(async (ids: string[]) => ids.filter(x => x !== 's59').map(x => video(x, { type: x === 's60' ? 'video' : 'short' })))
      .mockRejectedValueOnce(new Error('network down'));
    expect(await recheckShorts()).toBe(49);
    expect(asked().map(a => [a.length, a[0], a.at(-1)])).toEqual([[50, 's60', 's11'], [10, 's10', 's1']]);
    expect([typeOf('s60'), typeOf('s59'), typeOf('s11'), typeOf('s10'), typeOf('long')]).toEqual(['video', 'video', 'short', 'video', 'video']);

    net.getVideosByIds.mockReset().mockImplementationOnce(async (ids: string[]) => ids.map(x => video(x, { type: 'short' })));
    expect(await recheckShorts()).toBe(10);
    expect(asked().map(a => a.length)).toEqual([10]);

    expect(await recheckShorts()).toBe(0);
    expect(net.getVideosByIds).toHaveBeenCalledTimes(1);
    db.exec('DELETE FROM videos');
  });

  it('waits when there is no quota left', async () => {
    const { recheckShorts } = await import('../src/scheduler/recheck-shorts');
    const db = init.getDb();
    db.exec("DELETE FROM settings WHERE key = 'shorts_recheck_below'");
    db.prepare("INSERT INTO videos (youtube_id, channel_id, title, published_at, duration_sec) VALUES ('q1', ?, 'T', '2026-01-01', 100)").run(channel('UCs').id);
    await spendQuota({ units: 10_000 });
    await recheckShorts();
    expect(net.getVideosByIds).not.toHaveBeenCalled();
    expect(db.prepare("SELECT 1 FROM settings WHERE key = 'shorts_recheck_below'").get()).toBeUndefined();
    db.exec('DELETE FROM videos; DELETE FROM quota_log');
  });
});
