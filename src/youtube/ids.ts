/**
 * ID відео YouTube: рівно 11 символів [A-Za-z0-9_-].
 *
 * Значення без перевірки потрапляло в https://www.youtube.com/watch?v=${id};
 * "&list=UU…" перетворювало це на завантаження всього плейлиста каналу
 * (yt-dlp ігнорує --no-playlist, коли v порожній).
 */
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const IN_URL = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/|\/v\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/;

export function isVideoId(value: string): boolean {
  return VIDEO_ID.test(value);
}

/** ID з ID або URL відео; null — якщо це не відео YouTube */
export function extractVideoId(input: string): string | null {
  const v = input.trim();
  if (VIDEO_ID.test(v)) return v;
  const m = v.match(IN_URL);
  return m ? m[1] : null;
}

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;

/** Посилання на канал: ID, @handle або старе ім'я /user/… */
export type ChannelRef = { id: string } | { handle: string } | { username: string };

/**
 * ID каналу, @handle (з "@" чи без) або посилання на канал. ID — рівно UC + 22 символи:
 * перевірка лише префікса "UC" шукала б @UCLA як ID і не знаходила.
 */
export function parseChannelRef(input: string): ChannelRef {
  let v = input.trim();
  const url = v.match(/^(?:https?:\/\/)?(?:[\w-]+\.)*youtube\.com\/(@[^/?#\s]+|(?:channel|user|c)\/[^/?#\s]+)/i);
  if (url) {
    v = url[1];
    try { v = decodeURIComponent(v); } catch { /* не %-кодування — лишаємо як є */ }
  }
  const [, kind, name] = v.match(/^(channel|user|c)\/(.+)$/i) ?? [];
  if (kind?.toLowerCase() === 'user') return { username: name };
  if (name) v = name;
  return CHANNEL_ID.test(v) ? { id: v } : { handle: v.replace(/^@/, '') };
}

/** Для коду, що отримує ID ззовні: кидає, якщо ID некоректний */
export function assertVideoId(value: string): string {
  if (!VIDEO_ID.test(value)) throw new Error(`Invalid YouTube video ID: ${JSON.stringify(value.slice(0, 40))}`);
  return value;
}
