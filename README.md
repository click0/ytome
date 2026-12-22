# ytome

> Independent YouTube archiving system with Claude integration via Model Context Protocol.

**Stack:** TypeScript / Node.js · SQLite · YouTube Data API v3  
**Platforms:** Windows · Linux · macOS  
**Author:** Vladyslav V. Prodan · [github.com/click0](https://github.com/click0)  
**License:** BSD 3-Clause · v1.1.1 · 2026

---

## Table of Contents

1. [Requirements](#1-requirements)
2. [YouTube API Key](#2-youtube-api-key)
3. [Installation](#3-installation)
4. [Claude Setup](#4-claude-setup)
5. [MCP Tools Reference](#5-mcp-tools-reference)
6. [Usage Examples](#6-usage-examples)
7. [Project Structure](#7-project-structure)

---

## 1. Requirements

| Component | Requirement |
|-----------|-------------|
| Node.js | v20 or newer — [nodejs.org](https://nodejs.org) |
| npm | v9+ (bundled with Node.js) |
| yt-dlp | Optional — for downloading audio/video |
| Disk space | ~50 MB for archive data (metadata + transcripts + thumbnails) |
| | + ~150 MB node_modules (build dependency) |
| | + media files if downloaded (separate, on demand) |
| YouTube API key | Free — see section 2 |

> **Note:** yt-dlp is only needed for audio/video downloads. All other features work without it.

### 1.1 Install Node.js

If Node.js is not installed on your system:

- **Windows / macOS:** Download the installer from [nodejs.org](https://nodejs.org) (LTS recommended). npm is included.
- **Linux (Ubuntu/Debian):**
  ```bash
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
  ```
- **Linux (Fedora/RHEL):**
  ```bash
  curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
  sudo dnf install -y nodejs
  ```
- **FreeBSD:**
  ```bash
  pkg install node22 npm
  ```
- **Any OS via nvm** (recommended for developers):
  ```bash
  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
  nvm install 22
  ```

Verify: `node -v` (should show v20+) and `npm -v` (should show v9+).

---

## 2. YouTube API Key

The API key is used for fetching video metadata and comments.  
**Free quota: 10,000 units/day** plus 100 `search.list` calls/day — sufficient for monitoring hundreds of channels.

### 2.1 Create a Google Cloud Project

1. Go to [console.cloud.google.com](https://console.cloud.google.com)
2. Click the project dropdown → **New Project** → name: `ytome` → **Create**

### 2.2 Enable YouTube Data API v3

1. Side menu → **APIs & Services → Library**
2. Search: `YouTube Data API v3` → **Enable**

### 2.3 Create an API Key

1. **APIs & Services → Credentials → + Create Credentials → API key**
2. Copy the key. Optional: restrict to YouTube Data API v3

> ⚠️ **Never commit your API key to a public repository.** Store it only in `.env` (listed in `.gitignore`).

### 2.4 Quota Reference

| Operation | Cost (units) |
|-----------|-------------|
| First sync of a channel (`search.list`) | separate limit: **100 calls/day**, 1 call per 50 videos |
| Video details (batch) | 1 |
| Comments (50 per request) | 1 |
| Channel info | 1 |
| Transcripts (subtitles) | **0** — fetched directly, no API key needed |
| New-video check per channel | **~1** — via free RSS feed + `videos.list` |

---

## 3. Installation

### 3.1 Unpack

```
Windows:  C:\Projects\ytome
Linux:    ~/projects/ytome
macOS:    ~/Projects/ytome
```

### 3.2 Install Dependencies

```bash
cd C:\Projects\ytome
npm install
```

> ⚠️ **Windows only:** If you see _"execution of scripts is disabled"_, run PowerShell as Administrator:
> ```powershell
> Set-ExecutionPolicy RemoteSigned
> ```

### 3.3 Configure Environment

```bash
# Windows
copy .env.example .env

# Linux / macOS
cp .env.example .env
```

Open `.env` and fill in:

```env
YOUTUBE_API_KEY=AIzaSy...your_key_here...

# Windows
STORAGE_PATH=C:\Projects\ytome\storage
DB_PATH=C:\Projects\ytome\storage\archive.db

# Linux / macOS
STORAGE_PATH=/home/yourname/projects/ytome/storage
DB_PATH=/home/yourname/projects/ytome/storage/archive.db
```

### 3.4 Initialize the Database

```bash
npm run build
```

Both MCP servers and the scheduler create or upgrade the database schema on start (`storage/archive.db` — this file **is** your archive). The `node dist/db/migrate-00X.js` scripts are still there for upgrading manually.

---

## 4. Claude Setup

### 4.1 Claude Desktop (stdio)

Open the configuration file:

```
Windows:  %APPDATA%\Claude\claude_desktop_config.json
macOS:    ~/Library/Application Support/Claude/claude_desktop_config.json
Linux:    ~/.config/Claude/claude_desktop_config.json
```

Add:

```json
{
  "mcpServers": {
    "ytome": {
      "command": "node",
      "args": ["C:\\Projects\\ytome\\dist\\mcp\\index.js"],
      "env": {
        "YOUTUBE_API_KEY": "your_api_key",
        "STORAGE_PATH": "C:\\Projects\\ytome\\storage",
        "DB_PATH": "C:\\Projects\\ytome\\storage\\archive.db"
      }
    }
  }
}
```

> ⚠️ Windows paths in JSON require double backslashes: `C:\\Projects\\...`

### 4.2 claude.ai / Remote (HTTP/SSE)

```bash
npm run start:server
```

Server starts on port 3000 by default (`MCP_HTTP_PORT` in `.env`). Connect in claude.ai via:

```
http://localhost:3000/sse
```

> For LAN access from another device: set `MCP_HOST=0.0.0.0` **and** `MCP_API_KEY` in `.env` — without a key the server refuses to listen on the network. Clients send the key as `Authorization: Bearer <key>` or `x-api-key`. Without a key (localhost only) requests must carry a local `Host` header, which blocks DNS-rebinding attacks from web pages; `MCP_ALLOWED_HOSTS` adds names.

### Security notes

- Tool arguments come from the model, and the model reads untrusted text (titles, descriptions, transcripts, comments). So the tools themselves refuse dangerous targets: Drive uploads only go to `GOOGLE_DRIVE_FOLDER_ID` / `GOOGLE_DRIVE_ALLOWED_FOLDERS`, Sheets exports only to sheets ytome created or `GOOGLE_SHEETS_ALLOWED_IDS`, video IDs must be single videos, language codes are ISO only.
- `drive_backup` uploads a snapshot **without** profile API keys and proxy credentials.
- `library_rebuild` deletes only show folders ytome created (marked with `.ytome-show`), never other content of `MEDIA_LIBRARY_PATH`.
- Proxy passwords and API keys are redacted from tool replies and logs; yt-dlp gets the proxy through environment variables, not its command line.

### 4.3 AI Proxy (optional)

Route AI requests through any OpenAI-compatible router via `AI_PROXY_URL` in `.env`:

| Router | `AI_PROXY_URL` value |
|--------|---------------------|
| claude-code-router | `http://localhost:3456` |
| olla | `http://localhost:40114/olla/openai` |
| OmniRoute / NadirClaw | `http://localhost:8402` |
| Ollama on another PC | `http://192.168.1.50:11434` |
| Not set | Internal balancer (Ollama → Groq → Claude) |

---

## 5. MCP Tools Reference

### Subscriptions
| Tool | Description |
|------|-------------|
| `subscribe` | Add a channel by `@handle` or channel ID. Params: `visibility`, `notes` |
| `list_subscriptions` | List subscriptions. Filter: `all` / `private` / `public`, `group` |
| `unsubscribe` | Remove a channel from subscriptions; its videos, transcripts and files stay in the archive |

### Feed
| Tool | Description |
|------|-------------|
| `get_feed` | New videos/Shorts. Params: `since` ("12h","1d","1w","1m","1y" or an ISO date), `type` (video/short/all), `group` |
| `mark_seen` | Mark a video as watched |
| `sync` | Force-check for new videos |

### Watch Later
| Tool | Description |
|------|-------------|
| `watch_later_add` | Add a video. Params: `priority` (high/medium/low), `note`, `tags` |
| `watch_later_list` | List with filters: `status`, `priority`, `tag`, `overdue` |
| `watch_later_update` | Update status / priority / note |
| `watch_later_stats` | Pending / done / overdue count |

### Content
| Tool | Description |
|------|-------------|
| `get_transcript` | Local cache first — network only if missing. `language`, `force_refresh` |
| `export_transcript` | Save a transcript to `storage/exports/transcripts/<id>.txt` (title, channel, link; `timestamps: true` for `[mm:ss]` lines). Works for videos outside the archive |
| `analyze_transcript` | Transcript + AI analysis (summary / key_points / quotes / full) |
| `transcribe_audio` | No captions? Download the audio and transcribe it with Whisper (Groq `whisper-large-v3`, free tier, or OpenAI). Timecoded, saved as the video's transcript. Needs ffmpeg |
| `search_videos` | Search YouTube via yt-dlp — no API key, no quota (`search.list` is limited to 100 calls a day). Marks videos already in the archive |
| `get_comments` | Top comments. Params: `limit`, `owner_only`. Cached locally |
| `download` | Download via yt-dlp. `format`: audio / video / video_hd |

### AI Summaries
| Tool | Description |
|------|-------------|
| `summarize_video` | TL;DR, key points and chapters with `[mm:ss]` links from the transcript; stored in the archive. `language`, `force` |
| `summary_auto` | Turn automatic summaries on/off for a channel — the scheduler summarizes its new videos after each sync |
| `summary_run` | Process the auto-summary queue now. `limit` |
| `digest` | Markdown digest of new videos with summaries, grouped by channel (`storage/exports/digests/`). `since`, `channel`, `group` |

Summaries go through the AI balancer (`BALANCER_MODE`; local Ollama works), long videos are summarized in parts (map-reduce).
The TL;DR also appears in `get_feed`, and the summary goes into the `.nfo` plot of the media library.
Shorts and videos shorter than `SUMMARY_MIN_DURATION_SEC` are skipped; transcript failures are retried with a growing delay,
"no captions" is not retried. Settings: `SUMMARY_LANGUAGE`, `SUMMARY_DAILY_LIMIT`, `AUTO_SUMMARY` (see `.env.example`).

### AI providers and keys
Set in `.env` (or in the `env` block of `claude_desktop_config.json`). Only needed for what ytome does on its own —
summaries and `evaluate_video`; in Claude Desktop / claude.ai, `analyze_transcript` is analysed by Claude in the chat.

| Provider | Settings |
|----------|----------|
| Claude | `ANTHROPIC_API_KEY`. Tiers: Haiku 5.5 → Sonnet 5.5 → Opus 5.5, override with `CLAUDE_MODEL_FAST` / `_BALANCED` / `_TOP` (e.g. `claude-fable-5-2`) |
| Ollama / LM Studio | local, free: `OLLAMA_ENABLED`, `LMSTUDIO_ENABLED` |
| Groq / OpenRouter | `GROQ_API_KEY`, `OPENROUTER_API_KEY` (OpenRouter also gives OpenAI models: `OPENROUTER_MODEL=openai/gpt-4o-mini`) |
| OpenAI or any OpenAI-compatible router | `AI_PROXY_URL=https://api.openai.com`, `AI_PROXY_API_KEY`, `AI_PROXY_MODEL` (required) — all requests go there, the internal balancer is the fallback |

`ai_status` with `check_health: true` shows which providers answer.

### Diagnostics
`doctor` (MCP tool) or `npm run doctor [-- --network]` checks everything that can break: yt-dlp and its JavaScript runtime
(YouTube needs one since yt-dlp 2025.11.12 — ytome passes its own Node unless deno is installed; `YTDLP_JS_RUNTIME` overrides),
ffmpeg, YouTube API key and quota, database and free disk space, profile cookies (expired / expiring), proxies, AI providers,
Whisper, Google. Every problem comes with a fix. Network checks (API key — 1 quota unit, proxies, AI) only with `network: true`.

**Whisper consent:** audio goes to one provider and only with consent — `WHISPER_PROVIDER=off` (default) means only the explicit
`transcribe_audio` call; `auto` / `groq` / `openai` also transcribe automatically when a video has no captions. Audio is never
re-sent to a second provider.

### Cache & Offline
| Tool | Description |
|------|-------------|
| `cache_status` | What is stored locally: transcript, comments, thumbnail, audio/video |

> If a video is **deleted from YouTube** — your local archive still has it.  
> `fully_offline: true` means no network is needed at all.

### AI Evaluation
| Tool | Description |
|------|-------------|
| `evaluate_video` | Score 0–100 for knowledge base (freshness, quality, relevance, tech currency) |
| `evaluate_batch` | Evaluate multiple videos sorted by score. Returns 🟢/🟡/🔴/⛔ |

### AI Balancer
| Tool | Description |
|------|-------------|
| `ai_status` | Current mode + provider routing table |
| `ai_set_mode` | Change mode: `priority` / `cost` / `roundrobin` |
| `ai_usage` | Usage stats and cost by provider for N days |

### Proxy
| Tool | Description |
|------|-------------|
| `proxy_add` | Add HTTP/HTTPS/SOCKS5 proxy |
| `proxy_list` | List proxies with health status |
| `proxy_remove` / `proxy_test` | Remove or test a proxy |
| `proxy_set_mode` | `disabled` / `single` / `rotation` / `fallback` |

### Filters
| Tool | Description |
|------|-------------|
| `filter_add` | Whitelist or blacklist rule (scope: `channel`, `description`) |
| `filter_list` | All rules with hit counts |
| `filter_remove` / `filter_clear` | Remove one or all |

### Export / Import / Groups / Quota
| Tool | Description |
|------|-------------|
| `export_opml` | Export to OPML (RSS-reader compatible) |
| `export_json` | Export to JSON |
| `import_opml` | Import from an OPML file (ytome, Feedly, Inoreader…); folders become groups |
| `create_group` / `list_groups` / `delete_group` | Channel groups; deleting one keeps its channels |
| `add_to_group` / `remove_from_group` | Put channels into a group or take them out. Params: `group` (name or ID), `channels` |
| `quota_status` | YouTube API quota for today with history: shared units and `search.list` calls |

> If a transcript can't be fetched, the error says why: `blocked` (YouTube rejects this IP —
> "confirm you're not a bot"; use a profile with cookies.txt or a proxy), `login_required`,
> `unavailable`, `no_captions` or `language` (lists the available ones).

### Profiles (multiple Google accounts)
| Tool | Description |
|------|-------------|
| `profile_add` | Add a profile: cookies.txt (Netscape format) + optional own API key (quota isolation) |
| `profile_list` | List profiles |
| `profile_remove` | Remove a profile (channels are unlinked, not deleted) |
| `profile_set_default` | Set the default profile |
| `profile_assign_channel` | Bind a channel to a profile |

> Export cookies.txt with a browser extension (e.g. "Get cookies.txt LOCALLY") or
> `yt-dlp --cookies-from-browser chrome --cookies out.txt`. Cookies enable
> private/age-restricted video access in transcripts and downloads.

### Google Drive (Service Account)
| Tool | Description |
|------|-------------|
| `drive_backup` | Backup archive.db to Drive (WAL-safe snapshot) |
| `drive_export_transcript` | Export a transcript as .txt to Drive |
| `drive_list` | List files in the backup folder |

### Google Sheets
| Tool | Description |
|------|-------------|
| `export_subscriptions_sheets` | Subscriptions → spreadsheet (re-export updates the same sheet) |
| `export_watch_later_sheets` | Watch later list → spreadsheet |
| `export_stats_sheets` | API quota stats → spreadsheet |
| `sheets_list` | List previously exported spreadsheets |

> Drive & Sheets share one Service Account: set `GOOGLE_SERVICE_ACCOUNT_KEY_FILE`
> in `.env` and share the target Drive folder with the service account email.

### YouTube Music
| Tool | Description |
|------|-------------|
| `music_playlist_add` | Archive a playlist (music.youtube.com URL or ID). ~1 quota unit / 50 tracks |
| `music_playlist_list` | List archived playlists |
| `music_playlist_tracks` | Tracks with artist filter |
| `music_playlist_sync` | Re-sync: new tracks added, vanished ones marked unavailable (never deleted) |
| `music_playlist_remove` | Remove an archived playlist |

### Media library (Jellyfin / Emby / Plex)
| Tool | Description |
|------|-------------|
| `library_export` | Export downloaded videos as `Channel/Season YYYY/` with `.nfo` metadata and posters. Files are hardlinks — no extra disk space. Incremental and idempotent |
| `library_rebuild` | Rebuild from scratch (cleans up after renames/deletions). Requires `confirm: true`; removes only show folders ytome created (`.ytome-show`), originals in `storage/media` are never touched |

> Point a Jellyfin/Emby **Shows** library (or Plex with the XBMCnfo agent) at
> `MEDIA_LIBRARY_PATH` (default `storage/library`). Channel = show, publish year = season,
> episode = `MMDD` + daily index (e.g. `S2026E031501`), so numbering never shifts.
> Audio-only downloads are skipped unless `include_audio: true` (TV libraries ignore audio).
>
> Files are linked without using extra space: **hardlink** → **block clone** (reflink: btrfs, XFS,
> APFS, ZFS within one dataset) → **symlink**. If the library is on another filesystem or ZFS
> dataset and Jellyfin runs in Docker, set `LIBRARY_LINK_MODE=copy` — symlinks pointing outside the
> container break, while a copy works everywhere (on OpenZFS 2.2+ with block cloning it is a free
> clone even across datasets). The `library_export` report shows `hardlinked` / `cloned` / `copied`
> / `symlinked` counts and `copied_bytes`.

---

## 6. Usage Examples

```
"Subscribe to @veritasium privately. Note: physics and science"
"What's new from my subscriptions this week?"
"Show only Shorts from the last 3 days"
"Put @veritasium and @3blue1brown into the Science group"
"Digest of the Science group for the week"

"Add this video to watch later, priority high"
"Mark watch later item 42 as done"

"Summarize video dQw4w9WgXcQ"
"Extract key points from the transcript of this video: [URL]"
"Show top 20 comments on the latest video from @3blue1brown"
"Download audio of this video"

"Is video dQw4w9WgXcQ fully available offline?"
"Evaluate this video for my knowledge base: dQw4w9WgXcQ"
"Rate the last 10 unseen videos — what's worth watching?"

"Add SOCKS5 proxy 192.168.1.1:1080 and set rotation mode"
"Blacklist channels with 'shorts' in description"
"Export my public subscriptions to OPML"

"Add a profile 'Work' with cookies from ~/work-cookies.txt"
"Assign @corporate-channel to the Work profile"
"Backup the archive to Google Drive"
"Export my subscriptions to Google Sheets"
"Archive this YouTube Music playlist: [music.youtube.com URL]"
"Show tracks by Daft Punk in my archived playlists"
```

---

## 7. Project Structure

```
ytome/
├── src/
│   ├── mcp/
│   │   ├── handlers.ts       # All MCP tools logic (shared)
│   │   ├── index.ts          # stdio server — Claude Desktop
│   │   └── server-http.ts    # HTTP/SSE server — claude.ai
│   ├── youtube/
│   │   ├── api.ts            # YouTube Data API v3 + offline-first
│   │   ├── comments.ts       # Comments fetcher
│   │   ├── export.ts         # OPML / JSON export
│   │   └── ytdlp.ts          # yt-dlp integration
│   ├── cache/
│   │   └── resolver.ts       # Offline-first: DB → file → network
│   ├── ai/
│   │   ├── balancer.ts       # cost / priority / roundrobin modes
│   │   ├── claude.ts         # Anthropic API adapter
│   │   └── providers.ts      # Ollama · Groq · OpenRouter · LM Studio
│   ├── db/
│   │   ├── init.ts           # SQLite schema
│   │   ├── queries.ts        # Channels, videos, transcripts
│   │   ├── queries-v2.ts     # Watch later, comments
│   │   ├── quota.ts          # API quota tracking
│   │   └── migrate-002..004  # DB migrations
│   ├── proxy/
│   │   └── manager.ts        # HTTP/HTTPS/SOCKS5 with rotation
│   ├── filters/
│   │   └── index.ts          # Whitelist / blacklist
│   ├── evaluation/
│   │   └── index.ts          # Video scoring for knowledge base
│   └── scheduler/
│       └── index.ts          # Cron + quota guard + filters
├── storage/
│   ├── archive.db            # SQLite — your archive
│   ├── thumbnails/
│   ├── transcripts/
│   ├── media/
│   └── exports/
├── docs/
│   ├── README.en.md
│   └── README.uk.md
├── .env.example
├── package.json
└── tsconfig.json
```

### npm scripts

```bash
npm run build          # Compile TypeScript
npm run start:local    # stdio MCP server (Claude Desktop)
npm run start:server   # HTTP/SSE server (claude.ai)
npm run db:init        # Initialize database
```

---

*ytome v1.1.1 · [github.com/click0/ytome](https://github.com/click0/ytome) · BSD 3-Clause License · Vladyslav V. Prodan · 2026*
