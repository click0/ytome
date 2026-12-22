import fs from 'fs';
import path from 'path';
import { getChannels, getGroups, getGroupMemberships } from '../db/queries';
import { decodeEntities, escapeXmlAttr } from '../text';

const STORAGE_PATH = process.env.STORAGE_PATH || './storage';
const EXPORTS_DIR  = path.join(STORAGE_PATH, 'exports');

function ensureExportsDir() {
  if (!fs.existsSync(EXPORTS_DIR)) fs.mkdirSync(EXPORTS_DIR, { recursive: true });
}

// =============================================
// OPML export
// =============================================

/**
 * OPML 2.0 — совместим с:
 * - Feedly, Inoreader, NewsBlur (RSS-ридеры)
 * - Можно импортировать в другой экземпляр ytome
 * - YouTube каналы как RSS: https://www.youtube.com/feeds/videos.xml?channel_id=UC...
 */
export function exportOPML(options: {
  visibility?: 'public' | 'private' | 'all';
  includeGroups?: boolean;
  filename?: string;
}): { path: string; content: string; count: number } {

  const { visibility = 'public', includeGroups = true } = options;

  const channels = getChannels(visibility === 'all' ? undefined : visibility);
  const groups   = includeGroups ? getGroups() : [];

  const now = new Date().toUTCString();

  // Карта: channelId → назви груп
  const channelGroupMap = new Map<number, string[]>();
  if (includeGroups) {
    for (const m of getGroupMemberships()) {
      channelGroupMap.set(m.channel_id, [...(channelGroupMap.get(m.channel_id) || []), m.group_name]);
    }
  }

  // Генерируем OPML
  function channelOutline(ch: any): string {
    const rssUrl  = `https://www.youtube.com/feeds/videos.xml?channel_id=${ch.youtube_id}`;
    const htmlUrl = ch.handle
      ? `https://www.youtube.com/@${encodeURIComponent(ch.handle.replace('@', ''))}`
      : `https://www.youtube.com/channel/${ch.youtube_id}`;

    const escapedName = escapeXmlAttr(ch.name);

    return [
      `    <outline`,
      `      type="rss"`,
      `      text="${escapedName}"`,
      `      title="${escapedName}"`,
      `      xmlUrl="${rssUrl}"`,
      `      htmlUrl="${htmlUrl}"`,
      `      visibility="${ch.visibility}"`,
      `      youtubeId="${ch.youtube_id}"`,
      ch.handle ? `      handle="${escapeXmlAttr(ch.handle)}"` : '',
      ch.notes  ? `      notes="${escapeXmlAttr(ch.notes)}"` : '',
      `    />`,
    ].filter(Boolean).join('\n');
  }

  let body: string;

  if (includeGroups && groups.length > 0) {
    // Группируем публичные каналы по группам
    const groupedChannelIds = new Set<number>();

    const groupBlocks = groups
      .filter(g => visibility === 'all' || g.visibility === visibility)
      .map(g => {
        const members = channels.filter((ch: any) => channelGroupMap.get(ch.id)?.includes(g.name));
        if (members.length === 0) return '';
        members.forEach((ch: any) => groupedChannelIds.add(ch.id));
        return [
          `  <outline text="${escapeXmlAttr(g.name)}" title="${escapeXmlAttr(g.name)}">`,
          ...members.map(channelOutline),
          `  </outline>`,
        ].join('\n');
      })
      .filter(Boolean);

    // Каналы не в группах — в корень
    const ungrouped = channels
      .filter((ch: any) => !groupedChannelIds.has(ch.id))
      .map(channelOutline);

    body = [...groupBlocks, ...ungrouped].join('\n');
  } else {
    body = channels.map(channelOutline).join('\n');
  }

  const content = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>YouTube Archive — Subscriptions</title>
    <dateCreated>${now}</dateCreated>
    <dateModified>${now}</dateModified>
    <ownerName>ytome</ownerName>
    <docs>http://opml.org/spec2.opml</docs>
  </head>
  <body>
${body}
  </body>
</opml>`;

  ensureExportsDir();
  const filename = options.filename || `subscriptions-${Date.now()}.opml`;
  const outPath  = path.join(EXPORTS_DIR, filename);
  fs.writeFileSync(outPath, content, 'utf-8');

  return { path: outPath, content, count: channels.length };
}

// =============================================
// JSON export
// =============================================

export function exportJSON(options: {
  visibility?: 'public' | 'private' | 'all';
  filename?: string;
}): { path: string; count: number } {

  const { visibility = 'all' } = options;
  const channels = getChannels(visibility === 'all' ? undefined : visibility);
  const groups   = getGroups();

  const payload = {
    exported_at:   new Date().toISOString(),
    version:       '0.2',
    total_channels: channels.length,
    channels: channels.map((ch: any) => ({
      youtube_id:       ch.youtube_id,
      handle:           ch.handle,
      name:             ch.name,
      visibility:       ch.visibility,
      notes:            ch.notes,
      tags:             ch.tags ? JSON.parse(ch.tags) : null,
      subscriber_count: ch.subscriber_count,
      added_at:         ch.added_at,
    })),
    groups: groups.map((g: any) => ({
      id:         g.id,
      name:       g.name,
      visibility: g.visibility,
    })),
  };

  ensureExportsDir();
  const filename = options.filename || `subscriptions-${Date.now()}.json`;
  const outPath  = path.join(EXPORTS_DIR, filename);
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf-8');

  return { path: outPath, count: channels.length };
}

// =============================================
// Import from OPML (обратная совместимость)
// =============================================

/** Атрибути тегу, що починається з позиції from: подвійні чи одинарні лапки, ">" у значенні дозволено */
function readAttributes(xml: string, from: number): { attrs: Map<string, string>; end: number } {
  const attr = /\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  attr.lastIndex = from;
  const attrs = new Map<string, string>();
  let end = from;
  for (let m = attr.exec(xml); m; m = attr.exec(xml)) {
    attrs.set(m[1].toLowerCase(), decodeEntities(m[2] ?? m[3]));
    end = attr.lastIndex;
  }
  return { attrs, end };
}

/**
 * Канали з OPML: власний експорт ytome (youtubeId) і файли RSS-читачів (Feedly,
 * Inoreader, NewsBlur) — у них ID каналу лише в адресі фіду. Канал із кількох
 * груп — один раз: кожен зайвий коштував би одиницю квоти при імпорті.
 */
export function parseOPML(content: string): Array<{
  youtube_id: string;
  handle?: string;
  name: string;
  visibility?: 'public' | 'private';
  notes?: string;
}> {
  const results = new Map<string, ReturnType<typeof parseOPML>[number]>();
  const tag = /<outline(?=\s)/gi;

  while (tag.exec(content) !== null) {
    const { attrs, end } = readAttributes(content, tag.lastIndex);
    tag.lastIndex = Math.max(end, tag.lastIndex);

    const id = attrs.get('youtubeid')
      || attrs.get('xmlurl')?.match(/[?&]channel_id=(UC[\w-]{22})(?![\w-])/)?.[1]
      || attrs.get('htmlurl')?.match(/youtube\.com\/channel\/(UC[\w-]{22})(?![\w-])/)?.[1];
    if (!id || results.has(id)) continue;

    const visibility = attrs.get('visibility');
    results.set(id, {
      youtube_id: id,
      handle:     attrs.get('handle'),
      name:       attrs.get('text') || attrs.get('title') || 'Unknown',
      // без атрибута — undefined: тоді import_opml застосує default_visibility
      visibility: visibility === 'public' || visibility === 'private' ? visibility : undefined,
      notes:      attrs.get('notes') || undefined,
    });
  }

  return [...results.values()];
}
