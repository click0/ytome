/**
 * MCP-обробник handleTool() на тимчасовій БД: валідація, відповіді інструментів
 * і їхні побічні ефекти. Мережеві частини (YouTube API, коментарі, yt-dlp,
 * планувальник, YouTube Music, AI) підмінено.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { useTempStorage, initTestDb, seedChannel, seedVideo, cleanup, spendQuota } from './helpers/temp-db';

const m = vi.hoisted(() => ({
  getChannelInfo: vi.fn(),
  fetchTranscript: vi.fn(),
  fetchTranscriptOfflineFirst: vi.fn(),
  realOfflineFirst: undefined as any,
  fetchTopComments: vi.fn(),
  fetchChannelOwnerComments: vi.fn(),
  checkChannel: vi.fn(),
  checkAllChannels: vi.fn(),
  downloadVideo: vi.fn(),
  searchVideos: vi.fn(),
  fetchPlaylistInfo: vi.fn(),
  fetchPlaylistTracks: vi.fn(),
  checkAllProviders: vi.fn(),
  transcribeWithWhisper: vi.fn(),
}));

vi.mock('../src/youtube/api', async (orig) => {
  const real = await orig<typeof import('../src/youtube/api')>();
  m.realOfflineFirst = real.fetchTranscriptOfflineFirst;
  return {
  ...real,
  getChannelInfo: m.getChannelInfo,
  fetchTranscript: m.fetchTranscript,
  fetchTranscriptOfflineFirst: m.fetchTranscriptOfflineFirst,
  };
});
vi.mock('../src/youtube/comments', () => ({
  fetchTopComments: m.fetchTopComments,
  fetchChannelOwnerComments: m.fetchChannelOwnerComments,
}));
vi.mock('../src/scheduler/index', () => ({
  checkChannel: m.checkChannel,
  checkAllChannels: m.checkAllChannels,
}));
vi.mock('../src/youtube/ytdlp', async (orig) => ({
  ...(await orig<typeof import('../src/youtube/ytdlp')>()),
  downloadVideo: m.downloadVideo,
  searchVideos: m.searchVideos,
}));
vi.mock('../src/youtube/music', async (orig) => ({
  ...(await orig<typeof import('../src/youtube/music')>()),
  fetchPlaylistInfo: m.fetchPlaylistInfo,
  fetchPlaylistTracks: m.fetchPlaylistTracks,
}));
vi.mock('../src/ai/balancer', () => ({
  // JSON-запити — підсумки транскриптів, решта — текст
  ask: async (req: { json?: boolean }) => req.json
    ? { provider: 'mock:ai', text: JSON.stringify({
      tldr: 'TLDR', key_points: ['k1'], chapters: [{ time: '00:00', title: 'Start' }] }) }
    : { provider: 'mock:ai', text: 'summary' },
  askJSON: async () => null,
  getMode: () => process.env.BALANCER_MODE || 'priority',
  getRoutingInfo: () => ({ mode: 'priority', proxy: { status: 'off' }, routes: {} }),
  getAIUsageStats: () => [{ provider: 'groq', total_cost_usd: 0.0012344 }, { provider: 'claude', total_cost_usd: 0.002 }],
}));
vi.mock('../src/ai/providers', () => ({ checkAllProviders: m.checkAllProviders }));
vi.mock('../src/youtube/whisper', async (orig) => ({
  ...(await orig<typeof import('../src/youtube/whisper')>()),
  transcribeWithWhisper: m.transcribeWithWhisper,
}));

const { tmp, storage } = useTempStorage('handlers');
delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE;
delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY;

let h: typeof import('../src/mcp/handlers');
let TranscriptUnavailableError: typeof import('../src/youtube/transcript-errors').TranscriptUnavailableError;
let init: Awaited<ReturnType<typeof initTestDb>>;
let chId: number;

const day = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * day).toISOString();

/** Виклик інструмента: { error, data } — data розпарсено з JSON */
async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await h.handleTool(name, args);
  const text: string = res.content[0].text;
  return res.isError ? { error: text, data: undefined as any } : { error: undefined, data: JSON.parse(text) };
}

beforeAll(async () => {
  init = await initTestDb();
  h = await import('../src/mcp/handlers');
  ({ TranscriptUnavailableError } = await import('../src/youtube/transcript-errors'));

  const db = init.getDb();
  chId = seedChannel(db, { youtube_id: 'UCalpha', name: 'Alpha', handle: '@alpha', visibility: 'public' });
  const priv = seedChannel(db, { youtube_id: 'UCbeta', name: 'Beta' });
  seedVideo(db, chId, { youtube_id: 'vidAlpha001', title: 'Alpha one', published_at: ago(2), description: 'React tutorial' });
  seedVideo(db, chId, { youtube_id: 'vidAlpha002', title: 'Alpha short', published_at: ago(3), type: 'short' });
  seedVideo(db, priv, { youtube_id: 'vidBeta0001', title: 'Beta old', published_at: ago(20) });
});

afterAll(() => cleanup(tmp, init.closeDb));

beforeEach(() => {
  for (const fn of Object.values(m)) if (vi.isMockFunction(fn)) fn.mockReset();
  // за замовчуванням — справжній offline-first (кеш у БД); тести підмінюють за потреби
  m.fetchTranscriptOfflineFirst.mockImplementation((...a: any[]) => m.realOfflineFirst(...a));
});

describe('dispatch', () => {
  it('every tool has a unique name', () => {
    const names = h.TOOLS.map(t => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('rejects invalid input before running the tool', async () => {
    const r = await call('proxy_add', { url: 'not a url' });
    expect(r.error).toMatch(/Invalid proxy URL/);
  });

  it('unknown tool → error', async () => {
    expect((await call('no_such_tool')).error).toMatch(/Unknown tool|no_such_tool/);
  });
});

describe('subscriptions and feed', () => {
  it('subscribe stores the channel returned by the API', async () => {
    m.getChannelInfo.mockResolvedValueOnce({ youtube_id: 'UCnew', name: 'New', handle: '@new' });
    const r = await call('subscribe', { channel: '@new', visibility: 'public', notes: 'n' });
    expect(r.data).toMatchObject({ success: true, channel: 'New', visibility: 'public' });
    m.getChannelInfo.mockResolvedValueOnce(null);
    expect((await call('subscribe', { channel: '@ghost' })).error).toMatch(/Channel not found: @ghost/);
  });

  it('subscribing again keeps visibility and notes unless they are given, and reports the real ones', async () => {
    const again = (extra = {}) => {
      m.getChannelInfo.mockResolvedValueOnce({ youtube_id: 'UCnew', name: 'New', handle: '@new' });
      return call('subscribe', { channel: '@new', ...extra });
    };
    expect((await again()).data.visibility).toBe('public');
    expect(init.getDb().prepare("SELECT visibility, notes FROM channels WHERE youtube_id = 'UCnew'").get()).toEqual({ visibility: 'public', notes: 'n' });
    expect((await again({ visibility: 'private' })).data.visibility).toBe('private');
    expect((await again({ visibility: 'public' })).data.visibility).toBe('public');
  });

  it('unsubscribe: out of the list, feed and checks, but the archive stays; subscribe brings it back', async () => {
    const db = init.getDb();
    const id = seedChannel(db, { youtube_id: 'UCgone', name: 'Gone', handle: '@GoneChannel' });
    seedVideo(db, id, { youtube_id: 'vidGone0001', title: 'Kept', published_at: ago(1) });
    const listed = async () => (await call('list_subscriptions')).data.channels.some((c: any) => c.id === 'UCgone');
    const inFeed = async () => (await call('get_feed')).data.videos.some((v: any) => v.id === 'vidGone0001');
    expect([await listed(), await inFeed()]).toEqual([true, true]);

    // регістр handle не важливий
    expect((await call('unsubscribe', { channel: '@gonechannel' })).data).toMatchObject({ success: true, channel: 'Gone', videos_kept: 1 });
    expect([await listed(), await inFeed()]).toEqual([false, false]);
    expect((await call('cache_status', { video_id: 'vidGone0001' })).data.in_db).toBe(true);
    expect((await call('unsubscribe', { channel: '@GoneChannel' })).error).toMatch(/Not subscribed/);
    expect((await call('unsubscribe', { channel: '@nobody' })).error).toMatch(/Channel not found/);

    m.getChannelInfo.mockResolvedValueOnce({ youtube_id: 'UCgone', name: 'Gone', handle: '@GoneChannel' });
    db.prepare("UPDATE channels SET last_checked_at = '2026-01-01 00:00:00' WHERE id = ?").run(id);
    await call('subscribe', { channel: '@GoneChannel' });
    expect([await listed(), await inFeed()]).toEqual([true, true]);
    // пропущене за час перерви не вміститься в RSS (15 відео) — синхронізація з початку
    expect(db.prepare('SELECT last_checked_at FROM channels WHERE id = ?').get(id)).toEqual({ last_checked_at: null });
    db.prepare("DELETE FROM videos WHERE youtube_id = 'vidGone0001'").run();
    db.prepare("DELETE FROM channels WHERE youtube_id = 'UCgone'").run();
  });

  it('get_feed: any period, and a clear message for a wrong one', async () => {
    const total = async (since: string) => (await call('get_feed', { since })).data.total;
    expect([await total('36h'), await total('5d'), await total('1y')]).toEqual([0, 2, 3]);
    expect((await call('get_feed', { since: 'last week' })).error).toMatch(/ISO date .* or a period/);
    expect((await call('mark_seen', { video_id: 'nope0000000' })).error).toMatch(/not found in archive/);
  });

  it('list_subscriptions filters by visibility', async () => {
    expect((await call('list_subscriptions', { visibility: 'all' })).data.total).toBe(3);
    const pub = await call('list_subscriptions', { visibility: 'public' });
    expect(pub.data.channels.map((c: any) => c.id).sort()).toEqual(['UCalpha', 'UCnew']);
  });

  it('get_feed: since, type, visibility, unseen_only, has_transcript', async () => {
    const week = await call('get_feed', { since: '1w' });
    expect(week.data.videos.map((v: any) => v.id)).toEqual(['vidAlpha001', 'vidAlpha002']);
    expect(week.data.videos[0]).toMatchObject({ channel: 'Alpha', seen: false, has_transcript: false,
      url: 'https://youtube.com/watch?v=vidAlpha001' });

    expect((await call('get_feed', { since: '1m', type: 'short' })).data.total).toBe(1);
    expect((await call('get_feed', { since: '1m', visibility: 'private' })).data.videos.map((v: any) => v.id))
      .toEqual(['vidBeta0001']);
    expect((await call('get_feed', { since: '1d' })).data.total).toBe(0);
    expect((await call('get_feed')).data.total).toBe(2); // 7 днів за замовчуванням

    await call('mark_seen', { video_id: 'vidAlpha001' });
    expect((await call('get_feed', { since: '1w', unseen_only: true })).data.videos.map((v: any) => v.id))
      .toEqual(['vidAlpha002']);
  });
});

describe('transcripts', () => {
  it('get_transcript fetches, caches, then serves from the local cache', async () => {
    m.fetchTranscript.mockResolvedValueOnce({
      text: 'Hello world', segments: [{ start: 0, dur: 1, text: 'Hello world' }],
      language: 'en', source: 'youtube-transcript-plus',
    });
    const first = await call('get_transcript', { video_id: 'https://youtu.be/vidAlpha001' });
    expect(first.data).toMatchObject({ video_id: 'vidAlpha001', source: 'youtube', text: 'Hello world' });
    expect(m.fetchTranscript).toHaveBeenCalledWith('vidAlpha001', undefined, {});

    const second = await call('get_transcript', { video_id: 'vidAlpha001' });
    expect(second.data).toMatchObject({ source: '📦 local_cache', language: 'en', text: 'Hello world' });
    expect(second.data.segments).toEqual([{ start: 0, dur: 1, text: 'Hello world' }]);
    expect(m.fetchTranscript).toHaveBeenCalledTimes(1);
  });

  it('a transcript failure is reported with its reason; other errors propagate', async () => {
    m.fetchTranscript.mockRejectedValueOnce(new TranscriptUnavailableError('vidAlpha002', 'blocked', 'IP blocked'));
    expect((await call('get_transcript', { video_id: 'vidAlpha002' })).error).toMatch(/\[blocked\] IP blocked/);

    m.fetchTranscript.mockRejectedValueOnce(new Error('disk full'));
    await expect(h.handleTool('get_transcript', { video_id: 'vidAlpha002' })).rejects.toThrow('disk full');
  });

  it('export_transcript writes a .txt with title and channel from the archive', async () => {
    const r = await call('export_transcript', { video_id: 'vidAlpha001', timestamps: true });
    expect(r.data).toMatchObject({ success: true, video_id: 'vidAlpha001', timestamps: true });
    expect(r.data.path).toBe(path.resolve(storage, 'exports', 'transcripts', 'vidAlpha001.timed.txt'));
    expect(fs.readFileSync(r.data.path, 'utf-8'))
      .toBe('Alpha one\nAlpha\nhttps://youtube.com/watch?v=vidAlpha001\n\n[00:00] Hello world\n');
  });

  it('export_transcript refuses a language that is not an ISO code (file name stays inside exports)', async () => {
    expect((await call('export_transcript', { video_id: 'vidAlpha001', language: '../../evil' })).error).toMatch(/ISO code/);
  });

  it('analyze_transcript returns the cached text with an instruction', async () => {
    const r = await call('analyze_transcript', { video_id: 'vidAlpha001', task: 'key_points' });
    expect(r.data).toMatchObject({ task: 'key_points', transcript: 'Hello world', transcript_length: 11 });

    m.fetchTranscript.mockRejectedValueOnce(new TranscriptUnavailableError('vidBeta0001', 'no_captions', 'none'));
    expect((await call('analyze_transcript', { video_id: 'vidBeta0001' })).error).toMatch(/\[no_captions\]/);
  });
});

describe('watch later', () => {
  it('add / list / update / stats', async () => {
    expect((await call('watch_later_add', { video_id: 'nope0000000' })).error).toMatch(/not found in archive/);
    const add = await call('watch_later_add', { video_id: 'vidAlpha002', priority: 'high', tags: ['x'], remind_at: '2000-01-01' });
    expect(add.data.success).toBe(true);

    const list = await call('watch_later_list', {});
    expect(list.data.items).toEqual([expect.objectContaining({ video_id: 'vidAlpha002', priority: 'high', tags: ['x'] })]);
    expect((await call('watch_later_list', { overdue: true })).data.total).toBe(1);

    await call('watch_later_update', { id: add.data.watch_later_id, status: 'done', priority: 'low', note: 'seen' });
    expect((await call('watch_later_list', { status: 'done' })).data.items[0]).toMatchObject({ priority: 'low', note: 'seen' });
    expect((await call('watch_later_stats')).data).toMatchObject({ total: 1, done: 1, pending: 0 });
  });
});

describe('comments', () => {
  it('fetches from YouTube, saves, then serves from cache', async () => {
    m.fetchTopComments.mockResolvedValueOnce([{
      youtube_comment_id: 'c1', author_name: 'A', text: 'Nice', like_count: 3, reply_count: 1,
      replies: [{ youtube_comment_id: 'r1', author_name: 'B', text: 'Yes', like_count: 1, parent_id: 'c1' }],
    }]);
    const net = await call('get_comments', { video_id: 'vidAlpha001' });
    expect(net.data).toMatchObject({ source: 'youtube', total: 1 });
    expect(net.data.comments[0].replies).toEqual([{ author: 'B', owner: undefined, text: 'Yes', likes: 1 }]);

    const cached = await call('get_comments', { video_id: 'vidAlpha001' });
    expect(cached.data).toMatchObject({ source: '📦 local_cache', total: 2, stale: false });
    expect(m.fetchTopComments).toHaveBeenCalledTimes(1);
  });

  it('owner-only: answers with owner threads but caches all fetched comments', async () => {
    m.fetchTopComments.mockResolvedValueOnce([]);
    expect((await call('get_comments', { video_id: 'vidAlpha002', owner_only: true })).error).toMatch(/No comments available/);

    m.fetchTopComments.mockResolvedValueOnce([
      { youtube_comment_id: 'o1', author_name: 'Owner', text: 'pinned', like_count: 1, is_channel_owner: true, replies: [] },
      { youtube_comment_id: 'v1', author_name: 'Viewer', text: 'top', like_count: 50, is_channel_owner: false, replies: [] },
    ]);
    const owner = await call('get_comments', { video_id: 'vidAlpha002', owner_only: true });
    expect(m.fetchTopComments).toHaveBeenLastCalledWith('vidAlpha002', 100, true);
    expect(owner.data.comments.map((c: any) => c.id)).toEqual(['o1']);
    // наступний звичайний запит із кешу бачить і коментарі глядачів
    const plain = await call('get_comments', { video_id: 'vidAlpha002' });
    expect(plain.data.source).toBe('📦 local_cache');
    expect(plain.data.comments.map((c: any) => c.youtube_comment_id).sort()).toEqual(['o1', 'v1']);
  });
});

describe('cache_status', () => {
  it('single video with a summary, and batch', async () => {
    const one = await call('cache_status', { video_id: 'vidAlpha001' });
    expect(one.data).toMatchObject({ in_db: true, has_transcript: true, has_comments: true, fully_offline: true });
    expect(one.data.summary).toMatch(/офлайн/);

    const other = await call('cache_status', { video_id: 'vidBeta0001' });
    expect(other.data.summary).toMatch(/transcript, comments/);

    const batch = await call('cache_status', { video_ids: ['vidAlpha001', 'https://youtu.be/vidBeta0001'] });
    expect(batch.data.summary).toEqual({ total: 2, fully_offline: 1, need_sync: 1 });
  });
});

describe('export / import', () => {
  it('export_opml and export_json write files', async () => {
    const opml = await call('export_opml', { visibility: 'all' });
    expect(opml.data.channels_exported).toBe(3);
    expect(fs.readFileSync(opml.data.path, 'utf-8')).toContain('youtubeId="UCalpha"');
    const json = await call('export_json', {});
    expect(JSON.parse(fs.readFileSync(json.data.path, 'utf-8')).total_channels).toBe(3);
  });

  it('import_opml: extension check, missing file, imports via the API', async () => {
    expect((await call('import_opml', { file_path: path.join(tmp, 'x.txt') })).error).toMatch(/Only \.opml/);
    expect((await call('import_opml', { file_path: path.join(tmp, 'none.opml') })).error).toMatch(/File not found/);
    const dir = path.join(tmp, 'folder.opml');   // не файл: тека, FIFO, пристрій
    fs.mkdirSync(dir);
    expect((await call('import_opml', { file_path: dir })).error).toMatch(/Not a regular file/);

    const file = path.join(tmp, 'subs.opml');
    fs.writeFileSync(file, '<opml><body><outline text="Gamma" youtubeId="UCgamma" visibility="public"/>' +
      '<outline text="Broken" youtubeId="UCbroken"/></body></opml>');
    m.getChannelInfo.mockImplementation(async (id: string) => {
      if (id === 'UCbroken') throw new Error('api down');
      return { youtube_id: id, name: 'Gamma' };
    });
    expect((await call('import_opml', { file_path: file })).data).toEqual({
      success: false, found: 2, imported: 1, failed: 1, errors: [{ channel: 'Broken', error: 'api down' }],
    });
  });

  it('import_opml: folders become groups; an existing group is reused; include_groups: false skips them', async () => {
    m.getChannelInfo.mockImplementation(async (id: string) => ({ youtube_id: id, name: id }));
    const id = (n: number) => `UC${String(n).padStart(22, '0')}`;
    const feed = (n: number) => `<outline text="F${n}" xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=${id(n)}"/>`;
    const file = path.join(tmp, 'feedly.opml');
    // тека "1" — назва, а не ID групи
    fs.writeFileSync(file, `<opml><body><outline text="Tech">${feed(1)}${feed(2)}</outline>` +
      `<outline text="1" visibility="public">${feed(2)}</outline>${feed(3)}</body></opml>`);

    expect((await call('import_opml', { file_path: file, include_groups: false })).data).toEqual({ success: true, found: 3, imported: 3 });
    expect((await call('list_groups')).data.groups).toEqual([]);

    await call('create_group', { name: 'tech' });
    expect((await call('import_opml', { file_path: file })).data).toEqual({ success: true, found: 3, imported: 3, groups_created: ['1'] });
    const groups = (await call('list_groups')).data.groups.map((g: any) => [g.name, g.visibility, g.channels.map((c: any) => c.id)]);
    expect(groups).toEqual([['1', 'public', [id(2)]], ['tech', 'private', [id(1), id(2)]]]);

    for (const g of ['tech', '1']) await call('delete_group', { group: g });
    init.getDb().prepare("DELETE FROM channels WHERE youtube_id LIKE 'UC0000%'").run();
  });
});

describe('AI and evaluation', () => {
  it('ai_usage sums cost, ai_set_mode sets the env, ai_status optionally checks health', async () => {
    expect((await call('ai_usage', { days: 3 })).data.total_cost_usd).toBe(0.003234);
    await call('ai_set_mode', { mode: 'cost' });
    expect(process.env.BALANCER_MODE).toBe('cost');
    expect((await call('ai_status')).data).toMatchObject({ mode: 'cost' });
    m.checkAllProviders.mockResolvedValueOnce({ groq: true });
    expect((await call('ai_status', { check_health: true })).data.health).toEqual({ groq: true });
  });

  it('evaluate_video / evaluate_batch use archived metadata', async () => {
    expect((await call('evaluate_video', { video_id: 'nope0000000' })).error).toMatch(/not found in archive/);
    const r = await call('evaluate_video', { video_id: 'vidAlpha001' });
    expect(r.data).toMatchObject({ video_id: 'vidAlpha001', volatility: 'high' });

    expect((await call('evaluate_batch', { video_ids: ['nope0000000'] })).error).toMatch(/No matching videos/);
    const b = await call('evaluate_batch', { video_ids: ['vidAlpha001', 'vidBeta0001', 'nope0000000'] });
    expect(b.data.total).toBe(2);
  });
});

describe('download', () => {
  it('stores audio / video paths for archived videos', async () => {
    m.downloadVideo.mockResolvedValueOnce({ filePath: '/m/a.mp3', format: 'audio', fileSize: 3 * 1024 * 1024 });
    const a = await call('download', { video_id: 'vidAlpha001' });
    expect(a.data).toMatchObject({ file_path: '/m/a.mp3', file_size: '3.0 MB' });
    expect(m.downloadVideo.mock.calls[0][1]).toMatchObject({ format: 'audio', subtitles: false, lang: 'en' });

    m.downloadVideo.mockResolvedValueOnce({ filePath: '/m/v.mp4', format: 'video', fileSize: 1 });
    await call('download', { video_id: 'vidAlpha001', format: 'video' });
    const row: any = init.getDb().prepare("SELECT audio_path, video_path, is_archived FROM videos WHERE youtube_id = 'vidAlpha001'").get();
    expect(row).toEqual({ audio_path: '/m/a.mp3', video_path: '/m/v.mp4', is_archived: 1 });

    m.downloadVideo.mockResolvedValueOnce({ filePath: '/m/x.mp3', format: 'audio', fileSize: 1 });
    expect((await call('download', { video_id: 'notArchived' })).data.success).toBe(true);
  });
});

describe('proxies, filters, quota, groups', () => {
  it('proxy tools', async () => {
    const add = await call('proxy_add', { url: 'http://1.2.3.4:8080', label: 'p' });
    expect(add.data.proxy).toMatchObject({ protocol: 'http', label: 'p' });
    await call('proxy_set_mode', { mode: 'single' });
    const list = await call('proxy_list');
    expect(list.data).toMatchObject({ mode: 'single', total: 1 });
    expect(list.data.proxies[0]).toMatchObject({ host: '1.2.3.4', port: 8080, healthy: true });
    await call('proxy_remove', { id: add.data.proxy.id });
    await call('proxy_set_mode', { mode: 'disabled' });
    expect((await call('proxy_test')).data).toEqual({ total: 0, healthy: 0, results: [] });
  });

  it('proxy credentials never reach the chat', async () => {
    const add = await call('proxy_add', { url: 'http://user:s3cret@127.0.0.1:9' });
    expect(add.data.proxy.url).toBe('http://***@127.0.0.1:9');
    const test = await call('proxy_test');
    expect(test.data.results[0]).toMatchObject({ url: 'http://***@127.0.0.1:9', status: '❌ fail' });
    expect(JSON.stringify(add.data) + JSON.stringify(test.data)).not.toContain('s3cret');
    await call('proxy_remove', { id: add.data.proxy.id });
  });

  it('filter tools', async () => {
    const w = await call('filter_add', { type: 'whitelist', scope: 'channel', value: 'UCalpha' });
    await call('filter_add', { type: 'blacklist', scope: 'description', value: 'spam' });
    expect((await call('filter_list')).data).toMatchObject({ total: 2, whitelist: 1, blacklist: 1 });
    await call('filter_remove', { id: w.data.rule.id });
    expect((await call('filter_list', { type: 'whitelist' })).data.total).toBe(0);
    expect((await call('filter_clear', {})).data.cleared).toBe('all');
    expect((await call('filter_list')).data.total).toBe(0);
  });

  it('quota_status shows usage, bar and optional breakdown', async () => {
    await spendQuota({ units: 8500, searches: 96 });
    const r = await call('quota_status', { breakdown: true, history_days: 3 });
    expect(r.data.today).toMatchObject({ used: 8500, percent: '85%', status: '🟡 увага' });
    expect(r.data.today.bar).toMatch(/^🟡 \[█{17}░{3}\] 85%$/);
    expect(r.data.today.search).toMatchObject({ used: 96, remaining: 4, limit: 100, percent: '96%', status: '🔴 критично' });
    expect(r.data.history).toEqual([{ date: r.data.today.date, total_used: 8500, percent: 85, searches: 96 }]);
    expect(r.data.breakdown_today).toEqual([
      { operation: 'videos.list', calls: 1, total_units: 8500 }, { operation: 'search.list', calls: 96, total_units: 96 },
    ]);
    expect(r.data.costs_reference['search.list']).toBe(1);
    expect((await call('quota_status')).data.breakdown_today).toBeUndefined();
  });

  it('groups: create, fill, filter by group, delete', async () => {
    const db = init.getDb();
    const id = seedChannel(db, { youtube_id: 'UCgrp', name: 'Grouped', handle: '@grouped' });
    seedVideo(db, id, { youtube_id: 'vidGrp00001', title: 'In group', published_at: ago(0.5) });

    const g = await call('create_group', { name: 'Новини', visibility: 'public' });
    expect(g.data).toMatchObject({ success: true, name: 'Новини' });
    expect((await call('create_group', { name: ' новини ' })).error).toMatch(/already exists: Новини/);

    // назва в будь-якому регістрі або ID — рядком чи числом
    expect((await call('add_to_group', { group: 'НОВИНИ', channels: ['@Grouped', 'https://youtube.com/@alpha', '@nobody'] })).data).toEqual({
      success: false, group: 'Новини', added: ['Grouped', 'Alpha'], not_in_subscriptions: ['@nobody'], total: 2,
    });
    expect((await call('add_to_group', { group: g.data.group_id, channels: ['@grouped'] })).data)
      .toEqual({ success: true, group: 'Новини', added: [], already_in_group: ['Grouped'], total: 2 });
    expect((await call('add_to_group', { group: 'Новини', channels: ['@nobody'] })).error).toMatch(/Not in subscriptions: @nobody/);
    expect((await call('add_to_group', { group: 'Спорт', channels: ['@alpha'] })).error).toMatch(/Group not found: Спорт\. Existing groups: Новини/);

    expect((await call('list_groups')).data.groups).toEqual([
      expect.objectContaining({ name: 'Новини', total: 2, channels: [expect.objectContaining({ id: 'UCalpha' }), { id: 'UCgrp', name: 'Grouped', handle: '@grouped' }] }),
    ]);
    const group = String(g.data.group_id);
    expect((await call('list_subscriptions', { group })).data.channels.map((c: any) => c.id)).toEqual(['UCalpha', 'UCgrp']);
    expect((await call('list_subscriptions', { group, visibility: 'private' })).data.channels.every((c: any) => c.visibility === 'private')).toBe(true);
    expect((await call('list_subscriptions', { group: 'Спорт' })).error).toMatch(/Group not found/);

    await call('remove_from_group', { group, channels: ['UCalpha'] });
    expect((await call('get_feed', { since: '1y', group })).data.videos.map((v: any) => v.id)).toEqual(['vidGrp00001']);
    const d = (await call('digest', { since: '1y', group })).data;
    expect(d).toMatchObject({ videos: 1, channels: 1, path: expect.stringMatching(/-group-\d+\.md$/) });
    expect(d.markdown).toMatch(/^# Дайджест .* — Новини/);
    expect((await call('get_feed', { group: 'Спорт' })).error).toMatch(/Group not found/);
    expect((await call('digest', { group: 'Спорт' })).error).toMatch(/Group not found/);

    // відписаного в групі не видно, повторна підписка повертає його на місце
    await call('unsubscribe', { channel: '@grouped' });
    expect((await call('list_groups')).data.groups[0].total).toBe(0);
    expect((await call('add_to_group', { group, channels: ['@grouped'] })).error).toMatch(/Not in subscriptions/);
    m.getChannelInfo.mockResolvedValueOnce({ youtube_id: 'UCgrp', name: 'Grouped', handle: '@grouped' });
    await call('subscribe', { channel: '@grouped' });

    expect((await call('delete_group', { group })).data).toEqual({ success: true, group: 'Новини', channels_kept: 1 });
    expect((await call('list_groups')).data.groups).toEqual([]);
    expect((await call('delete_group', { group })).error).toMatch(/There are no groups yet/);
    expect((await call('list_subscriptions')).data.channels.map((c: any) => c.id)).toContain('UCgrp');
    db.prepare("DELETE FROM videos WHERE youtube_id = 'vidGrp00001'").run();
    db.prepare("DELETE FROM channels WHERE youtube_id = 'UCgrp'").run();
  });

  it('sync: one channel by id or handle, unknown channel, all channels', async () => {
    m.checkChannel.mockResolvedValue(4);
    expect((await call('sync', { channel: '@alpha' })).data).toEqual({ success: true, channel: 'Alpha', new_videos: 4 });
    expect((await call('sync', { channel: 'UCbeta' })).data.channel).toBe('Beta');
    expect((await call('sync', { channel: '@nobody' })).error).toMatch(/Channel not found/);
    expect((await call('sync')).data.message).toMatch(/All channels/);
    expect(m.checkAllChannels).toHaveBeenCalledOnce();
  });
});

describe('profiles', () => {
  it('add / list / default / assign / remove; cookies reach the transcript fetcher', async () => {
    const cookies = path.join(tmp, 'cookies.txt');
    const future = Math.floor(Date.now() / 1000) + 86400;
    fs.writeFileSync(cookies, `.youtube.com\tTRUE\t/\tTRUE\t${future}\tSID\tsecret\n`);

    const p = await call('profile_add', { name: 'home', cookie_path: cookies, youtube_api_key: 'K' });
    expect(p.data.profile).toMatchObject({ name: 'home', has_api_key: true, has_cookies: true });
    expect(JSON.stringify(p.data)).not.toContain('"K"');   // сам ключ не повертається
    const list = await call('profile_list');
    expect(list.data.profiles[0]).toMatchObject({ name: 'home', has_api_key: true, has_cookies: true, is_default: false });
    expect(JSON.stringify(list.data)).not.toContain('"K"'); // ключ не показуємо

    await call('profile_set_default', { id: p.data.profile.id });
    expect((await call('profile_list')).data.profiles[0].is_default).toBe(true);

    expect((await call('profile_assign_channel', { channel: '@nobody', profile_id: 1 })).error).toMatch(/Channel not found/);
    expect((await call('profile_assign_channel', { channel: '@alpha', profile_id: p.data.profile.id })).data.channel).toBe('Alpha');

    m.fetchTranscript.mockResolvedValueOnce({ text: 't', segments: [], language: 'en', source: 'x' });
    await call('get_transcript', { video_id: 'vidAlpha002', force_refresh: true });
    expect(m.fetchTranscript.mock.calls[0][2]).toEqual({ cookieHeader: 'SID=secret', cookiePath: cookies });

    await call('profile_remove', { id: p.data.profile.id });
    expect((await call('profile_list')).data.total).toBe(0);
  });
});

describe('Google services without credentials', () => {
  it.each([
    ['drive_backup', {}], ['drive_export_transcript', { video_id: 'vidAlpha001' }], ['drive_list', {}],
    ['export_subscriptions_sheets', {}], ['export_watch_later_sheets', {}], ['export_stats_sheets', {}],
  ])('%s explains how to configure the service account', async (tool, args) => {
    expect((await call(tool, args)).error).toMatch(/Google Service Account not configured/);
  });

  it('sheets_list works offline', async () => {
    expect((await call('sheets_list')).data).toEqual({ exports: [] });
  });
});

describe('YouTube Music', () => {
  it('add / list / tracks / sync / remove', async () => {
    m.fetchPlaylistInfo.mockResolvedValueOnce(null);
    expect((await call('music_playlist_add', { playlist: 'PLnone' })).error).toMatch(/not found or not public/);

    m.fetchPlaylistInfo.mockResolvedValueOnce({ playlist_id: 'PLmix', title: 'Mix' });
    m.fetchPlaylistTracks.mockResolvedValueOnce([
      { video_youtube_id: 't1', position: 1, title: 'One', artist: 'Band' },
      { video_youtube_id: 't2', position: 2, title: 'Two', artist: 'Solo' },
    ]);
    const add = await call('music_playlist_add', { playlist: 'https://music.youtube.com/playlist?list=PLmix' });
    expect(add.data).toEqual({ success: true, playlist: 'Mix', playlist_id: 'PLmix', tracks_archived: 2 });

    expect((await call('music_playlist_list', { visibility: 'all' })).data.playlists[0])
      .toMatchObject({ playlist_id: 'PLmix', url: 'https://music.youtube.com/playlist?list=PLmix' });
    expect((await call('music_playlist_tracks', { playlist: 'PLmix', artist: 'band' })).data.tracks.map((t: any) => t.title))
      .toEqual(['One']);
    expect((await call('music_playlist_tracks', { playlist: 'PLother' })).error).toMatch(/not archived/);

    m.fetchPlaylistTracks.mockResolvedValueOnce([{ video_youtube_id: 't2', position: 1, title: 'Two' }]);
    expect((await call('music_playlist_sync', { playlist: 'PLmix' })).data)
      .toMatchObject({ tracks_synced: 1, tracks_removed: 1 });
    expect((await call('music_playlist_sync', { playlist: 'PLother' })).error).toMatch(/not archived/);

    expect((await call('music_playlist_remove', { playlist: 'PLmix' })).data.success).toBe(true);
    expect((await call('music_playlist_remove', { playlist: 'PLmix' })).error).toMatch(/not found/);
  });
});

describe('media library', () => {
  it('unknown channel → error; rebuild requires confirm', async () => {
    expect((await call('library_export', { channel: '@nobody' })).error).toMatch(/Channel not found/);
    expect((await call('library_rebuild', {})).error).toMatch(/confirm/);
  });
});

describe('AI summaries', () => {
  it('summarize_video: chapters with links, then from the archive; feed shows the TL;DR', async () => {
    m.fetchTranscriptOfflineFirst.mockResolvedValueOnce({
      text: 'Hello world', segments: [{ start: 0, dur: 1, text: 'Hello world' }], language: 'en', source: 'local:youtube' });
    const r = await call('summarize_video', { video_id: 'https://youtu.be/vidAlpha001', language: 'en' });
    expect(r.data).toMatchObject({
      video_id: 'vidAlpha001', cached: false, saved: true, language: 'en', provider: 'mock:ai',
      tldr: 'TLDR', key_points: ['k1'],
      chapters: [{ time: '00:00', title: 'Start', url: 'https://youtube.com/watch?v=vidAlpha001&t=0s' }],
    });
    expect(r.data.text).toBe('TLDR\n\n• k1\n\n[00:00] Start');
    expect((await call('summarize_video', { video_id: 'vidAlpha001', language: 'en' })).data.cached).toBe(true);

    const feed = await call('get_feed', { since: '1w' });
    expect(feed.data.videos.find((v: any) => v.id === 'vidAlpha001').tldr).toBe('TLDR');
    expect(feed.data.videos.find((v: any) => v.id === 'vidAlpha002').tldr).toBeNull();
  });

  it('summarize_video: transcript problems come back with the reason; bad language rejected', async () => {
    m.fetchTranscriptOfflineFirst.mockRejectedValueOnce(new TranscriptUnavailableError('vidBeta0001', 'blocked', 'IP blocked'));
    expect((await call('summarize_video', { video_id: 'vidBeta0001' })).error).toMatch(/\[blocked\] IP blocked/);
    expect((await call('summarize_video', { video_id: 'vidBeta0001', language: '../x' })).error).toMatch(/ISO code/);
  });

  it('summary_auto / summary_run / digest', async () => {
    expect((await call('summary_auto', { channel: '@nobody', enabled: true })).error).toMatch(/Channel not found/);
    // у Beta одне відео без підсумку; у Alpha — shorts і вже підсумоване
    const on = await call('summary_auto', { channel: 'UCbeta', enabled: true });
    expect(on.data).toMatchObject({ success: true, channel: 'Beta', auto_summary: true, pending: 1 });

    m.fetchTranscriptOfflineFirst.mockResolvedValue({ text: 'Short', segments: [], language: 'en', source: 'x' });
    expect((await call('summary_run', { limit: 5 })).data).toEqual({ processed: 1, summarized: 1, retry: 0, skipped: 0 });
    expect((await call('summary_auto', { channel: 'UCbeta', enabled: false })).data.pending).toBeUndefined();

    const d = await call('digest', { since: '1m' });
    expect(d.data).toMatchObject({ channels: 2, videos: 3, without_summary: 1 });
    expect(d.data.markdown).toContain('TLDR');
    expect(fs.existsSync(d.data.path)).toBe(true);
    expect((await call('digest', { channel: '@nobody' })).error).toMatch(/Channel not found/);
    expect((await call('digest', { channel: '@alpha' })).data.videos).toBe(0); // за 1 день — нічого
  });
});

describe('transcribe_audio', () => {
  it('needs a Whisper key; otherwise transcribes, stores as source=whisper and returns the text', async () => {
    delete process.env.GROQ_API_KEY; delete process.env.OPENAI_API_KEY;
    expect((await call('transcribe_audio', { video_id: 'vidBeta0001' })).error).toMatch(/GROQ_API_KEY/);
    expect((await call('transcribe_audio', { video_id: 'vidBeta0001', provider: 'openai' })).error).toMatch(/OPENAI_API_KEY in \.env/);

    process.env.GROQ_API_KEY = 'gsk';
    m.transcribeWithWhisper.mockResolvedValueOnce({
      text: 'Spoken words', segments: [{ start: 0, dur: 2, text: 'Spoken words' }], language: 'en', source: 'whisper:groq',
    });
    const r = await call('transcribe_audio', { video_id: 'https://youtu.be/vidBeta0001', language: 'en' });
    expect(r.data).toMatchObject({ video_id: 'vidBeta0001', provider: 'groq', saved: true, segments: 1, text: 'Spoken words' });
    expect(m.transcribeWithWhisper.mock.calls[0]).toEqual(['vidBeta0001', { provider: 'groq', lang: 'en', cookiePath: undefined }]);
    const row: any = init.getDb().prepare(`
      SELECT t.source, t.language FROM transcripts t JOIN videos v ON v.id = t.video_id WHERE v.youtube_id = 'vidBeta0001'
    `).get();
    expect(row).toEqual({ source: 'whisper', language: 'en' });

    m.transcribeWithWhisper.mockRejectedValueOnce(new Error('ffmpeg не знайдено'));
    expect((await call('transcribe_audio', { video_id: 'outside0001' })).error).toMatch(/ffmpeg/);
    delete process.env.GROQ_API_KEY;
  });
});

describe('search_videos', () => {
  it('returns results with the in-archive flag and zero quota', async () => {
    m.searchVideos.mockResolvedValueOnce([
      { youtube_id: 'vidAlpha001', title: 'Alpha one', url: 'https://youtube.com/watch?v=vidAlpha001' },
      { youtube_id: 'newVideo001', title: 'New', url: 'https://youtube.com/watch?v=newVideo001' },
    ]);
    const r = await call('search_videos', { query: 'alpha', limit: 2 });
    expect(m.searchVideos).toHaveBeenCalledWith('alpha', { limit: 2 });
    expect(r.data).toMatchObject({ total: 2, quota_used: 0 });
    expect(r.data.results.map((x: any) => [x.youtube_id, x.in_archive])).toEqual([['vidAlpha001', true], ['newVideo001', false]]);

    expect((await call('search_videos', { query: '   ' })).error).toMatch(/query is required/);
    m.searchVideos.mockRejectedValueOnce(new Error('yt-dlp not found'));
    expect((await call('search_videos', { query: 'x' })).error).toMatch(/yt-dlp not found/);
  });
});

describe('input validation', () => {
  it('video_id must be a real 11-character ID or a video URL — no playlist smuggling', async () => {
    for (const bad of ['&list=UUabcdefghijklmnopqrstuv', 'abc', 'vidAlpha001&list=UU1', '../../etc/passwd']) {
      const r = await call('download', { video_id: bad });
      expect(r.error).toMatch(/11-character YouTube video ID/);
    }
    expect(m.downloadVideo).not.toHaveBeenCalled();
    for (const ok of ['https://www.youtube.com/watch?v=vidAlpha001&list=UU1', 'https://youtube.com/shorts/vidAlpha001',
      'https://youtu.be/vidAlpha001?t=3']) {
      m.downloadVideo.mockResolvedValueOnce({ filePath: '/m/x.mp3', format: 'audio', fileSize: 1 });
      expect((await call('download', { video_id: ok })).data.video_id).toBe('vidAlpha001');
    }
  });

  it('language codes are ISO only (they reach file names and yt-dlp patterns)', async () => {
    for (const tool of ['get_transcript', 'export_transcript']) {
      expect((await call(tool, { video_id: 'vidAlpha001', language: 'en/../../x' })).error).toMatch(/ISO code/);
      expect((await call(tool, { video_id: 'vidAlpha001', language: '.*' })).error).toMatch(/ISO code/);
    }
    expect((await call('download', { video_id: 'vidAlpha001', lang: 'all' })).error).toMatch(/ISO code/);
  });

  it('evaluate_batch is capped and de-duplicated', async () => {
    const many = Array.from({ length: 51 }, () => 'vidAlpha001');
    expect((await call('evaluate_batch', { video_ids: many })).error).toMatch(/at most 50/);
    const r = await call('evaluate_batch', { video_ids: ['vidAlpha001', 'https://youtu.be/vidAlpha001', 'vidAlpha001'] });
    expect(r.data.total).toBe(1);
  });
});

describe('not-found and argument errors', () => {
  it('removing or updating something that does not exist is an error, not "success"', async () => {
    expect((await call('proxy_remove', { id: 9999 })).error).toMatch(/not found/);
    expect((await call('filter_remove', { id: 9999 })).error).toMatch(/not found/);
    expect((await call('profile_remove', { id: 9999 })).error).toMatch(/not found/);
    expect((await call('profile_set_default', { id: 9999 })).error).toMatch(/not found/);
    expect((await call('watch_later_update', { id: 9999, status: 'done' })).error).toMatch(/not found/);
    expect((await call('cache_status', {})).error).toMatch(/video_id or video_ids/);
  });

  it('re-adding a profile without a key keeps the stored key', async () => {
    await call('profile_add', { name: 'keep', youtube_api_key: 'K1' });
    await call('profile_add', { name: 'keep', notes: 'n' });
    const row: any = init.getDb().prepare("SELECT youtube_api_key, notes FROM profiles WHERE name = 'keep'").get();
    expect(row).toEqual({ youtube_api_key: 'K1', notes: 'n' });
  });
});
