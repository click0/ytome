/**
 * Міграція 008: channels.is_subscribed — відписка без втрати архіву.
 *
 * Рядок каналу видалити не можна: на нього посилаються відео з транскриптами,
 * підсумками й завантаженими файлами. Відписаний канал лише не перевіряється
 * і не показується у списку, стрічці та експорті підписок.
 */
import { getDb } from './init';
import { createLogger } from '../logger';

const log = createLogger('migrate');

export function migrate008(): void {
  const db = getDb();

  const cols = db.prepare('PRAGMA table_info(channels)').all() as Array<{ name: string }>;
  if (!cols.some(c => c.name === 'is_subscribed')) {
    db.exec('ALTER TABLE channels ADD COLUMN is_subscribed BOOLEAN NOT NULL DEFAULT 1');
  }

  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_version', '8')`).run();
  log.info('migration 008 applied: channels.is_subscribed');
}

if (require.main === module) {
  migrate008();
}
