import axios from 'axios';
import { getDb } from '../db/init';
import { safeErrorMessage } from '../redact';

// =============================================
// Типи
// =============================================

export type ProxyProtocol = 'http' | 'https' | 'socks5';

export interface ProxyConfig {
  id:        number;
  url:       string;        // повний URL: socks5://user:pass@host:port
  protocol:  ProxyProtocol;
  host:      string;
  port:      number;
  username?: string;
  password?: string;
  label?:    string;        // назва для зручності
  enabled:   boolean;
  healthy:   boolean;       // остання перевірка
  fail_count: number;       // підряд невдалих перевірок
  last_used_at?:  string;
  last_check_at?: string;
  last_error?:    string;
}

// Режими використання проксі
export type ProxyMode =
  | 'disabled'    // прямий доступ
  | 'single'      // завжди перший активний
  | 'rotation'    // round-robin між здоровими
  | 'fallback';   // пряме з'єднання якщо всі проксі недоступні

let _rotationIndex = 0;

// =============================================
// Схема БД (викликається з migrate-004)
// =============================================

export function createProxyTable(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS proxies (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      url           TEXT    NOT NULL UNIQUE,
      protocol      TEXT    NOT NULL DEFAULT 'http'
                            CHECK(protocol IN ('http','https','socks5')),
      host          TEXT    NOT NULL,
      port          INTEGER NOT NULL,
      username      TEXT,
      password      TEXT,
      label         TEXT,
      enabled       BOOLEAN NOT NULL DEFAULT 1,
      healthy       BOOLEAN NOT NULL DEFAULT 1,
      fail_count    INTEGER NOT NULL DEFAULT 0,
      last_used_at  DATETIME,
      last_check_at DATETIME,
      last_error    TEXT,
      created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    -- Глобальний режим роботи проксі
    INSERT OR IGNORE INTO settings (key, value) VALUES ('proxy_mode', 'disabled');
  `);
}

// =============================================
// CRUD
// =============================================

export function addProxy(input: {
  url:       string;
  label?:    string;
  enabled?:  boolean;
}): ProxyConfig {
  const parsed = parseProxyUrl(input.url);
  const db = getDb();

  const row = db.prepare(`
    INSERT INTO proxies (url, protocol, host, port, username, password, label, enabled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(url) DO UPDATE SET
      label   = excluded.label,
      enabled = excluded.enabled
    RETURNING *
  `).get(
    input.url.trim(),
    parsed.protocol,
    parsed.host,
    parsed.port,
    parsed.username || null,
    parsed.password || null,
    input.label || null,
    input.enabled !== false ? 1 : 0,
  ) as any;

  return rowToProxy(row);
}

export function removeProxy(id: number): boolean {
  return getDb().prepare('DELETE FROM proxies WHERE id = ?').run(id).changes > 0;
}

export function setProxyEnabled(id: number, enabled: boolean): void {
  const db = getDb();
  db.prepare('UPDATE proxies SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
}

export function listProxies(): ProxyConfig[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM proxies ORDER BY id').all() as any[];
  return rows.map(rowToProxy);
}

const PROXY_MODES: readonly ProxyMode[] = ['disabled', 'single', 'rotation', 'fallback'];

/**
 * Режим проксі: вибраний через proxy_set_mode, інакше PROXY_MODE з .env. Раніше
 * PROXY_MODE не читався зовсім: з PROXY_MODE=single трафік ішов напряму.
 */
export function getProxyMode(): ProxyMode {
  const rows = getDb().prepare(
    "SELECT key, value FROM settings WHERE key IN ('proxy_mode', 'proxy_mode_chosen')"
  ).all() as Array<{ key: string; value: string }>;
  const stored = (rows.find(r => r.key === 'proxy_mode')?.value as ProxyMode) || 'disabled';
  // 'disabled' без позначки вибору — лише початкове значення з міграції
  if (stored !== 'disabled' || rows.some(r => r.key === 'proxy_mode_chosen')) return stored;
  const env = (process.env.PROXY_MODE || '').trim().toLowerCase() as ProxyMode;
  if (!env || PROXY_MODES.includes(env)) return env || 'disabled';
  // Одруківка не повинна тихо пустити трафік напряму
  throw new Error(`PROXY_MODE="${env}" in .env is not valid: use ${PROXY_MODES.join(', ')}`);
}

export function setProxyMode(mode: ProxyMode): void {
  const set = getDb().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  set.run('proxy_mode', mode);
  set.run('proxy_mode_chosen', '1');
}

// =============================================
// Вибір проксі (rotation / single / fallback)
// =============================================

export function getNextProxy(): ProxyConfig | null {
  const mode = getProxyMode();
  if (mode === 'disabled') return null;

  const db      = getDb();
  const healthy = db.prepare(
    'SELECT * FROM proxies WHERE enabled = 1 AND healthy = 1 ORDER BY id'
  ).all() as any[];

  if (healthy.length === 0) return null;

  if (mode === 'single' || mode === 'fallback') {
    return rowToProxy(healthy[0]);
  }

  // rotation — round-robin
  _rotationIndex = _rotationIndex % healthy.length;
  const chosen = rowToProxy(healthy[_rotationIndex]);
  _rotationIndex++;
  return chosen;
}

/**
 * Проксі для запиту або null (пряме з'єднання). У режимах single / rotation
 * без жодного здорового проксі — помилка, а не тихе пряме з'єднання з IP
 * сервера (з cookies профілю). Пряме з'єднання як запасне — лише в fallback.
 */
export function selectProxy(): ProxyConfig | null {
  const mode = getProxyMode();
  const proxy = getNextProxy();
  if (!proxy && (mode === 'single' || mode === 'rotation')) {
    throw new Error(`No healthy proxy available (proxy mode "${mode}"). Run proxy_test, add a proxy, ` +
      'or switch to proxy_set_mode fallback / disabled');
  }
  return proxy;
}

// =============================================
// Створення HTTP-агента для axios / googleapis
// =============================================

export async function buildAgent(proxy: ProxyConfig | null): Promise<any> {
  if (!proxy) return undefined;

  if (proxy.protocol === 'socks5') {
    const { SocksProxyAgent } = await import('socks-proxy-agent');
    return new SocksProxyAgent(proxy.url);
  }
  const { HttpsProxyAgent } = await import('https-proxy-agent');
  return new HttpsProxyAgent(proxy.url);
}

/**
 * Повертає конфіг для axios з проксі-агентом.
 * Використовувати як: axios.get(url, axiosProxyConfig())
 */
export async function axiosProxyConfig(): Promise<object> {
  const proxy = selectProxy();
  if (!proxy) return {};

  const agent = await buildAgent(proxy);
  markUsed(proxy.id);

  return {
    httpAgent:  agent,
    httpsAgent: agent,
    proxy:      false,
  };
}

/**
 * Конфіг для googleapis (передається як httpOptions).
 */
export async function googleApiProxyConfig(): Promise<{ agent?: any }> {
  const proxy = selectProxy();
  if (!proxy) return {};
  markUsed(proxy.id);
  return { agent: await buildAgent(proxy) };
}

// =============================================
// Health check
// =============================================

export async function checkProxyHealth(
  proxy: ProxyConfig,
  testUrl = 'https://www.youtube.com/robots.txt'
): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  const agent = await buildAgent(proxy);
  const start = Date.now();

  try {
    await axios.get(testUrl, {
      httpAgent:  agent,
      httpsAgent: agent,
      proxy:      false,
      timeout:    8000,
      // timeout axios не охоплює рукостискання з проксі — проксі, що мовчить, висів би вічно
      signal:     AbortSignal.timeout(10_000),
    });
    const latencyMs = Date.now() - start;
    markHealthy(proxy.id, true);
    return { ok: true, latencyMs };
  } catch (e: any) {
    const msg = e?.code === 'ERR_CANCELED' || e?.name === 'CanceledError'
      ? 'no response from the proxy within 10s'
      : safeErrorMessage(e);
    markHealthy(proxy.id, false, msg);
    return { ok: false, error: msg };
  }
}

export async function checkAllProxies(): Promise<Array<{
  id: number; label?: string; url: string; ok: boolean; latencyMs?: number; error?: string;
}>> {
  const all = listProxies().filter(p => p.enabled);
  const results = await Promise.all(all.map(async p => {
    const r = await checkProxyHealth(p);
    return { id: p.id, label: p.label, url: p.url, ...r };
  }));
  return results;
}

// =============================================
// Утиліти
// =============================================

function markUsed(id: number) {
  const db = getDb();
  db.prepare('UPDATE proxies SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
}

function markHealthy(id: number, ok: boolean, error?: string) {
  const db = getDb();
  db.prepare(`
    UPDATE proxies SET
      healthy       = ?,
      fail_count    = CASE WHEN ? THEN 0 ELSE fail_count + 1 END,
      last_check_at = CURRENT_TIMESTAMP,
      last_error    = ?
    WHERE id = ?
  `).run(ok ? 1 : 0, ok ? 1 : 0, error || null, id);
}

const DEFAULT_PORT: Record<ProxyProtocol, number> = { http: 80, https: 443, socks5: 1080 };

function parseProxyUrl(raw: string): {
  protocol: ProxyProtocol; host: string; port: number;
  username?: string; password?: string;
} {
  // Нормалізуємо socks5h → socks5
  const normalized = raw.trim().replace(/^socks5h:\/\//i, 'socks5://');
  if (!URL.canParse(normalized)) throw new Error('Invalid proxy URL');
  const u = new URL(normalized);

  // Невідома схема (socks4, ftp) раніше тихо ставала http — проксі не працював без пояснень
  const protocol = u.protocol.replace(':', '') as ProxyProtocol;
  if (!(protocol in DEFAULT_PORT)) {
    throw new Error(`Unsupported proxy protocol "${protocol}": use http, https, socks5 or socks5h`);
  }
  if (!u.hostname) throw new Error('Invalid proxy URL: no host');
  return {
    protocol,
    host:     u.hostname,
    port:     parseInt(u.port) || DEFAULT_PORT[protocol],   // u.port порожній і для явного типового порту
    username: u.username || undefined,
    password: u.password || undefined,
  };
}

function rowToProxy(r: any): ProxyConfig {
  return {
    id:           r.id,
    url:          r.url,
    protocol:     r.protocol,
    host:         r.host,
    port:         r.port,
    username:     r.username,
    password:     r.password,
    label:        r.label,
    enabled:      !!r.enabled,
    healthy:      !!r.healthy,
    fail_count:   r.fail_count,
    last_used_at: r.last_used_at,
    last_check_at:r.last_check_at,
    last_error:   r.last_error,
  };
}
