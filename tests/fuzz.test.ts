/**
 * Фаззинг (property-based, fast-check) усього, що розбирає чужі дані: фіди, субтитри,
 * OPML, cookies, відповіді AI, посилання, аргументи MCP-інструментів.
 *
 * Перевіряються властивості, а не приклади: «не кидає», «туди й назад дає те саме»,
 * «ніколи не довше за ліміт», «секрет не витікає». На падінні fast-check друкує
 * найменший контрприклад і seed.
 *
 *   npm test             — фіксований seed: той самий набір щоразу, CI не блимає
 *   npm run test:fuzz    — випадковий seed і в 20 разів більше прогонів (scripts/fuzz.mjs)
 *   FUZZ_SEED=… FUZZ_RUNS=… npx vitest run tests/fuzz — повторити знахідку
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fc from 'fast-check';
import fs from 'fs';
import path from 'path';
import { useTempStorage, initTestDb, seedChannel, cleanup } from './helpers/temp-db';

const RUNS = parseInt(process.env.FUZZ_RUNS || '100');
const SEED = process.env.FUZZ_SEED === 'random' ? undefined : parseInt(process.env.FUZZ_SEED || '20261221');
fc.configureGlobal({ numRuns: RUNS, ...(SEED === undefined ? {} : { seed: SEED }) });

const { tmp } = useTempStorage('fuzz');

let init: Awaited<ReturnType<typeof initTestDb>>;
let rss: typeof import('../src/youtube/rss');
let ids: typeof import('../src/youtube/ids');
let ytdlp: typeof import('../src/youtube/ytdlp');
let duration: typeof import('../src/youtube/duration');
let opml: typeof import('../src/youtube/export');
let queries: typeof import('../src/db/queries');
let shorts: typeof import('../src/youtube/shorts');
let nfo: typeof import('../src/export/nfo');
let redact: typeof import('../src/redact');
let time: typeof import('../src/db/time');
let cookies: typeof import('../src/profiles/cookies');
let sum: typeof import('../src/summary/summarize');
let summary: typeof import('../src/summary/index');
let transcript: typeof import('../src/export/transcript');
let errors: typeof import('../src/youtube/transcript-errors');
let proxy: typeof import('../src/proxy/manager');
let validation: typeof import('../src/mcp/validation');

beforeAll(async () => {
  init = await initTestDb();
  rss = await import('../src/youtube/rss');
  ids = await import('../src/youtube/ids');
  ytdlp = await import('../src/youtube/ytdlp');
  duration = await import('../src/youtube/duration');
  opml = await import('../src/youtube/export');
  queries = await import('../src/db/queries');
  shorts = await import('../src/youtube/shorts');
  nfo = await import('../src/export/nfo');
  redact = await import('../src/redact');
  time = await import('../src/db/time');
  cookies = await import('../src/profiles/cookies');
  sum = await import('../src/summary/summarize');
  summary = await import('../src/summary/index');
  transcript = await import('../src/export/transcript');
  errors = await import('../src/youtube/transcript-errors');
  proxy = await import('../src/proxy/manager');
  validation = await import('../src/mcp/validation');
});
afterAll(() => cleanup(tmp, () => init.closeDb()));

// =============================================
// Генератори
// =============================================

/** Будь-який коректний Unicode, зокрема емодзі й керуючі символи */
const text = (maxLength = 200) => fc.string({ unit: 'binary', maxLength });
/** Текст, схожий на справжні назви: латиниця, кирилиця, CJK, емодзі, розмітка */
const title = (maxLength = 80) => fc.string({
  unit: fc.constantFrom(...'abcXYZ019 .,-_&<>"\'/\\:|?*#[]()їґєІЖщ日本語한국🎬👨‍👩‍👧'),
  maxLength,
});
const word = fc.string({ unit: fc.constantFrom(...'abcdefghij0123456789їґєщ日本🎬'), minLength: 1, maxLength: 12 });
const videoId = fc.string({
  unit: fc.constantFrom(...'ABCXYZabcxyz0189_-'), minLength: 11, maxLength: 11,
});
/** Дозволені в XML 1.0 символи */
const XML_CHARS = /^[\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]*$/u;
const xmlSafe = (s: string) => [...s].filter(c => XML_CHARS.test(c)).join('');
const isDate = (d: Date) => !Number.isNaN(d.getTime());
const date = fc.date({ min: new Date('2005-04-23T00:00:00Z'), max: new Date('2099-12-31T23:59:59Z'), noInvalidDate: true });

/** Час виконання на вхідних даних розміру n, мс (найкращий із трьох) */
function elapsed(fn: () => void): number {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    fn();
    best = Math.min(best, performance.now() - t);
  }
  return best;
}

// =============================================
// YouTube
// =============================================

describe('RSS feed', () => {
  const entry = (id: string, ttl: string, at = '2026-01-02T03:04:05+00:00') =>
    `<entry><yt:videoId>${id}</yt:videoId><yt:channelId>UCabc</yt:channelId>` +
    `<title>${ttl}</title><published>${at}</published></entry>`;

  it('never throws on arbitrary text inside an entry', () => {
    fc.assert(fc.property(text(), t => {
      expect(Array.isArray(rss.parseFeed(entry('aaaaaaaaaaa', t)))).toBe(true);
    }));
  });

  it('one bad numeric entity does not lose the whole feed', () => {
    fc.assert(fc.property(fc.nat(2 ** 31 - 1), fc.boolean(), (n, hex) => {
      const bad = hex ? `&#x${n.toString(16)};` : `&#${n};`;
      const feed = entry('aaaaaaaaaaa', `x ${bad}`) + entry('bbbbbbbbbbb', 'ok');
      expect(rss.parseFeed(feed).map(e => e.video_id)).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb']);
    }));
  });

  it('titles survive escaping (including text that looks like an entity)', () => {
    const tricky = fc.array(fc.constantFrom('&', '&amp;', '&lt;', '&#38;', 'amp;', '#38;', '<b>', 'я', '"', "'"), { minLength: 1 })
      .map(a => a.join(''));
    fc.assert(fc.property(fc.oneof(title(), tricky), t => {
      fc.pre(t.trim() !== '');
      expect(rss.parseFeed(entry('aaaaaaaaaaa', nfo.escapeXml(t)))[0].title).toBe(t.trim());
    }));
  });
});

describe('video IDs', () => {
  it('extractVideoId returns a valid ID or null, never throws', () => {
    fc.assert(fc.property(fc.oneof(text(), fc.webUrl({ withQueryParameters: true })), s => {
      const id = ids.extractVideoId(s);
      expect(id === null || ids.isVideoId(id)).toBe(true);
    }));
  });

  it('finds the ID in every kind of YouTube link', () => {
    const link = fc.constantFrom<(id: string) => string>(
      id => id,
      id => ` ${id}\n`,
      id => `https://www.youtube.com/watch?v=${id}`,
      id => `https://m.youtube.com/watch?app=desktop&v=${id}&t=42s`,
      id => `https://youtu.be/${id}?si=abc`,
      id => `https://www.youtube.com/shorts/${id}`,
      id => `https://www.youtube.com/live/${id}?feature=share`,
      id => `https://www.youtube.com/embed/${id}`,
    );
    fc.assert(fc.property(videoId, link, (id, f) => { expect(ids.extractVideoId(f(id))).toBe(id); }));
  });

  it('never extracts an ID from a longer token', () => {
    fc.assert(fc.property(videoId, fc.constantFrom('a', '-', '_', '7'), (id, extra) => {
      expect(ids.extractVideoId(`https://youtu.be/${id}${extra}`)).toBeNull();
    }));
  });
});

describe('channel references', () => {
  const handle = fc.string({ unit: fc.constantFrom(...'abzABZ019._-їґ日'), minLength: 3, maxLength: 30 });
  const channelId = fc.string({ unit: fc.constantFrom(...'ABCXYZabcxyz0189_-'), minLength: 22, maxLength: 22 }).map(s => `UC${s}`);

  it('the same channel in every form it is written', () => {
    const tail = fc.constantFrom('', '/', '/videos', '?si=abc', '#top');
    const host = fc.constantFrom('https://www.youtube.com', 'http://m.youtube.com', 'youtube.com', 'https://YouTube.com');
    fc.assert(fc.property(channelId, handle, host, tail, (id, h, base, end) => {
      expect(ids.parseChannelRef(` ${id} `)).toEqual({ id });
      expect(ids.parseChannelRef(`${base}/channel/${id}${end}`)).toEqual({ id });
      expect(ids.parseChannelRef(`@${h}`)).toEqual({ handle: h });
      expect(ids.parseChannelRef(`${base}/@${encodeURIComponent(h)}${end}`)).toEqual({ handle: h });
      expect(ids.parseChannelRef(`${base}/user/${encodeURIComponent(h)}${end}`)).toEqual({ username: h });
    }));
  });

  it('never throws; an ID is always UC + 22 characters', () => {
    const parts = fc.array(fc.oneof(text(10), fc.constantFrom('youtube.com/', 'channel/', 'user/', 'c/', '@', 'UC', '%', '%D0', 'https://')), { maxLength: 6 });
    fc.assert(fc.property(parts.map(p => p.join('')), s => {
      const ref = ids.parseChannelRef(s);
      expect(Object.keys(ref)).toHaveLength(1);
      if ('id' in ref) expect(ref.id).toMatch(/^UC[A-Za-z0-9_-]{22}$/);
    }));
  });
});

describe('video duration', () => {
  it('PnDTnHnMnS → seconds, null when there is none', () => {
    fc.assert(fc.property(fc.nat(9), fc.nat(23), fc.nat(59), fc.nat(59), (d, h, m, s) => {
      const t = [h && `${h}H`, m && `${m}M`, s && `${s}S`].filter(Boolean).join('');
      const iso = `P${d ? `${d}D` : ''}${t ? `T${t}` : ''}`;
      expect(duration.parseIsoDuration(iso)).toBe(((d * 24 + h) * 60 + m) * 60 + s || null);
    }));
    fc.assert(fc.property(fc.oneof(text(20), fc.string({ unit: fc.constantFrom(...'PTWDHMS0123.'), maxLength: 12 })), s => {
      const v = duration.parseIsoDuration(s);
      expect(v === null || (Number.isSafeInteger(v) && v > 0)).toBe(true);
    }));
  });
});

describe('Shorts', () => {
  const size = fc.integer({ min: 72, max: 720 });

  it('never longer than three minutes, never wide, and everything narrow up to a minute is one', () => {
    fc.assert(fc.property(fc.option(fc.integer({ min: 0, max: 400 }), { nil: null }), size, size, date, text(20), (durationSec, width, height, d, s) => {
      const known = shorts.isShort({ durationSec, width, height, publishedAt: d.toISOString(), text: s });
      if (known) expect(durationSec! > 0 && durationSec! <= 180 && width <= height).toBe(true);
      if (durationSec !== null && durationSec > 0 && durationSec <= 60) expect(known).toBe(width <= height);
      // бита дата чи невідомі пропорції не ламають і не роблять Short із довгого відео
      if (shorts.isShort({ durationSec, publishedAt: s, text: s })) expect(durationSec!).toBeLessThanOrEqual(180);
    }));
  });
});

describe('SRT subtitles', () => {
  const stamp = (ms: number) => {
    const p = (n: number, w = 2) => String(n).padStart(w, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  };
  const srt = (cues: string[][], eol: string) => cues.map((lines, i) =>
    [String(i + 1), `${stamp(i * 2000)} --> ${stamp(i * 2000 + 1500)}`, ...lines].join(eol)).join(eol + eol) + eol;
  // рядки, що самі схожі на розмітку SRT: числа й час посеред тексту
  const line = fc.oneof(
    fc.array(word, { minLength: 1, maxLength: 6 }).map(a => a.join(' ')),
    fc.nat(3000).map(String),
    fc.constantFrom('о 10:30:00 почали', '2024', 'x < 5 and y > 3'),
  );
  const cueList = fc.array(fc.array(line, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 12 });

  it('keeps every word of every cue, also numbers and times', () => {
    fc.assert(fc.property(cueList, fc.constantFrom('\n', '\r\n'), (cues, eol) => {
      const file = srt(cues, eol);
      expect(ytdlp.srtToText(file)).toBe(cues.flat().join(' '));
      expect(ytdlp.parseSrt(file).map(c => c.start)).toEqual(cues.map((_, i) => i * 2));
    }));
  });

  it('rolling auto-captions: every line exactly once', () => {
    fc.assert(fc.property(fc.uniqueArray(line, { minLength: 1, maxLength: 12 }), lines => {
      const file = lines.map((l, i) => {
        const prev = i ? [lines[i - 1]] : [' '];
        return `${i * 2 + 1}\n${stamp(i * 2000)} --> ${stamp(i * 2000 + 1990)}\n${[...prev, l].join('\n')}\n\n` +
          `${i * 2 + 2}\n${stamp(i * 2000 + 1990)} --> ${stamp(i * 2000 + 2000)}\n${l}\n \n`;
      }).join('\n');
      expect(ytdlp.srtToText(file)).toBe(lines.join(' '));
    }));
  });

  it('drops formatting tags and decodes entities', () => {
    fc.assert(fc.property(word, fc.constantFrom('i', 'b', 'u', 'c.colorE5E5E5', 'font color="#fff"'), (w, tag) => {
      const close = tag.split(/[ .]/)[0];
      expect(ytdlp.srtToText(srt([[`<${tag}>${w}</${close}> &amp; ${w}`]], '\n'))).toBe(`${w} & ${w}`);
    }));
  });

  it('never throws', () => {
    fc.assert(fc.property(text(), s => { expect(typeof ytdlp.srtToText(s)).toBe('string'); }));
  });

  it('parseYtDlpVersion: null or three numbers', () => {
    fc.assert(fc.property(fc.oneof(text(30), fc.array(fc.nat(9999), { maxLength: 5 }).map(a => a.join('.'))), v => {
      const r = ytdlp.parseYtDlpVersion(v);
      expect(r === null || (r.length === 3 && r.every(Number.isInteger))).toBe(true);
    }));
  });
});

describe('transcript failures', () => {
  it('any player reply is classified, never crashes', () => {
    fc.assert(fc.property(text(60).map(m => new Error(m)), fc.record({
      videoPageStatus: fc.option(fc.nat(599), { nil: undefined }),
      playerStatus: fc.option(fc.nat(599), { nil: undefined }),
      transcriptStatus: fc.option(fc.nat(599), { nil: undefined }),
      recaptcha: fc.option(fc.boolean(), { nil: undefined }),
      playability: fc.option(fc.record({
        status: fc.constantFrom('OK', 'LOGIN_REQUIRED', 'UNPLAYABLE', 'ERROR', 'LIVE_STREAM_OFFLINE', 'NEW'),
        reason: fc.option(text(40), { nil: undefined }),
      }), { nil: undefined }),
    }), (err, diag) => {
      const e = errors.classifyTranscriptFailure('aaaaaaaaaaa', err, diag as any);
      expect(e).toBeInstanceOf(errors.TranscriptUnavailableError);
      expect(e.reason).toBeTruthy();
      expect(e.message).toBeTruthy();
    }));
  });
});

// =============================================
// OPML
// =============================================

describe('OPML', () => {
  it('export → import returns the same channels and groups', () => {
    const db = init.getDb();
    const channel = fc.record({
      name: title().filter(s => s.trim() !== ''),
      notes: fc.option(fc.oneof(title(), text(40)), { nil: null }),
      visibility: fc.constantFrom('public' as const, 'private' as const),
      handle: fc.option(fc.constantFrom('@a.b', '@щось', '@x_1'), { nil: null }),
      groups: fc.uniqueArray(fc.nat(2)),
    });
    const groupName = title().map(s => s.trim()).filter(s => s !== '');
    const groupNames = fc.uniqueArray(groupName, { minLength: 3, maxLength: 3 });
    fc.assert(fc.property(fc.array(channel, { minLength: 1, maxLength: 5 }), groupNames, (list, names) => {
      db.exec('DELETE FROM channel_group_members; DELETE FROM channel_groups; DELETE FROM channels');
      const groupIds = names.map(n => queries.createGroup(n, 'public'));
      list.forEach((c, i) => {
        db.prepare('INSERT INTO channels (youtube_id, name, handle, notes, visibility) VALUES (?, ?, ?, ?, ?)')
          .run(`UC${String(i).padStart(22, '0')}`, c.name, c.handle, c.notes, c.visibility);
        const { id } = queries.getChannel(`UC${String(i).padStart(22, '0')}`);
        for (const g of c.groups) queries.addChannelToGroup(groupIds[g], id);
      });
      const { content } = opml.exportOPML({ visibility: 'all', filename: 'fuzz.opml' });
      expect(XML_CHARS.test(content)).toBe(true);
      const back = new Map(opml.parseOPML(content).map(c => [c.youtube_id, c]));
      expect(back.size).toBe(list.length);
      list.forEach((c, i) => {
        const r = back.get(`UC${String(i).padStart(22, '0')}`)!;
        expect(r.name).toBe(c.name);
        expect(r.visibility).toBe(c.visibility);
        expect(r.handle).toBe(c.handle ?? undefined);
        expect(r.notes).toBe(c.notes ? xmlSafe(c.notes) || undefined : undefined);
        expect((r.groups ?? []).map(g => g.name).sort()).toEqual(c.groups.map(g => names[g]).sort());
      });
    }));
    db.exec('DELETE FROM channel_group_members; DELETE FROM channel_groups; DELETE FROM channels');
  });

  it('never throws and every result has a channel ID', () => {
    const soup = fc.array(fc.constantFrom('<outline', '</outline>', ' text="', '"', "'", '>', '/>', ' youtubeId="UC1"', ' xmlUrl=', '&#x;', '&#99999999;', 'я'))
      .map(a => a.join(''));
    fc.assert(fc.property(fc.oneof(text(), soup), s => {
      for (const c of opml.parseOPML(s)) expect(c.youtube_id).toBeTruthy();
    }));
  });

  it('stays fast on a hostile file', () => {
    for (const s of ['<outline ', '<outline text="a">', '</outline>', `<outline ${' '.repeat(50)}`]) {
      expect(elapsed(() => opml.parseOPML(s.repeat(20_000))), s.slice(0, 20)).toBeLessThan(500);
    }
  });
});

// =============================================
// Медіабібліотека
// =============================================

describe('NFO and file names', () => {
  it('escapeXml output is valid XML 1.0 text', () => {
    fc.assert(fc.property(text(), s => {
      const out = nfo.escapeXml(s);
      expect(XML_CHARS.test(out)).toBe(true);
      expect(out.replace(/&(amp|lt|gt|quot|apos);/g, '')).not.toMatch(/[&<>"']/);
    }));
  });

  it('sanitizeFilename: safe on every OS, within the byte limit', () => {
    fc.assert(fc.property(fc.oneof(text(400), title(400), fc.constantFrom('CON', 'nul.txt', '...', ' ', 'com1')), fc.integer({ min: 8, max: 200 }), (s, max) => {
      const f = nfo.sanitizeFilename(s, max);
      expect(f.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(f)).toBeLessThanOrEqual(max + 1);
      expect(f).not.toMatch(/[<>:"/\\|?*\x00-\x1F\x7F]|[. ]$/);
      expect(f).not.toMatch(/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i);
      expect(f.isWellFormed()).toBe(true);
      expect(f).not.toMatch(/\p{Noncharacter_Code_Point}/u);
    }));
  });

  it('episode file name always carries the SxxExxxxxx code, so two videos never share a file', () => {
    fc.assert(fc.property(fc.oneof(title(300), fc.constantFrom('Ї'.repeat(100), '日'.repeat(100))), title(300), date,
      fc.integer({ min: 1, max: 98 }), (channel, ttl, d, idx) => {
        const v = { youtube_id: 'aaaaaaaaaaa', title: ttl, published_at: d.toISOString() };
        const name = nfo.episodeBaseName(channel, v, idx);
        const code = nfo.episodeCode(nfo.seasonOf(v.published_at), nfo.episodeOf(v.published_at, idx));
        expect(name).toContain(code);
        expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
        expect(nfo.episodeBaseName(channel, v, idx + 1)).not.toBe(name);
      }));
  });
});

// =============================================
// Облікові дані
// =============================================

describe('redaction', () => {
  const secret = fc.string({ unit: fc.constantFrom(...'ABCabc019!$%^*+=~@:"\'їя'), minLength: 6, maxLength: 24 })
    .map(s => `S3cr3t${s}`);
  const host = fc.constantFrom('proxy.example.com:8080', '10.0.0.1:1080', '[::1]:3128', 'h');

  it('a password in a URL never survives, whatever surrounds it', () => {
    fc.assert(fc.property(secret, host, fc.constantFrom('http', 'https', 'socks5', 'socks5h'), title(40), title(40), (pw, h, scheme, a, b) => {
      const out = redact.redactCredentials(`${a} ${scheme}://user:${pw}@${h}/x ${b}`);
      expect(out).not.toContain('S3cr3t');
      expect(out).toContain(h);
    }));
  });

  it('API keys in query strings never survive', () => {
    fc.assert(fc.property(fc.constantFrom('key', 'api_key', 'access_token', 'token', 'client_secret', 'password'),
      fc.string({ unit: fc.constantFrom(...'ABCabc019-_.%'), maxLength: 40 }), fc.constantFrom('?', '?part=id&', '?a=1&'), (p, v, pre) => {
        const url = `https://www.googleapis.com/youtube/v3/videos${pre}${p}=S3cr3t${v}&x=1`;
        expect(redact.redactCredentials(url)).not.toContain('S3cr3t');
      }));
  });

  it('is idempotent and leaves ordinary text alone', () => {
    fc.assert(fc.property(fc.oneof(text(), title()), s => {
      const once = redact.redactCredentials(s);
      expect(redact.redactCredentials(once)).toBe(once);
      if (!s.includes('://') && !s.includes('=')) expect(once).toBe(s);
    }));
  });

  it('stays fast on long hostile text', () => {
    for (const s of ['a.'.repeat(50_000), 'a://'.repeat(25_000), 'http://' + 'a@'.repeat(50_000), '?key='.repeat(20_000)]) {
      expect(elapsed(() => redact.redactCredentials(s)), s.slice(0, 12)).toBeLessThan(500);
    }
  });
});

describe('cookies.txt', () => {
  it('reads back every cookie, also empty values and CRLF files', () => {
    const token = fc.string({ unit: fc.constantFrom(...'ABCabc019-_.=/+%'), minLength: 1, maxLength: 20 });
    const cookie = fc.record({
      name: token.filter(n => !n.startsWith('#')), value: fc.oneof(token, fc.constant('')),
      httpOnly: fc.boolean(), secure: fc.boolean(),
      expires: fc.constantFrom(0, -1, 4102444800),
    });
    const file = path.join(tmp, 'cookies.txt');
    fc.assert(fc.property(fc.array(cookie, { minLength: 1, maxLength: 8 }), fc.constantFrom('\n', '\r\n'), fc.boolean(), (list, eol, bom) => {
      const lines = list.map(c => [`${c.httpOnly ? '#HttpOnly_' : ''}.youtube.com`, 'TRUE', '/', c.secure ? 'TRUE' : 'FALSE', c.expires, c.name, c.value].join('\t'));
      fs.writeFileSync(file, (bom ? '\uFEFF' : '') + [...(bom ? [] : ['# Netscape HTTP Cookie File', '']), ...lines, ''].join(eol));
      expect(cookies.parseCookiesFile(file).map(c => [c.domain, c.name, c.value, c.secure]))
        .toEqual(list.map(c => ['.youtube.com', c.name, c.value, c.secure]));
      // 0 і -1 — сесійні cookie: вони чинні
      expect(cookies.buildCookieHeader(file)).toBe(list.map(c => `${c.name}=${c.value}`).join('; '));
    }));
  });

  it('stays fast on a hostile file', () => {
    const file = path.join(tmp, 'cookies-hostile.txt');
    fs.writeFileSync(file, `.youtube.com\tTRUE\t/\tTRUE\t0\tn\t${' '.repeat(900_000)}x`);
    expect(elapsed(() => cookies.parseCookiesFile(file))).toBeLessThan(500);
  });

  it('the header has no line breaks or non-latin1 characters', () => {
    const file = path.join(tmp, 'cookies-junk.txt');
    fc.assert(fc.property(text(60), text(60), (n, v) => {
      fs.writeFileSync(file, `.youtube.com\tTRUE\t/\tTRUE\t0\t${n}\t${v}\n`);
      expect(cookies.buildCookieHeader(file)).toMatch(/^[\x20-\x7E\x80-\xFF]*$/);
    }));
  });
});

// =============================================
// Час
// =============================================

describe('time', () => {
  it('parseSqliteTime reads CURRENT_TIMESTAMP and ISO as the same UTC moment', () => {
    fc.assert(fc.property(date, d => {
      const iso = d.toISOString();
      const sec = Math.floor(d.getTime() / 1000) * 1000;
      expect(time.parseSqliteTime(iso)?.getTime()).toBe(d.getTime());
      expect(time.parseSqliteTime(iso.slice(0, 19).replace('T', ' '))?.getTime()).toBe(sec);
      expect(time.parseSqliteTime(iso.slice(0, 10))?.toISOString()).toBe(`${iso.slice(0, 10)}T00:00:00.000Z`);
    }));
  });

  it('parseSqliteTime: valid date or null, never throws', () => {
    fc.assert(fc.property(fc.oneof(text(40), fc.string({ unit: fc.constantFrom(...'0123456789-: TZ+.'), maxLength: 30 })), s => {
      const d = time.parseSqliteTime(s);
      expect(d === null || isDate(d)).toBe(true);
    }));
  });

  it('parseSince: a moment in the past, an ISO date, or null', () => {
    const now = Date.parse('2026-12-21T12:00:00Z');
    fc.assert(fc.property(fc.integer({ min: 1, max: 9999 }), fc.constantFrom(...'hdwmyHDWMY'), date, (n, unit, d) => {
      const since = time.parseSince(`${n}${unit}`, now);
      expect(Date.parse(since!)).toBeLessThan(now);
      expect(time.parseSince(d.toISOString(), now)).toBe(d.toISOString());
      expect(time.parseSince(d.toISOString().slice(0, 10), now)).toBe(`${d.toISOString().slice(0, 10)}T00:00:00.000Z`);
    }));
    fc.assert(fc.property(fc.oneof(text(30), fc.string({ unit: fc.constantFrom(...'0123456789-:TZ+. dwmyh'), maxLength: 26 })), s => {
      const r = time.parseSince(s, now);
      expect(r === null || isDate(new Date(r))).toBe(true);
    }));
  });

  it('formatTimestamp ↔ parseTimecode', () => {
    fc.assert(fc.property(fc.nat(400 * 3600), s => {
      expect(sum.parseTimecode(transcript.formatTimestamp(s))).toBe(s);
      expect(sum.parseTimecode(`[${transcript.formatTimestamp(s)}]`)).toBe(s);
      // моделі пишуть і "125:30" — хвилини понад годину
      expect(sum.parseTimecode(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`)).toBe(s);
    }));
  });

  it('parseTimecode: whole non-negative seconds or null', () => {
    fc.assert(fc.property(fc.anything(), v => {
      const s = sum.parseTimecode(v);
      expect(s === null || (Number.isInteger(s) && s >= 0)).toBe(true);
    }));
  });
});

// =============================================
// AI-підсумки
// =============================================

describe('chunkTranscript', () => {
  const words = (s: string) => s.split(/\s+/).filter(Boolean);
  const noMarks = (s: string) => s.replace(/^\[[\d:]+\] /gm, '');

  it('plain text: nothing lost, nothing longer than the limit', () => {
    fc.assert(fc.property(fc.array(fc.oneof(word, word.map(w => `${w}.`)), { maxLength: 200 }), fc.integer({ min: 20, max: 400 }), (ws, max) => {
      const chunks = sum.chunkTranscript({ text: ws.join(' '), segments: [] }, max);
      expect(chunks.flatMap(c => words(c.text))).toEqual(ws);
      for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(max);
    }));
  });

  it('text without spaces: still split, characters intact (no torn emoji)', () => {
    fc.assert(fc.property(fc.string({ unit: fc.constantFrom('🎬', '日', 'a', '👍'), minLength: 1, maxLength: 600 }), fc.integer({ min: 20, max: 100 }), (s, max) => {
      const chunks = sum.chunkTranscript({ text: s, segments: [] }, max);
      expect(chunks.map(c => c.text).join('')).toBe(s);
      for (const c of chunks) {
        expect(c.text.length).toBeLessThanOrEqual(max);
        expect(c.text.isWellFormed()).toBe(true);
      }
    }));
  });

  it('segments: nothing lost, marks in order, characters intact', () => {
    const seg = fc.record({ text: fc.oneof(fc.array(word, { maxLength: 30 }).map(a => a.join(' ')), fc.constant('🎬'.repeat(300))), gap: fc.nat(90) });
    fc.assert(fc.property(fc.array(seg, { maxLength: 40 }), fc.integer({ min: 300, max: 1500 }), (list, max) => {
      let t = 0;
      const segments = list.map(s => { t += s.gap; return { start: t, dur: 1, text: s.text }; });
      const chunks = sum.chunkTranscript({ text: '', segments }, max);
      const joined = chunks.map(c => noMarks(c.text)).join(' ');
      expect(joined.replace(/\s/g, '')).toBe(segments.map(s => s.text).join('').replace(/\s/g, ''));
      for (const c of chunks) {
        expect(c.text.length).toBeLessThanOrEqual(max);
        expect(c.text.isWellFormed()).toBe(true);
      }
      const starts = chunks.map(c => c.start!);
      expect(starts).toEqual([...starts].sort((a, b) => a - b));
    }));
  });
});

describe('AI replies', () => {
  const jsonObject = fc.dictionary(fc.string({ maxLength: 8 }).filter(k => k !== '__proto__'),
    fc.oneof(fc.jsonValue({ maxDepth: 2 }), fc.constantFrom('```json', 'a ``` b', '}{', '\\"}')), { maxKeys: 5 });

  it('parseJsonReply finds the object in any wrapping', () => {
    const wrap = fc.constantFrom<(j: string) => string>(
      j => j, j => `\`\`\`json\n${j}\n\`\`\``, j => `\`\`\`\n${j}\n\`\`\``,
      j => `Here you go:\n${j}\nHope it helps }`, j => `Sure {not json} ${j}`,
    );
    fc.assert(fc.property(jsonObject, wrap, fc.boolean(), (o, f, pretty) => {
      const json = JSON.stringify(o, null, pretty ? 2 : 0);
      expect(sum.parseJsonReply(f(json))).toEqual(JSON.parse(json));
    }));
  });

  it('parseJsonReply: an object or a clear error', () => {
    fc.assert(fc.property(text(), s => {
      try {
        expect(typeof sum.parseJsonReply(s)).toBe('object');
      } catch (e) {
        expect((e as Error).message).toBe('AI reply contains no JSON object');
      }
    }));
  });

  it('parseJsonReply stays fast on hostile text', () => {
    for (const s of ['{'.repeat(100_000), '{"a":'.repeat(20_000), '{"'.repeat(50_000), '{ '.repeat(50_000)]) {
      expect(elapsed(() => { try { sum.parseJsonReply(s); } catch { /* очікувано */ } }), s.slice(0, 6)).toBeLessThan(1000);
    }
  });

  it('md(): AI and channel text cannot break out of its place in the digest', () => {
    fc.assert(fc.property(fc.oneof(text(), title()), s => {
      const out = summary.md(s);
      expect(out).not.toMatch(/[\r\n]/);
      expect(out.replace(/\\[\\`*_[\]()<>!#|~]/g, '')).not.toMatch(/[\\`*_[\]()<>!#|~]/);
    }));
  });
});

// =============================================
// Проксі й аргументи інструментів
// =============================================

describe('proxy URLs', () => {
  it('addProxy stores protocol, host and port as given, or rejects the URL', () => {
    const db = init.getDb();
    fc.assert(fc.property(fc.constantFrom('http', 'https', 'socks5', 'socks5h', 'SOCKS5H', 'ftp', 'socks4', 'javascript'),
      fc.constantFrom('proxy.example.com', '10.0.0.1', '[::1]'), fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
      (scheme, host, port) => {
        db.prepare('DELETE FROM proxies').run();
        const url = `${scheme}://${host}${port ? `:${port}` : ''}`;
        const kind = scheme.toLowerCase().replace('socks5h', 'socks5');
        if (!['http', 'https', 'socks5'].includes(kind)) {
          expect(() => proxy.addProxy({ url })).toThrow(/proxy/i);
          return;
        }
        const p = proxy.addProxy({ url });
        expect([p.protocol, p.host]).toEqual([kind, host]);
        expect(p.port).toBe(port ?? { http: 80, https: 443, socks5: 1080 }[kind]);
      }));
    db.prepare('DELETE FROM proxies').run();
  });
});

describe('MCP arguments', () => {
  it('validateArgs: any input gives valid args or a readable error', () => {
    fc.assert(fc.property(fc.constantFrom(...Object.keys(validation.SCHEMAS)), fc.anything(), (tool, args) => {
      try {
        validation.validateArgs(tool, args as any);
      } catch (e) {
        expect(e).toBeInstanceOf(Error);
        expect(e).not.toBeInstanceOf(TypeError);
        expect((e as Error).message).toMatch(/^Validation error: ./);
      }
    }), { numRuns: RUNS * 5 });
  });
});
