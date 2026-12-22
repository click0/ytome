/**
 * Клієнт YouTube Data API (канали, відео, квота), коментарі, YouTube Music,
 * RSS і мініатюри — googleapis та axios підмінено, БД справжня (квота, проксі).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { useTempStorage, initTestDb, cleanup, spendQuota } from './helpers/temp-db';

const yt = vi.hoisted(() => {
  const client = {
    channels: { list: vi.fn() },
    videos: { list: vi.fn() },
    commentThreads: { list: vi.fn() },
    playlists: { list: vi.fn() },
    playlistItems: { list: vi.fn() },
  };
  return { client, youtube: vi.fn(() => client), axiosGet: vi.fn() };
});

vi.mock('googleapis', () => ({ google: { youtube: yt.youtube } }));
vi.mock('axios', () => ({ default: { get: yt.axiosGet, request: vi.fn() } }));

const { tmp, storage } = useTempStorage('ytclient');

let api: typeof import('../src/youtube/api');
let comments: typeof import('../src/youtube/comments');
let music: typeof import('../src/youtube/music');
let rss: typeof import('../src/youtube/rss');
let quota: typeof import('../src/db/quota');
let px: typeof import('../src/proxy/manager');
let init: Awaited<ReturnType<typeof initTestDb>>;

beforeAll(async () => {
  init = await initTestDb();
  api = await import('../src/youtube/api');
  comments = await import('../src/youtube/comments');
  music = await import('../src/youtube/music');
  rss = await import('../src/youtube/rss');
  quota = await import('../src/db/quota');
  px = await import('../src/proxy/manager');
});

afterAll(() => cleanup(tmp, init.closeDb));

beforeEach(() => {
  for (const group of Object.values(yt.client)) group.list.mockReset();
  yt.youtube.mockClear();
  yt.axiosGet.mockReset();
  init.getDb().exec('DELETE FROM quota_log;');
});

const used = () => quota.getQuotaBreakdown().reduce((acc, r) => ({ ...acc, [r.operation]: r.total_units }), {});

const apiVideo = (id: string, extra: Record<string, any> = {}) => ({
  id,
  snippet: {
    title: `T ${id}`, description: 'd', publishedAt: '2026-10-01T00:00:00Z',
    thumbnails: { high: { url: `https://i/${id}.jpg` } }, tags: ['x'], defaultAudioLanguage: 'uk',
    liveBroadcastContent: 'none', ...extra.snippet,
  },
  contentDetails: { duration: 'PT1H2M3S', ...extra.contentDetails },
  statistics: { viewCount: '10', likeCount: '2', ...extra.statistics },
});

describe('getYoutube', () => {
  it('reuses the shared client; a profile key or proxy gets its own client', async () => {
    const base = yt.youtube.mock.calls.length;
    await api.getYoutube();
    expect(yt.youtube.mock.calls.length).toBe(base);

    await api.getYoutube('PROFILE_KEY');
    expect(yt.youtube.mock.calls.at(-1)![0]).toMatchObject({ version: 'v3', auth: 'PROFILE_KEY' });

    const p = px.addProxy({ url: 'http://10.0.0.1:3128' });
    px.setProxyMode('single');
    await api.getYoutube();
    // gaxios читає агент із верхнього рівня (fetchOptions.agent ігнорувався)
    expect((yt.youtube.mock.calls.at(-1)![0] as any).agent).toBeDefined();

    // single без здорових проксі — помилка, а не тихе пряме з'єднання
    px.setProxyEnabled(p.id, false);
    await expect(api.getYoutube()).rejects.toThrow(/No healthy proxy/);
    px.setProxyMode('fallback');
    await expect(api.getYoutube()).resolves.toBeDefined();
    px.setProxyMode('disabled');
    px.removeProxy(p.id);
  });
});

describe('getChannelInfo', () => {
  it('maps the API channel; @handle, UC id and bare handle use the right parameter', async () => {
    yt.client.channels.list.mockResolvedValue({ data: { items: [{
      id: 'UCxyz', snippet: { title: 'Chan', customUrl: '@chan', description: 'about',
        thumbnails: { default: { url: 'https://i/c.jpg' } } },
      statistics: { subscriberCount: '1500', videoCount: '42' },
    }] } });
    expect(await api.getChannelInfo('@chan')).toEqual({
      youtube_id: 'UCxyz', handle: '@chan', name: 'Chan', description: 'about',
      thumbnail_url: 'https://i/c.jpg', subscriber_count: 1500, video_count: 42,
    });
    const id = 'UC_x5XG1OV2P6uZZ5FSM9Ttw';
    yt.client.channels.list.mockClear();
    for (const ref of [id, 'chan', '@UCLA', 'UCLA', `https://www.youtube.com/channel/${id}/videos`,
      'https://youtube.com/@%D0%BA%D0%B0%D0%BD%D0%B0%D0%BB?si=x', 'youtube.com/user/oldname', 'https://www.youtube.com/c/Custom']) {
      await api.getChannelInfo(ref);
    }
    const params = yt.client.channels.list.mock.calls.map(([p]) => p.id?.[0] ?? (p.forUsername ? `user:${p.forUsername}` : `@${p.forHandle}`));
    expect(params).toEqual([id, '@chan', '@UCLA', '@UCLA', id, '@канал', 'user:oldname', '@Custom']);
  });

  it('Shorts: by the aspect ratio the player part returns, at no extra quota cost', async () => {
    const v = (id: string, duration: string, player?: object, snippet: object = {}) =>
      ({ ...apiVideo(id, { contentDetails: { duration }, snippet }), ...(player ? { player } : {}) });
    const tall = { embedWidth: '405', embedHeight: '720' };
    const wide = { embedWidth: '720', embedHeight: '405' };
    yt.client.videos.list.mockResolvedValueOnce({ data: { items: [
      v('tall3', 'PT2M59S', tall), v('square', 'PT3M', { embedWidth: '720', embedHeight: '720' }), v('tall4', 'PT3M1S', tall),
      v('wide1', 'PT45S', wide), v('wide3', 'PT2M', wide), v('nosize', 'PT45S'), v('nosize3', 'PT2M'),
      v('tagged', 'PT2M', undefined, { title: 'Wow #Shorts' }), v('old', 'PT2M', tall, { publishedAt: '2024-10-14T23:59:59Z' }),
    ] } });
    const ids = ['tall3', 'square', 'tall4', 'wide1', 'wide3', 'nosize', 'nosize3', 'tagged', 'old'];
    const types = Object.fromEntries((await api.getVideosByIds(ids, 'UCx')).map(x => [x.youtube_id, x.type]));
    expect(types).toEqual({
      tall3: 'short', square: 'short', tall4: 'video', wide1: 'video', wide3: 'video',
      nosize: 'short', nosize3: 'video', tagged: 'short', old: 'video',
    });
    expect(yt.client.videos.list.mock.calls[0][0]).toMatchObject({ part: expect.arrayContaining(['player']), maxWidth: 720, maxHeight: 720 });
    expect(used()).toEqual({ 'videos.list': 1 });
  });

  it('a stream longer than a day keeps its duration; an unknown duration is not a short', async () => {
    yt.client.videos.list.mockResolvedValueOnce({ data: { items: [
      apiVideo('d1', { contentDetails: { duration: 'P1DT2H3M4S' } }), apiVideo('d2', { contentDetails: { duration: 'P0D' } }),
    ] } });
    const v = await api.getVideosByIds(['d1', 'd2'], 'UCx');
    expect(v.map(x => [x.duration_sec, x.type])).toEqual([[93_784, 'video'], [undefined, 'video']]);
  });

  it('not found → null; API errors are reported, not disguised as "not found"; quota is counted', async () => {
    yt.client.channels.list.mockResolvedValueOnce({ data: { items: [] } });
    expect(await api.getChannelInfo('@none')).toBeNull();
    expect(used()).toEqual({ 'channels.list': 1 });
    yt.client.channels.list.mockRejectedValueOnce(new Error('request to https://x/v3/channels?key=AIzaSECRET failed: quotaExceeded'));
    const e = await api.getChannelInfo('@err').catch(x => x);
    expect(e.message).toMatch(/^YouTube API: .*quotaExceeded/);
    expect(e.message).not.toContain('AIzaSECRET');
  });
});

describe('getChannelUploads / getVideosByIds', () => {
  const uploadsOf = (id?: string) => yt.client.channels.list.mockResolvedValueOnce({
    data: { items: [{ id: 'UCxyz', contentDetails: { relatedPlaylists: { uploads: id } } }] },
  });
  const item = (videoId?: string, videoPublishedAt?: string) => ({ contentDetails: { videoId, videoPublishedAt } });
  const pages = () => yt.client.playlistItems.list.mock.calls.map(([p]) => [p.playlistId, p.maxResults, p.pageToken]);

  it('reads the uploads playlist page by page, one unit per page', async () => {
    uploadsOf('UUxyz');
    yt.client.playlistItems.list
      .mockResolvedValueOnce({ data: { items: [item('v1', '2026-10-02T00:00:00Z'), item(undefined), item('hidden')], nextPageToken: 'A' } })
      .mockResolvedValueOnce({ data: { items: [item('v1', '2026-10-02T00:00:00Z'), item('v2', '2026-10-01T00:00:00Z')], nextPageToken: 'B' } })
      .mockResolvedValueOnce({ data: { items: [item('v3', '2026-09-01T00:00:00Z')], nextPageToken: 'C' } });

    expect(await api.getChannelUploads('UCxyz', 120)).toEqual([
      { video_id: 'v1', published_at: '2026-10-02T00:00:00Z' }, { video_id: 'hidden' },
      { video_id: 'v2', published_at: '2026-10-01T00:00:00Z' }, { video_id: 'v3', published_at: '2026-09-01T00:00:00Z' },
    ]);
    expect(yt.client.channels.list.mock.calls[0][0]).toEqual({ part: ['contentDetails'], id: ['UCxyz'] });
    expect(pages()).toEqual([['UUxyz', 50, undefined], ['UUxyz', 50, 'A'], ['UUxyz', 20, 'B']]);
    expect(used()).toEqual({ 'channels.list': 1, 'playlistItems.list': 3 });

    // сторінок більше немає — далі не питаємо
    yt.client.playlistItems.list.mockReset().mockResolvedValueOnce({ data: { items: [item('v1')] } });
    uploadsOf('UUxyz');
    expect(await api.getChannelUploads('UCxyz', 500, 'PROFILE_KEY')).toHaveLength(1);
    expect(pages()).toHaveLength(1);
    expect(yt.youtube.mock.calls.at(-1)![0]).toMatchObject({ auth: 'PROFILE_KEY' });
  });

  it('a channel without videos is empty; a deleted channel and API failures are errors', async () => {
    uploadsOf('UUxyz');
    yt.client.playlistItems.list.mockRejectedValueOnce(Object.assign(new Error('playlistNotFound'), { response: { status: 404 } }));
    expect(await api.getChannelUploads('UCxyz', 50)).toEqual([]);
    uploadsOf(undefined);
    expect(await api.getChannelUploads('UCxyz', 50)).toEqual([]);
    expect(yt.client.playlistItems.list).toHaveBeenCalledTimes(1);

    uploadsOf('UUxyz');
    yt.client.playlistItems.list.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { response: { status: 403 } }));
    await expect(api.getChannelUploads('UCxyz', 50)).rejects.toThrow('forbidden');
    yt.client.channels.list.mockResolvedValueOnce({ data: { items: [] } });
    await expect(api.getChannelUploads('UCgone', 50)).rejects.toThrow(/channel not found/);
  });

  it('running out of quota halfway is an error, not a shorter list', async () => {
    uploadsOf('UUxyz');
    await spendQuota(9998);
    yt.client.playlistItems.list.mockResolvedValue({ data: { items: [item('v1')], nextPageToken: 'A' } });
    await expect(api.getChannelUploads('UCxyz', 100)).rejects.toThrow(/quota exceeded.*10000\/10000/);
    expect(yt.client.playlistItems.list).toHaveBeenCalledTimes(1);
  });

  it('getVideosByIds maps details in the order asked for', async () => {
    yt.client.videos.list.mockResolvedValue({ data: { items: [
      apiVideo('v2', { contentDetails: { duration: 'PT45S' }, snippet: { liveBroadcastContent: 'upcoming' } }),
      apiVideo('v1'),
    ] } });
    const videos = await api.getVideosByIds(['v1', 'v2'], 'UCxyz');
    expect(videos.map(v => v.youtube_id)).toEqual(['v1', 'v2']);
    expect(videos[0]).toEqual({
      youtube_id: 'v1', channel_youtube_id: 'UCxyz', title: 'T v1', description: 'd',
      published_at: '2026-10-01T00:00:00Z', duration_sec: 3723, type: 'video', view_count: 10, like_count: 2,
      thumbnail_url: 'https://i/v1.jpg', tags: ['x'], language: 'uk', live_status: 'none',
    });
    expect(videos[1]).toMatchObject({ duration_sec: 45, type: 'short', live_status: 'upcoming' });
    expect(used()).toEqual({ 'videos.list': 1 });
  });

  it('batches by 50 ids, drops videos the API did not return', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `id${i}`);
    yt.client.videos.list.mockImplementation(async ({ id }: { id: string[] }) => ({
      data: { items: id.filter(x => x !== 'id7').map(x => apiVideo(x, { contentDetails: { duration: undefined } })) },
    }));
    const vids = await api.getVideosByIds(ids, 'UCxyz');
    expect(yt.client.videos.list.mock.calls.map(([p]) => p.id.length)).toEqual([50, 50, 20]);
    expect(vids).toHaveLength(119);
    expect(vids[0]).toMatchObject({ duration_sec: undefined, type: 'video' });
    expect(used()).toEqual({ 'videos.list': 3 });
    expect(await api.getVideosByIds([], 'UCxyz')).toEqual([]);
  });
});

describe('downloadThumbnail', () => {
  it('streams the image to storage/thumbnails once', async () => {
    yt.axiosGet.mockResolvedValueOnce({ data: Readable.from([Buffer.from('jpeg-bytes')]) });
    const p = await api.downloadThumbnail('vid00000001', 'https://i/x.jpg');
    expect(p).toBe(path.join(storage, 'thumbnails', 'vid00000001.jpg'));
    expect(fs.readFileSync(p!, 'utf-8')).toBe('jpeg-bytes');
    expect(await api.downloadThumbnail('vid00000001', 'https://i/x.jpg')).toBe(p); // вже є
    expect(yt.axiosGet).toHaveBeenCalledTimes(1);
  });

  it('network error → null', async () => {
    yt.axiosGet.mockRejectedValueOnce(new Error('timeout'));
    expect(await api.downloadThumbnail('vid00000002', 'https://i/y.jpg')).toBeNull();
  });

  it('a connection dropped mid-body leaves no file that would be served as cached', async () => {
    const broken = new Readable({ read() {} });
    yt.axiosGet.mockResolvedValueOnce({ data: broken });
    const pending = api.downloadThumbnail('vid00000003', 'https://i/z.jpg');
    broken.push(Buffer.alloc(1000));
    setImmediate(() => broken.destroy(new Error('ECONNRESET')));
    expect(await pending).toBeNull();
    expect(fs.readdirSync(path.join(storage, 'thumbnails')).filter(f => f.startsWith('vid00000003'))).toEqual([]);
    // наступна спроба качає заново, а не повертає обрізаний файл
    yt.axiosGet.mockResolvedValueOnce({ data: Readable.from([Buffer.from('full')]) });
    expect(fs.readFileSync((await api.downloadThumbnail('vid00000003', 'https://i/z.jpg'))!, 'utf-8')).toBe('full');
    expect(yt.axiosGet.mock.calls.at(-1)![1]).toMatchObject({ timeout: 30_000, signal: expect.any(AbortSignal) });
  });

  it('refuses ids that are not safe file names', async () => {
    expect(await api.downloadThumbnail('../../x', 'https://i/a.jpg')).toBeNull();
    expect(yt.axiosGet).not.toHaveBeenCalled();
  });
});

describe('comments', () => {
  const thread = (id: string, author: string, extra: any = {}) => ({
    snippet: {
      channelId: 'UCowner', totalReplyCount: extra.replies?.length ?? 0,
      topLevelComment: { id, snippet: {
        authorDisplayName: author, authorChannelId: { value: extra.authorId }, textDisplay: `text ${id}`,
        likeCount: extra.likes ?? 0, publishedAt: '2026-10-01T00:00:00Z',
      } },
    },
    replies: extra.replies ? { comments: extra.replies } : undefined,
  });
  const reply = (id: string, authorId?: string) => ({
    id, snippet: { authorDisplayName: 'R', authorChannelId: authorId ? { value: authorId } : undefined, textDisplay: 'r', likeCount: 1 },
  });

  it('maps threads and replies; the video owner is recognised by channel id', async () => {
    yt.client.commentThreads.list.mockResolvedValue({ data: { items: [
      thread('c1', 'Viewer', { authorId: 'UCviewer', likes: 5, replies: [reply('r1', 'UCowner'), reply('r2')] }),
      thread('c2', 'Owner', { authorId: 'UCowner' }),
      thread('c3', 'Anonymous'),
      { snippet: {} },
    ] } });

    const all = await comments.fetchTopComments('vid00000001', 500);
    expect(yt.client.commentThreads.list.mock.calls[0][0]).toMatchObject({ videoId: 'vid00000001', maxResults: 100 });
    expect(all.map(c => [c.youtube_comment_id, c.is_channel_owner])).toEqual([['c1', false], ['c2', true], ['c3', false]]);
    expect(all[0]).toMatchObject({ author_channel_id: 'UCviewer', like_count: 5, reply_count: 2 });
    expect(all[0].replies!.map(r => [r.youtube_comment_id, r.is_channel_owner, r.parent_id]))
      .toEqual([['r1', true, 'c1'], ['r2', false, 'c1']]);
    expect(used()).toEqual({ 'commentThreads.list': 1 });

    const noReplies = await comments.fetchTopComments('vid00000001', 20, false);
    expect(noReplies[0].replies).toEqual([]);

    const owner = await comments.fetchChannelOwnerComments('vid00000001', 'UCowner');
    expect(owner.map(c => c.youtube_comment_id)).toEqual(['c1', 'c2']); // c1 — є відповідь автора
  });
});

describe('YouTube Music', () => {
  it('extractPlaylistId from music / youtube URLs', () => {
    expect(music.extractPlaylistId('https://music.youtube.com/playlist?list=PLabc_1-2')).toBe('PLabc_1-2');
    expect(music.extractPlaylistId('https://www.youtube.com/watch?v=x&list=OLAK5uy')).toBe('OLAK5uy');
    expect(music.extractPlaylistId('PLplain')).toBe('PLplain');
  });

  it('fetchPlaylistInfo maps metadata; missing playlist → null', async () => {
    yt.client.playlists.list.mockResolvedValueOnce({ data: { items: [{
      snippet: { title: 'Mix', description: 'd', thumbnails: { high: { url: 'https://i/p.jpg' } } },
      contentDetails: { itemCount: 3 },
    }] } });
    expect(await music.fetchPlaylistInfo('PL1')).toEqual({
      playlist_id: 'PL1', title: 'Mix', description: 'd', thumbnail_url: 'https://i/p.jpg', track_count: 3,
    });
    yt.client.playlists.list.mockResolvedValueOnce({ data: { items: [] } });
    expect(await music.fetchPlaylistInfo('PL2')).toBeNull();
  });

  it('fetchPlaylistTracks pages through items, skips deleted/private, adds durations', async () => {
    const item = (vid: string | undefined, title: string, position: number, owner?: string) => ({
      contentDetails: { videoId: vid }, snippet: { title, position, videoOwnerChannelTitle: owner },
    });
    yt.client.playlistItems.list
      .mockResolvedValueOnce({ data: { items: [
        item('t1', 'Song', 0, 'Artist - Topic'), item('t2', 'Deleted video', 1), item(undefined, 'x', 2),
      ], nextPageToken: 'P2' } })
      .mockResolvedValueOnce({ data: { items: [item('t3', 'Other', 3, 'Band'), item('t4', 'Private video', 4)] } });
    yt.client.videos.list.mockResolvedValueOnce({ data: { items: [
      { id: 't1', contentDetails: { duration: 'PT3M30S' } }, { id: 't3', contentDetails: {} },
    ] } });

    const tracks = await music.fetchPlaylistTracks('PL1');
    expect(yt.client.playlistItems.list.mock.calls.map(([p]) => p.pageToken)).toEqual([undefined, 'P2']);
    expect(tracks).toEqual([
      { video_youtube_id: 't1', position: 0, title: 'Song', artist: 'Artist', thumbnail_url: undefined, duration_sec: 210 },
      { video_youtube_id: 't3', position: 3, title: 'Other', artist: 'Band', thumbnail_url: undefined },
    ]);
    expect(used()).toEqual({ 'playlistItems.list': 2, 'videos.list': 1 });
  });
});

describe('RSS feed', () => {
  it('fetchChannelFeed requests the channel feed and parses entries', async () => {
    yt.axiosGet.mockResolvedValueOnce({ data: `<feed><entry><yt:videoId>v1</yt:videoId>
      <yt:channelId>UCxyz</yt:channelId><title>A &amp; B</title><published>2026-10-01T00:00:00+00:00</published></entry></feed>` });
    expect(await rss.fetchChannelFeed('UCxyz')).toEqual([
      { video_id: 'v1', channel_id: 'UCxyz', title: 'A & B', published_at: '2026-10-01T00:00:00+00:00' },
    ]);
    expect(yt.axiosGet.mock.calls[0][0]).toBe('https://www.youtube.com/feeds/videos.xml?channel_id=UCxyz');
  });
});
