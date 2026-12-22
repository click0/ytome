/**
 * Фаззинг усіх MCP-інструментів: будь-який виклик, що пройшов Zod-схему, має дати
 * відповідь або зрозумілу помилку. TypeError, RangeError, SyntaxError чи SqliteError —
 * це вже помилка в ytome, а «Unknown tool» — оголошений інструмент без обробника.
 *
 * Аргументи будуються з inputSchema інструмента (те, що бачить модель), мережу й
 * зовнішні програми підмінено: відповідають то помилкою, то випадковим JSON.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fc from 'fast-check';
import fs from 'fs';
import path from 'path';
import { useTempStorage, initTestDb, seedChannel, seedVideo, cleanup } from './helpers/temp-db';

const net = vi.hoisted(() => ({ reply: null as unknown, unsafeArgs: [] as string[] }));
const answer = async () => {
  if (net.reply === undefined) throw Object.assign(new Error('network down'), { response: { status: 503 } });
  return { status: 200, data: net.reply, headers: {} };
};

vi.mock('axios', () => ({ default: { get: answer, post: answer, request: answer } }));
vi.mock('googleapis', () => {
  // Google завжди віддає об'єкт, а в кожного елемента є id; решти полів може не бути
  const list = (id: string, base: object = {}) => ({ list: async () => {
    const { data } = await answer();
    const items = (data as any)?.items;
    return { data: Array.isArray(items) ? { ...(data as any), items: items.map(i => ({ id, ...base, ...i })) } : {} };
  } });
  const client = {
    channels: list('UC_x5XG1OV2P6uZZ5FSM9Ttw', { contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }), videos: list('bbbbbbbbbbb'),
    commentThreads: list('c1'), comments: list('c2'), playlists: list('PL123'), playlistItems: list('pi1', { contentDetails: { videoId: 'bbbbbbbbbbb' } }),
  };
  return { google: { youtube: () => client, auth: { GoogleAuth: class {} }, drive: () => ({}), sheets: () => ({}) } };
});
vi.mock('child_process', () => ({
  execFile: (_bin: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    // Справжній execFile кидає на NUL, а U+10FFFF на Windows завершує весь процес Node
    const env = Object.values((typeof opts === 'object' && opts?.env) || {}) as string[];
    net.unsafeArgs.push(...[...args, ...env].filter(a => /[\0\p{Noncharacter_Code_Point}]/u.test(a)));
    setImmediate(() => (args[0] === '--version'
      ? done(null, { stdout: '2026.09.01\n', stderr: '' })
      : done(new Error('yt-dlp: unavailable'))));
  },
}));

const RUNS = parseInt(process.env.FUZZ_RUNS || '100');
const SEED = process.env.FUZZ_SEED === 'random' ? undefined : parseInt(process.env.FUZZ_SEED || '20261221');
fc.configureGlobal({ ...(SEED === undefined ? {} : { seed: SEED }) });

const { tmp } = useTempStorage('fuzz-tools');
for (const k of ['ANTHROPIC_API_KEY', 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE', 'GROQ_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'AI_PROXY_URL']) {
  delete process.env[k];
}

let init: Awaited<ReturnType<typeof initTestDb>>;
let h: typeof import('../src/mcp/handlers');
let evaluation: typeof import('../src/evaluation/index');

beforeAll(async () => {
  init = await initTestDb();
  h = await import('../src/mcp/handlers');
  evaluation = await import('../src/evaluation/index');
  const db = init.getDb();
  const ch = seedChannel(db, { youtube_id: 'UC_x5XG1OV2P6uZZ5FSM9Ttw', name: 'Chan', handle: '@chan', visibility: 'public' });
  const q = await import('../src/db/queries');
  q.addChannelToGroup(q.createGroup('Tech'), ch);
  seedVideo(db, ch, { youtube_id: 'aaaaaaaaaaa', title: 'One', published_at: '2026-12-01T00:00:00Z', description: 'React tutorial' });
});
afterAll(() => cleanup(tmp, () => init.closeDb()));

// Значення, які модель справді надсилає, і ті, на яких ламається код
const nasty = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 40 }),
  fc.constantFrom('', ' ', '0', '-1', 'null', '%', '_', "'", '"', '\\', '../../etc/passwd', '@', '@chan', '@CHAN', 'tech', '1', 'UC', 'UCLA',
    'UC_x5XG1OV2P6uZZ5FSM9Ttw', 'https://www.youtube.com/@chan', 'https://www.youtube.com/%', '1d', '2w', '0h', '9999y',
    '2026-12-31', '2026-02-31', '2026-13-01', 'tomorrow', 'uk', 'pt-BR', 'aaaaaaaaaaa', 'bbbbbbbbbbb',
    'https://youtu.be/aaaaaaaaaaa', 'http://u:p@1.2.3.4:8080', 'socks4://h', 'http://', 'PL123'),
);
const videoRef = fc.constantFrom('aaaaaaaaaaa', 'bbbbbbbbbbb', 'https://youtu.be/aaaaaaaaaaa');

function valueFor(name: string, p: any): fc.Arbitrary<unknown> {
  if (p.enum) return fc.constantFrom(...p.enum);
  if (/^video_id$/.test(name)) return fc.oneof({ weight: 4, arbitrary: videoRef }, { weight: 1, arbitrary: nasty });
  switch (Array.isArray(p.type) ? p.type[0] : p.type) {
    case 'boolean': return name === 'confirm' ? fc.constant(true) : fc.boolean();
    case 'number':
    case 'integer': return fc.oneof(fc.integer({ min: 1, max: 60 }), fc.constantFrom(0, -1, 1.5, 1e9, Number.MAX_SAFE_INTEGER));
    case 'array': return fc.array(valueFor(name === 'video_ids' ? 'video_id' : '', p.items ?? { type: 'string' }), { maxLength: 4 });
    default: return nasty;
  }
}

function argsFor(tool: any): fc.Arbitrary<Record<string, unknown>> {
  const props = tool.inputSchema.properties ?? {};
  return fc.record(
    Object.fromEntries(Object.entries(props).map(([k, p]) => [k, valueFor(k, p)])),
    { requiredKeys: tool.inputSchema.required ?? [] },
  ) as fc.Arbitrary<Record<string, unknown>>;
}

/** Помилка самого ytome, а не зрозуміла відмова */
const isBug = (e: unknown) => {
  const err = e as Error & { code?: string };
  return ['TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'SqliteError'].includes(err?.name)
    || /is not a function|Cannot read prop|undefined \(reading|SQLITE_|Invalid time value/.test(String(err?.message));
};

// Файлова система за межами tmp і довгі повні перевірки — поза цим тестом
const SKIP = new Set(['doctor']);

const { TOOLS } = await import('../src/mcp/handlers');

/** Відповіді мережі: збій, порожньо, елементи без необов'язкових полів, не той формат */
const replies = fc.constantFrom<unknown[]>(
  undefined, null, 'text', {}, { items: [] }, { items: [{}] },
  { items: [{ snippet: {}, statistics: {}, contentDetails: {}, status: {} }] },
  { items: [{ snippet: { title: 'T', publishedAt: 'not a date', resourceId: {}, topLevelComment: {} }, contentDetails: { duration: 'P' } }] },
);

describe('every MCP tool on arbitrary arguments', () => {
  it.each(TOOLS.filter(t => !SKIP.has(t.name)).map(t => [t.name, t] as const))('%s answers or refuses, and never breaks inside', async (name, tool) => {
    await fc.assert(fc.asyncProperty(argsFor(tool), replies, async (args, reply) => {
      net.reply = reply;
      let failure: unknown;
      try {
        const r = await h.handleTool(name, args);
        const text = r.content[0].text;
        if (r.isError) failure = new Error(text);
      } catch (e) {
        failure = e;
      }
      if (failure === undefined) return;
      expect((failure as Error).message).toBeTruthy();
      expect((failure as Error).message).not.toMatch(/Unknown tool/);
      if (isBug(failure)) throw new Error(`${name}(${JSON.stringify(args)}): ${(failure as Error).stack}`);
    }), { numRuns: Math.max(10, Math.round(RUNS / 5)) });
  }, 120_000);

  it('passed nothing dangerous to child processes', () => {
    expect(net.unsafeArgs).toEqual([]);
  });

  it('left nothing outside the storage folder', () => {
    expect(fs.readdirSync(tmp)).toEqual(['storage']);
    expect(fs.existsSync(path.join(tmp, 'storage'))).toBe(true);
  });
});

describe('evaluation on arbitrary metadata and AI replies', () => {
  it('scores stay within their limits, topics are a list of strings', async () => {
    const aiText = fc.oneof(
      fc.jsonValue({ maxDepth: 2 }).map(v => JSON.stringify(v)),
      fc.record({ score: fc.jsonValue({ maxDepth: 1 }), topics: fc.jsonValue({ maxDepth: 2 }), audience: fc.jsonValue({ maxDepth: 1 }) }).map(v => JSON.stringify(v)),
      fc.string({ maxLength: 40 }),
    );
    const count = fc.option(fc.nat(2 ** 40), { nil: undefined });
    await fc.assert(fc.asyncProperty(aiText, fc.string({ unit: 'binary', maxLength: 60 }), fc.string({ maxLength: 80 }),
      fc.date({ min: new Date('2005-01-01'), max: new Date('2030-01-01'), noInvalidDate: true }), count, count, async (reply, title, description, d, views, likes) => {
        net.reply = { message: { content: reply } };
        const r = await evaluation.evaluateVideo({
          youtube_id: 'aaaaaaaaaaa', title, description, published_at: d.toISOString(),
          view_count: views, like_count: likes, has_captions: false,
        });
        const { total, freshness, quality, relevance, tech_currency } = r.score;
        for (const [v, max] of [[total, 100], [freshness, 30], [quality, 30], [relevance, 20], [tech_currency, 20]]) {
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(max);
        }
        expect(r.ai_topics === undefined || r.ai_topics.every(t => typeof t === 'string')).toBe(true);
        expect(r.ai_audience === undefined || typeof r.ai_audience === 'string').toBe(true);
      }), { numRuns: RUNS });
  }, 60_000);
});
