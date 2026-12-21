/**
 * ensureSchema: свіжа база отримує всі таблиці без ручних міграцій,
 * актуальна — не змінюється.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { useTempStorage, cleanup } from './helpers/temp-db';

const { tmp } = useTempStorage('schema');
let closeDb: (() => void) | undefined;

afterAll(() => cleanup(tmp, closeDb));

describe('ensureSchema', () => {
  it('creates the full schema on a fresh database, then is a no-op', async () => {
    const init = await import('../src/db/init');
    closeDb = init.closeDb;
    const schema = await import('../src/db/schema');
    expect(schema.currentSchemaVersion()).toBe(0);
    expect(schema.ensureSchema()).toBe(true);
    expect(schema.currentSchemaVersion()).toBe(schema.SCHEMA_VERSION);
    const tables = (init.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as any[]).map(t => t.name);
    expect(tables).toEqual(expect.arrayContaining([
      'channels', 'videos', 'transcripts', 'watch_later', 'comments', 'quota_daily', 'proxies',
      'filter_rules', 'profiles', 'music_playlists', 'sheet_exports', 'summaries',
    ]));
    expect(schema.ensureSchema()).toBe(false);
  });
});

describe('migration 008 on an existing database', () => {
  it('keeps every channel subscribed and can run twice', async () => {
    const init = await import('../src/db/init');
    const schema = await import('../src/db/schema');
    const { migrate008 } = await import('../src/db/migrate-008');
    const db = init.getDb();
    // база версії 7: колонки ще немає
    db.exec('ALTER TABLE channels DROP COLUMN is_subscribed');
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_version', '7')").run();
    db.prepare("INSERT INTO channels (youtube_id, name) VALUES ('UCold', 'Old')").run();

    expect(schema.ensureSchema()).toBe(true);
    migrate008();
    expect(schema.currentSchemaVersion()).toBe(8);
    expect(db.prepare('SELECT youtube_id, is_subscribed FROM channels').all()).toEqual([{ youtube_id: 'UCold', is_subscribed: 1 }]);
  });
});
