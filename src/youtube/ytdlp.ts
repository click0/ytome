import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import { getNextProxy, getProxyMode } from '../proxy/manager';
import { createLogger } from '../logger';
import { redactCredentials, safeErrorMessage } from '../redact';
import { assertVideoId, isVideoId } from './ids';
import { decodeEntities, UNSAFE_FOR_OS } from '../text';
import { envInt } from '../env';

const execFileAsync = promisify(execFile);
const log = createLogger('ytdlp');

const STORAGE_PATH = process.env.STORAGE_PATH || './storage';
const UNSAFE_CHARS = new RegExp(UNSAFE_FOR_OS.source, 'gu');
const YTDLP_BIN    = process.env.YTDLP_BIN    || 'yt-dlp'; // або повний шлях
// З ретраями та backoff великий файл може качатись довше — 30 хв за замовчуванням
const DOWNLOAD_TIMEOUT_MS = envInt('YTDLP_TIMEOUT_MIN', 30, { max: 24 * 60 }) * 60 * 1000;

/**
 * Вбудована надійність yt-dlp: докачка обірваних файлів,
 * ретраї запитів і фрагментів (DASH) з експоненційним backoff.
 */
const RESILIENCE_ARGS = [
  '--continue',
  '--retries', '10',
  '--fragment-retries', '10',
  '--retry-sleep', 'exp=1:120',
];

// =============================================
// JS-середовище (YouTube вимагає його з yt-dlp 2025.11.12)
// =============================================

/** Версія, з якої yt-dlp має --js-runtimes */
export const JS_RUNTIMES_SINCE: [number, number, number] = [2025, 11, 12];

/** "2025.11.12" / "2025.11.12.1" / нічна "2025.11.12.232920" → [рік, місяць, день] */
export function parseYtDlpVersion(version?: string): [number, number, number] | null {
  const m = version?.trim().match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:\.\d+)?$/);
  return m ? [parseInt(m[1]), parseInt(m[2]), parseInt(m[3])] : null;
}

function versionAtLeast(v: [number, number, number], min: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i];
  return true;
}

/** Повний шлях до програми в PATH (з PATHEXT на Windows) або null */
export function findExecutable(name: string): string | null {
  const exts = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';')]
    : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* немає — далі */ }
    }
  }
  return null;
}

/**
 * Аргументи JS-середовища для yt-dlp. Без нього YouTube віддає лише частину
 * форматів або нічого. deno yt-dlp вмикає сам, Node — лише явно, тож за
 * замовчуванням передаємо той Node, на якому працює ytome.
 * YTDLP_JS_RUNTIME: auto (за замовч.) | none | deno | node | bun | quickjs | <назва>:<шлях>
 */
export function jsRuntimeArgs(version?: string): string[] {
  const setting = (process.env.YTDLP_JS_RUNTIME || 'auto').trim();
  if (setting === 'none') return [];
  const v = parseYtDlpVersion(version);
  if (!v || !versionAtLeast(v, JS_RUNTIMES_SINCE)) return [];   // старий yt-dlp не знає параметра
  if (setting !== 'auto') return ['--js-runtimes', setting];
  if (findExecutable('deno')) return [];                        // deno увімкнений за замовчуванням
  return ['--js-runtimes', `node:${process.execPath}`];
}

// =============================================
// Типи
// =============================================

export type DownloadFormat = 'audio' | 'video' | 'video_hd';

export interface DownloadOptions {
  format?:     DownloadFormat;
  outDir?:     string;
  subtitles?:  boolean;      // завантажити субтитри
  lang?:       string;       // мова субтитрів ('uk', 'en', 'auto')
  cookiePath?: string;       // cookies.txt профілю (Netscape format)
}

export interface DownloadResult {
  filePath:   string;
  format:     string;
  fileSize:   number;
  duration?:  number;
}

// =============================================
// Побудова аргументів yt-dlp
// =============================================

function buildArgs(videoId: string, opts: DownloadOptions, version?: string): string[] {
  const format = opts.format || 'audio';
  const outDir = opts.outDir || path.join(STORAGE_PATH, 'media', format);

  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const outTemplate = path.join(outDir, '%(id)s.%(ext)s');

  const args: string[] = [
    `https://www.youtube.com/watch?v=${assertVideoId(videoId)}`,
    ...BASE_ARGS,
    '--no-playlist',
    '--output', outTemplate,
    '--no-warnings',
    '--quiet',
    '--print', 'after_move:filepath',   // виводить фінальний шлях
    ...RESILIENCE_ARGS,
    ...jsRuntimeArgs(version),
  ];

  // Формат
  switch (format) {
    case 'audio':
      args.push('-x', '--audio-format', 'mp3', '--audio-quality', '192K');
      break;
    case 'video':
      args.push('-f', 'bestvideo[height<=720]+bestaudio/best[height<=720]', '--merge-output-format', 'mp4');
      break;
    case 'video_hd':
      args.push('-f', 'bestvideo+bestaudio/best', '--merge-output-format', 'mp4');
      break;
  }

  // Субтитри
  if (opts.subtitles) {
    const lang = safeLang(opts.lang);
    args.push(
      '--write-subs', '--write-auto-subs',          // ручні мають перевагу над автоматичними
      '--sub-langs', subLangPattern(lang),
      '--sub-format', 'vtt',
      '--convert-subs', 'srt',
    );
  }

  // ── Cookies (профіль) ───────────────────────
  if (opts.cookiePath && fs.existsSync(opts.cookiePath)) {
    args.push('--cookies', opts.cookiePath);
  }

  return args;
}

/**
 * Середовище процесу yt-dlp. Проксі — через HTTPS_PROXY/HTTP_PROXY, а не --proxy:
 * командний рядок (з паролем проксі) бачить будь-який локальний користувач у ps.
 */
function ytdlpEnv(): NodeJS.ProcessEnv {
  const proxy = buildProxyArg();
  if (!proxy) return process.env;
  return {
    ...process.env,
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy,
    NO_PROXY: '', no_proxy: '',
  };
}

/** Код мови для yt-dlp: лише ISO (ще й іде в ім'я файлу й у регулярний вираз --sub-langs) */
function safeLang(lang?: string): string {
  return lang && lang !== 'all' && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(lang) ? lang : 'en';
}

/** --sub-langs — регулярні вирази на всю назву: "uk" і регіональні варіанти "uk-…" */
function subLangPattern(lang: string): string {
  return `${lang},${lang}-.*`;
}

/** Спільні аргументи: чужий конфіг yt-dlp (--download-archive тощо) не впливає на ytome */
const BASE_ARGS = ['--ignore-config'];

/**
 * Отримати проксі-рядок у форматі, який розуміє yt-dlp.
 * yt-dlp приймає: http://host:port, socks5://host:port
 * Fallback: якщо всі проксі недоступні і режим = fallback → без проксі
 */
function buildProxyArg(): string | null {
  const mode = getProxyMode();
  if (mode === 'disabled') return null;

  const proxy = getNextProxy();

  if (!proxy) {
    if (mode === 'fallback') {
      log.warn('no healthy proxy, using direct connection (fallback)');
      return null;
    }
    throw new Error('yt-dlp: no healthy proxy available and fallback is disabled');
  }

  // yt-dlp розуміє повний URL проксі
  return proxy.url;
}

// =============================================
// Перевірка наявності yt-dlp
// =============================================

export async function checkYtDlp(): Promise<{ available: boolean; version?: string }> {
  try {
    const { stdout } = await execFileAsync(YTDLP_BIN, ['--version'], { timeout: 15_000 });
    return { available: true, version: stdout.trim() };
  } catch {
    return { available: false };
  }
}

// =============================================
// Завантаження
// =============================================

export async function downloadVideo(
  videoId: string,
  opts: DownloadOptions = {}
): Promise<DownloadResult> {

  const check = await checkYtDlp();
  if (!check.available) {
    throw new Error(
      `yt-dlp not found. Install from https://github.com/yt-dlp/yt-dlp or set YTDLP_BIN in .env`
    );
  }

  const args     = buildArgs(videoId, opts, check.version);
  const format   = opts.format || 'audio';

  const env = ytdlpEnv();
  log.info({ videoId, format, proxy: env !== process.env }, 'downloading');

  let stdout: string, stderr: string;
  try {
    ({ stdout, stderr } = await execFileAsync(YTDLP_BIN, args, { timeout: DOWNLOAD_TIMEOUT_MS, env }));
  } catch (e) {
    // Повідомлення execFile містить увесь командний рядок, зокрема --proxy з паролем
    throw new Error(safeErrorMessage(e));
  }

  // --print after_move:filepath виводить шлях у stdout
  const lines = stdout.trim().split('\n');
  const lastLine = lines[lines.length - 1];
  if (!lastLine) {
    throw new Error(`yt-dlp produced no output.\nstderr: ${redactCredentials(stderr)}`);
  }
  const filePath = lastLine.trim();

  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`yt-dlp completed but output file not found.\nstderr: ${redactCredentials(stderr)}`);
  }

  const stat = fs.statSync(filePath);

  return {
    filePath,
    format,
    fileSize: stat.size,
  };
}

// =============================================
// Отримати тільки субтитри (для транскрипцій)
// =============================================

export interface DownloadedSubtitles {
  srt: string;
  language: string;          // мова завантаженого файла, а не та, яку просили
}

/**
 * Субтитри відео. Мову вказано — вона, інакше англійська; не вказано — мова
 * оригіналу ("uk-orig" серед автосубтитрів), інакше англійська.
 */
export async function downloadSubtitles(
  videoId: string,
  requestedLang?: string,
  cookiePath?: string
): Promise<DownloadedSubtitles | null> {
  const lang = safeLang(requestedLang);
  const check = await checkYtDlp();
  if (!check.available) return null;

  const outDir = path.join(STORAGE_PATH, 'transcripts', 'srt');
  const url = `https://www.youtube.com/watch?v=${assertVideoId(videoId)}`;
  fs.mkdirSync(outDir, { recursive: true });
  // Окрема тека на запуск: у спільній лежать .srt попередніх разів, і невдале
  // завантаження видавало б старий файл за щойно отриманий
  const runDir = fs.mkdtempSync(path.join(outDir, '.run-'));

  const args = [
    url,
    ...BASE_ARGS,
    '--no-playlist',
    '--skip-download',
    '--write-subs', '--write-auto-subs',
    '--sub-langs', requestedLang ? `${subLangPattern(lang)},en` : `.*-orig,${subLangPattern('en')}`,
    '--sub-format', 'vtt',
    '--convert-subs', 'srt',
    '--output', path.join(runDir, '%(id)s.%(ext)s'),
    '--quiet',
    '--no-warnings',
    '--retries', '5',
    ...jsRuntimeArgs(check.version),
  ];

  if (cookiePath && fs.existsSync(cookiePath)) {
    args.push('--cookies', cookiePath);
  }

  try {
    const env = ytdlpEnv();
    await execFileAsync(YTDLP_BIN, args, { timeout: 60_000, env });

    // <id>.<мова>.srt: потрібна мова → її регіональний варіант (pt-BR) → англійська
    const langs = fs.readdirSync(runDir)
      .filter(f => f.startsWith(`${videoId}.`) && f.endsWith('.srt'))
      .map(f => f.slice(videoId.length + 1, -'.srt'.length));
    const pick = (l: string) => langs.find(x => x === l) ?? langs.find(x => x.startsWith(`${l}-`));
    const found = (requestedLang ? pick(lang) : langs.find(x => x.endsWith('-orig'))) ?? pick('en');
    if (!found) return null;

    const language = found.replace(/-orig$/, '');
    const saved = path.join(outDir, `${videoId}.${language}.srt`);
    fs.renameSync(path.join(runDir, `${videoId}.${found}.srt`), saved);
    return { srt: fs.readFileSync(saved, 'utf-8'), language };
  } catch (e: any) {
    log.error({ videoId, error: safeErrorMessage(e) }, 'subtitle download failed');
    return null;
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// =============================================
// Пошук відео без квоти YouTube Data API
// =============================================

export interface SearchResult {
  youtube_id:   string;
  title:        string;
  channel?:     string;
  channel_id?:  string;
  duration_sec?: number;
  view_count?:  number;
  url:          string;
}

/**
 * Пошук через yt-dlp ("ytsearchN:") — без API-ключа й квоти (викликів search.list
 * лише 100 на день). Плоский режим: без відкриття кожного відео. Лише за релевантністю:
 * yt-dlp прибрав "ytsearchdate", а сортування за датою в URL пошуку YouTube ігнорує.
 */
export async function searchVideos(query: string, opts: { limit?: number } = {}): Promise<SearchResult[]> {
  const check = await checkYtDlp();
  if (!check.available) {
    throw new Error('yt-dlp not found. Install from https://github.com/yt-dlp/yt-dlp or set YTDLP_BIN in .env');
  }
  const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
  const args = [
    `ytsearch${limit}:${query.replace(UNSAFE_CHARS, ' ')}`,
    ...BASE_ARGS,
    '--flat-playlist', '--dump-single-json',
    '--no-warnings', '--quiet',
    '--retries', '3',
    ...jsRuntimeArgs(check.version),
  ];
  const env = ytdlpEnv();

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(YTDLP_BIN, args, { timeout: 60_000, maxBuffer: 20 * 1024 * 1024, env }));
  } catch (e) {
    throw new Error(safeErrorMessage(e));
  }

  let data: any;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error('yt-dlp returned unreadable search results');
  }
  return (data.entries || [])
    .filter((e: any) => typeof e?.id === 'string' && isVideoId(e.id) && (e.ie_key === undefined || e.ie_key === 'Youtube'))
    .map((e: any): SearchResult => ({
      youtube_id: e.id,
      title: e.title || 'Untitled',
      channel: e.channel ?? e.uploader ?? undefined,
      channel_id: e.channel_id ?? undefined,
      duration_sec: typeof e.duration === 'number' ? Math.round(e.duration) : undefined,
      view_count: typeof e.view_count === 'number' ? e.view_count : undefined,
      url: `https://youtube.com/watch?v=${e.id}`,
    }));
}

// =============================================
// Аудіо для розпізнавання (Whisper)
// =============================================

/**
 * Лише аудіодоріжка в outDir (без перекодування — це робить ffmpeg).
 * Відео довші за maxDurationSec yt-dlp пропускає, не завантажуючи.
 */
export async function downloadAudioForTranscription(
  videoId: string,
  outDir: string,
  opts: { cookiePath?: string; maxDurationSec?: number } = {},
): Promise<string> {
  const check = await checkYtDlp();
  if (!check.available) {
    throw new Error('yt-dlp not found. Install from https://github.com/yt-dlp/yt-dlp or set YTDLP_BIN in .env');
  }

  const args = [
    `https://www.youtube.com/watch?v=${assertVideoId(videoId)}`,
    ...BASE_ARGS,
    '--no-playlist',
    '-f', 'bestaudio/best',
    '--output', path.join(outDir, '%(id)s.%(ext)s'),
    '--no-warnings',
    '--quiet',
    '--print', 'after_move:filepath',
    ...RESILIENCE_ARGS,
    ...jsRuntimeArgs(check.version),
  ];
  if (opts.maxDurationSec) args.push('--match-filter', `duration <=? ${opts.maxDurationSec}`);
  if (opts.cookiePath && fs.existsSync(opts.cookiePath)) args.push('--cookies', opts.cookiePath);
  const env = ytdlpEnv();

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(YTDLP_BIN, args, { timeout: DOWNLOAD_TIMEOUT_MS, env }));
  } catch (e) {
    throw new Error(safeErrorMessage(e));
  }
  const filePath = stdout.trim().split('\n').pop()?.trim();
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(opts.maxDurationSec
      ? `audio not downloaded (video longer than ${Math.round(opts.maxDurationSec / 60)} min, or unavailable)`
      : 'audio not downloaded');
  }
  return filePath;
}

// =============================================
// Парсер SRT
// =============================================

export interface SubtitleCue {
  start: number;             // секунди
  dur:   number;
  text:  string;
}

const SRT_TIMING = /^\s*(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
/** Теги форматування SRT/VTT і позиція {\an8}; "x < 5" чи "a<b" лишаються текстом */
const SUBTITLE_TAGS = /<\/?(?:[ibus]|ruby|rt)>|<\/?(?:c|v|lang)(?:[.\s][^<>]*)?>|<\/?font(?:\s[^<>]*)?>|<\d+:\d{2}(?::\d{2})?\.\d{3}>|\{\\an?\d+\}/gi;

const cleanSubtitleLine = (line: string) =>
  decodeEntities(line.replace(SUBTITLE_TAGS, '')).replace(/\s+/g, ' ').trim();

/**
 * SRT → репліки з часом. Межі реплік визначають рядки "час --> час", тож рядок
 * із самого числа ("2024") чи з часом у тексті не губиться. Автосубтитри YouTube
 * «рухомі»: кожна репліка повторює попередній рядок — такі повтори прибираємо.
 */
export function parseSrt(srt: string): SubtitleCue[] {
  const lines = srt.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const at = lines.flatMap((l, i) => (SRT_TIMING.test(l) ? [i] : []));
  const sec = (h: string | undefined, m: string, s: string, ms: string) =>
    parseInt(h || '0') * 3600 + parseInt(m) * 60 + parseInt(s) + parseInt(ms.padEnd(3, '0')) / 1000;

  const cues: SubtitleCue[] = [];
  let prevEnd = -1;
  let prevLine = '';
  at.forEach((lineNo, i) => {
    const m = lines[lineNo].match(SRT_TIMING)!;
    const start = sec(m[1], m[2], m[3], m[4]);
    const end = Math.max(start, sec(m[5], m[6], m[7], m[8]));
    let body = lines.slice(lineNo + 1, at[i + 1]);
    // Останній рядок перед наступним часом — номер наступної репліки
    if (i + 1 < at.length && /^\s*\d+\s*$/.test(body[body.length - 1] ?? '')) body = body.slice(0, -1);

    let text = body.map(cleanSubtitleLine).filter(Boolean);
    // Впритул до попередньої й починається з її останнього рядка — «рухомі» субтитри
    if (start <= prevEnd + 0.05 && text[0] === prevLine) text = text.slice(1);
    prevEnd = Math.max(prevEnd, end);
    if (text.length === 0) return;
    prevLine = text[text.length - 1];
    cues.push({ start, dur: Math.round((end - start) * 1000) / 1000, text: text.join(' ') });
  });
  return cues;
}

/** SRT → суцільний текст; без жодного рядка з часом — просто очищений текст */
export function srtToText(srt: string): string {
  const cues = parseSrt(srt);
  return (cues.length ? cues.map(c => c.text) : srt.split(/\r\n|\r|\n/).map(cleanSubtitleLine).filter(Boolean)).join(' ');
}
