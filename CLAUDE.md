# ytome

Independent YouTube archiving system with Claude integration via MCP.

## Quick start

```bash
npm ci
npm run build
npm test
```

## Architecture

- **MCP server**: `src/mcp/` — stdio (Claude Desktop) + HTTP/SSE (claude.ai), 50+ tools
- **YouTube API**: `src/youtube/` — Data API v3, transcript (youtube-transcript-plus), yt-dlp
- **Database**: `src/db/` — SQLite via better-sqlite3, singleton connection (WAL mode)
- **AI balancer**: `src/ai/` — Claude, Ollama, Groq, OpenRouter, LM Studio with fallback. Claude is routed by tier (`fast`/`balanced`/`top` → `claudeModel()`, defaults Haiku 5.5 / Sonnet 5.5 / Opus 5.5, `CLAUDE_MODEL_*` overrides); model ids, prices and capabilities live only in `MODEL_INFO` in `src/ai/claude.ts`. Calls go through `client.beta.messages` (server-side fallback), `effort` by task complexity, `schema` → structured outputs
- **Proxy**: `src/proxy/` — HTTP/HTTPS/SOCKS5 rotation, async ESM agents
- **Evaluation**: `src/evaluation/` — video scoring 0-100, AI stubs marked TODO
- **Cache**: `src/cache/` — offline-first resolver (DB → files → network)
- **Filters**: `src/filters/` — whitelist/blacklist engine
- **Scheduler**: `src/scheduler/` — cron-based channel checking; RSS detection (`src/youtube/rss.ts`) for already-synced channels; first sync (and RSS failure) reads the uploads playlist (`getChannelUploads`, 1 unit per 50 videos)
- **Quota**: `src/db/quota.ts` — 10,000 units a day, computed from `quota_log` (`quota_daily` is only kept so older versions can open the DB). Never call `search.list`: since 2026-06-01 it has its own limit of 100 calls a day, which we do not track
- **Transcripts**: `fetchTranscript` in `src/youtube/api.ts` throws `TranscriptUnavailableError` with a reason (`src/youtube/transcript-errors.ts`); fetch hooks must return Response-like objects (ok/status/text/json); `src/export/transcript.ts` writes `.txt`
- **Whisper**: `src/youtube/whisper.ts` — audio via yt-dlp → ffmpeg 10-min chunks → Groq/OpenAI `verbose_json`; last step of `fetchTranscript` for `no_captions` only when `WHISPER_PROVIDER` allows it (default `off` = only the explicit `transcribe_audio` tool); never re-sends audio to a second provider
- **Text helpers**: `src/text.ts` (entity decoding, XML escaping, truncation that keeps surrogate pairs), `src/env.ts` (`envInt()` for every numeric `.env` value — bare `parseInt` turns a typo into NaN, which switches limits off), `src/db/time.ts` (`parseSince`, `parseIsoDate`), `src/youtube/duration.ts`, `src/youtube/ids.ts` (`parseChannelRef`), `src/ai/json.ts` (`parseJsonReply`) — use these, don't write another regex
- **Shorts**: `src/youtube/shorts.ts` — the API has no Shorts flag; `getVideosByIds` asks for `part=player` with `maxWidth`/`maxHeight` and `isShort()` applies YouTube's rule (≤ 3 min, square or vertical, since 2024-10-15; ≤ 60 s before). `src/scheduler/recheck-shorts.ts` reclassifies older rows once (progress in `settings.shorts_recheck_below`)
- **Groups**: `channel_groups` + `channel_group_members`; look a group up from user input with `findGroup()` (name in any case, then ID), by folder name with `findGroupByName()`. Private group names must not get into a public export
- **yt-dlp**: `src/youtube/ytdlp.ts` — every call adds `jsRuntimeArgs(version)` (YouTube needs a JS runtime since 2025.11.12: our own Node unless deno is on PATH); `searchVideos` = flat `ytsearchN:` (no quota; date sort is not available)
- **Doctor**: `src/doctor/index.ts` — `runDoctor({ network })` used by the `doctor` tool and `npm run doctor`; each check really runs the dependency and returns status + fix
- **Secrets**: `src/redact.ts` — `redactCredentials` / `safeErrorMessage` strip `user:pass@` and `key=`/`access_token=` query params from text that reaches the chat, logs or the DB; use them for any error text that may contain a URL. yt-dlp gets the proxy via `HTTPS_PROXY` env (never `--proxy` in argv)
- **Untrusted input**: tool arguments come from a model that reads attacker-controlled text. Video IDs go through `src/youtube/ids.ts` (11 chars; Zod + `assertVideoId` before any yt-dlp URL), languages are ISO codes, Drive folders / Sheets ids must be allow-listed, file paths from tools must be checked (regular file, size). Any text that becomes a path, a process argument or an env value must not match `UNSAFE_FOR_OS` (`src/text.ts`): U+10FFFF aborts Node on Windows. Library writes use `writeFileNoFollow`; `library_rebuild` only removes folders with `.ytome-show`
- **HTTP server**: `createApp(cfg)` in `src/mcp/server-http.ts` (testable without listening); sessions keyed by `transport.sessionId`, body passed to `handlePostMessage`; refuses non-loopback without `MCP_API_KEY`; Host allow-list without a key
- **Concurrency**: `withLease()` (`src/db/lease.ts`) guards the channel check and the summary queue across processes; work that may outlast the TTL calls `renew()` on every step
- **Network**: every outbound axios call through a proxy needs `signal: AbortSignal.timeout(...)` — axios' `timeout` does not cover the proxy handshake. `selectProxy()` fails closed in single/rotation modes
- **AI summaries**: `src/summary/` — `summarize.ts` (chunks with `[mm:ss]` marks → map-reduce via `ask()`, PROMPT_VERSION invalidates stored summaries), `index.ts` (table `summaries`, queue for channels with `auto_summary`, retry/skip by `TranscriptUnavailableError` reason, digest); run by the scheduler after each check (`runAutoSummaries`)
- **Media library**: `src/export/` — Jellyfin/Emby/Plex export (`nfo.ts` pure generators, `library.ts` hardlink → block clone → copy/symlink chain + rebuild guard)
- **Logger**: `src/logger.ts` — pino structured logging, **stderr only** (stdout is the stdio MCP protocol channel); the Anthropic SDK gets a pino logger too (its default console logger writes to stdout)
- **Validation**: `src/mcp/validation.ts` — Zod schemas for all MCP tool inputs

## Database

SQLite singleton via `getDb()` from `src/db/init.ts`. Never call `db.close()` manually — the connection is closed automatically on process exit.

Timestamps from `CURRENT_TIMESTAMP` are UTC without a zone — parse with `parseSqliteTime()` (`src/db/time.ts`), never `new Date(row.x)`.

`ensureSchema()` (`src/db/schema.ts`) runs init + all migrations at startup of both MCP servers and the scheduler (no-op when current).

Migrations: `src/db/migrate-002.ts` through `migrate-008.ts`
(005: profiles + music tables, 006: sheet_exports, 007: summaries + `channels.auto_summary` —
applied lazily by `ensureSummarySchema()`, 008: `channels.is_subscribed`).

`unsubscribe` only clears `channels.is_subscribed` — the archive stays. Anything that means "my subscriptions"
(list, feed, checks, summary queue, exports) must filter by it; look a channel up from user input with `findChannel()`.

## Key conventions

- Version is read from `package.json` at runtime (PKG_VERSION in MCP servers)
- YouTube client (`getYoutube()`) is shared — exported from `src/youtube/api.ts`, used in `comments.ts`
- Proxy agent functions are async (ESM dynamic imports): `buildAgent()`, `axiosProxyConfig()`, `googleApiProxyConfig()`
- All MCP tool inputs validated via Zod schemas in `src/mcp/validation.ts`
- Logging via `createLogger('module')` from `src/logger.ts` — never use `console.log`
- Nothing may write to stdout in the stdio server except JSON-RPC: `dotenv.config({ quiet: true })` everywhere (dotenv 17 prints tips to stdout); `npm run smoke` enforces it
- Node.js >= 20 (`engines`); release version lives in package.json, package-lock.json and README/docs footers — `npm run check:version`

## Testing

```bash
npm test               # vitest run: the whole suite
npm run test:watch
npm run test:coverage  # + coverage report; thresholds in vitest.config.mts (CI fails below them)
npm run test:fuzz      # property tests with a random seed and 20x more runs (-- 20000 for longer)
npm run smoke          # build + smoke test of both MCP transports
npm run doctor         # diagnostics after build (-- --network for API key / proxies / AI)
```

Tests in `tests/` run against the real modules: `tests/helpers/temp-db.ts` gives each file its own
storage + SQLite schema (init + all migrations) — call `useTempStorage()` at the top level, then
import `src/` modules dynamically (they read `STORAGE_PATH`/`DB_PATH` on import). Only the network
is mocked (googleapis, axios, child_process, Anthropic SDK). Don't reimplement logic inside a test.
`tests/fuzz.test.ts` (parsers of foreign data) and `tests/fuzz-tools.test.ts` (every MCP tool on schema-shaped
arguments) use fast-check with a fixed seed in `npm test`. A new parser gets a property there; a new tool is covered automatically.
The stdio entry point (`src/mcp/index.ts`) is covered by `npm run smoke`, not coverage; smoke also runs a real SSE session (initialize, tools/list, tools/call) against the HTTP server.

## CI/CD

- `.github/workflows/ci.yml` — type check + version check → tests (Node 20/22/24, Windows; coverage on Linux/Node 22) → build, package, smoke test of the release archive
- `.github/workflows/freebsd.yml` — FreeBSD 14/15 VM (better-sqlite3 built from source): main, PRs, weekly
- `.github/workflows/macos.yml` — the test suite on macOS: main, PRs, weekly. Kept out of ci.yml because GitHub is often short of macOS runners: a job cancelled with 0 steps got no runner, rerun it; a job with steps is a real failure
- `.github/workflows/release.yml` — on `v*` tag, web-UI release or `workflow_call` from auto-release: gates, `ytome-X.Y.Z.{tar.gz,zip}`, SHA256SUMS, provenance attestation, notes from `CHANGELOG.md` (hand-written descriptions are kept). Manual run = dry-run
- `.github/workflows/auto-release.yml` — on every push to main: if `scripts/release-tag.mjs` finds no tag for the package.json version (`vX.Y` for X.Y.0, else `vX.Y.Z`), calls release.yml with that tag; the tag is created when the release is published
- `scripts/` — `check-version.mjs`, `release-notes.mjs`, `release-tag.mjs`, `package.sh`, `smoke.mjs` (shared by CI and release)
- Releasing: bump version, move `## [Unreleased]` → `## [X.Y.Z] - date` in CHANGELOG.md, merge — auto-release publishes it (tag + GitHub Release). A version bump on main is a release: don't merge one that is not ready
