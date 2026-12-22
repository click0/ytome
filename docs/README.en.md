# YouTube Archive — MCP Server

> Independent YouTube archiving system with Claude integration via Model Context Protocol.

**Stack:** TypeScript / Node.js · SQLite · YouTube Data API v3  
**Platforms:** Windows · Linux · macOS

---

## Table of Contents

1. [Requirements](#1-requirements)
2. [YouTube API Key](#2-youtube-api-key)
3. [Installation](#3-installation)
4. [Claude Desktop Setup](#4-claude-desktop-setup)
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
| Disk space | 500 MB+ (without media files) |
| YouTube API key | Free, see section 2 |

> **Note:** yt-dlp is only needed if you want to download audio/video on demand. All other features work without it.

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
2. Click the project dropdown at the top → **New Project**
3. Name: `ytome` → **Create**
4. Make sure the new project is selected

### 2.2 Enable YouTube Data API v3

1. Side menu → **APIs & Services → Library**
2. Search: `YouTube Data API v3`
3. Click the result → **Enable**

### 2.3 Create an API Key

1. **APIs & Services → Credentials**
2. **+ Create Credentials → API key**
3. Copy the generated key
4. Optional: click **Restrict key** → limit to YouTube Data API v3

> ⚠️ **Never commit your API key to a public repository.** Store it only in the `.env` file, which is listed in `.gitignore`.

### 2.4 Quota Reference

| Operation | Cost |
|-----------|------|
| First sync of a channel (`search.list`) | separate limit: 100 calls/day, 1 call per 50 videos |
| New-video check per channel (RSS + `videos.list`) | ~1 unit |
| Video details (batch) | 1 unit |
| Comments (50 per request) | 1 unit |
| Channel info | 1 unit |

> **Note:** Transcripts (subtitles) do **not** require an API key — they are fetched directly via `youtube-transcript`.

---

## 3. Installation

### 3.1 Unpack

Extract the archive to a convenient location:

```
Windows:  C:\Projects\ytome
Linux:    ~/projects/ytome
macOS:    ~/Projects/ytome
```

### 3.2 Install Dependencies

Open a terminal in the project folder:

```bash
cd C:\Projects\ytome
npm install
```

> ⚠️ **Windows only:** If you see _"execution of scripts is disabled"_, run PowerShell as Administrator and execute:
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

Open `.env` in any text editor and fill in:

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

After successful execution, the file `storage/archive.db` will be created — this file contains your entire archive.

---

## 4. Claude Desktop Setup

### 4.1 Install Claude Desktop

Download from [claude.ai/download](https://claude.ai/download) and install normally.

### 4.2 Edit the Config File

Open the configuration file:

```
Windows:  %APPDATA%\Claude\claude_desktop_config.json
macOS:    ~/Library/Application Support/Claude/claude_desktop_config.json
Linux:    ~/.config/Claude/claude_desktop_config.json
```

If the file doesn't exist — create it. Paste the following content:

```json
{
  "mcpServers": {
    "ytome": {
      "command": "node",
      "args": [
        "C:\\Projects\\ytome\\dist\\mcp\\index.js"
      ],
      "env": {
        "YOUTUBE_API_KEY": "your_api_key",
        "STORAGE_PATH": "C:\\Projects\\ytome\\storage",
        "DB_PATH": "C:\\Projects\\ytome\\storage\\archive.db"
      }
    }
  }
}
```

> ⚠️ **Windows paths in JSON require double backslashes:** `C:\\Projects\\...` not `C:\Projects\...`

**Linux / macOS variant:**

```json
{
  "mcpServers": {
    "ytome": {
      "command": "node",
      "args": ["/home/yourname/projects/ytome/dist/mcp/index.js"],
      "env": {
        "YOUTUBE_API_KEY": "your_api_key",
        "STORAGE_PATH": "/home/yourname/projects/ytome/storage",
        "DB_PATH": "/home/yourname/projects/ytome/storage/archive.db"
      }
    }
  }
}
```

### 4.3 Restart Claude Desktop

Fully close and reopen Claude Desktop. To verify the connection, in a new chat ask:

```
"Show my YouTube subscriptions"
```

If the server is connected, Claude will see the `ytome` tools and respond (with an empty list for now).

---

## 5. MCP Tools Reference

### Subscriptions

| Tool | Description |
|------|-------------|
| `subscribe` | Add a channel by `@handle` or channel ID. Params: `visibility` (private/public), `notes` |
| `list_subscriptions` | List subscriptions. Filter: `all` / `private` / `public`, `group` |
| `unsubscribe` | Remove a channel from subscriptions; its videos, transcripts and files stay in the archive |

### Feed

| Tool | Description |
|------|-------------|
| `get_feed` | New videos/Shorts for a period. Params: `since` ("12h","1d","1w","1m","1y" or an ISO date), `type` (video/short/all), `group` |
| `mark_seen` | Mark a video as watched |
| `sync` | Force check for new videos. No params = all channels |

### Watch Later

| Tool | Description |
|------|-------------|
| `watch_later_add` | Add a video. Params: `priority` (high/medium/low), `note`, `tags` |
| `watch_later_list` | List with filters: `status`, `priority`, `tag`, `overdue` |
| `watch_later_update` | Update status / priority / note by ID |
| `watch_later_stats` | Stats: pending / done / overdue count |

### Content

| Tool | Description |
|------|-------------|
| `get_transcript` | Video transcript (cache or fetch). `language`, `force_refresh` |
| `export_transcript` | Save a transcript to `storage/exports/transcripts/<id>.txt` (`timestamps: true` for `[mm:ss]` lines) |
| `analyze_transcript` | Fetch transcript + analysis instruction (summary/key_points/quotes/full) |
| `transcribe_audio` | No captions? Download the audio and transcribe it with Whisper (Groq `whisper-large-v3`, free tier, or OpenAI). Timecoded, saved as the video's transcript. Needs ffmpeg |
| `search_videos` | Search YouTube via yt-dlp — no API key, no quota. Marks videos already in the archive |
| `get_comments` | Top comments. Params: `limit`, `owner_only`, `with_replies` |

### AI Summaries

| Tool | Description |
|------|-------------|
| `summarize_video` | TL;DR, key points and chapters with `[mm:ss]` links from the transcript; stored in the archive. `language`, `force` |
| `summary_auto` | Turn automatic summaries on/off for a channel — the scheduler summarizes its new videos after each sync |
| `summary_run` | Process the auto-summary queue now. `limit` |
| `digest` | Markdown digest of new videos with summaries, grouped by channel (`storage/exports/digests/`). `since`, `channel`, `group` |

Summaries go through the AI balancer (`BALANCER_MODE`; local Ollama works), long videos are summarized in parts (map-reduce).
The TL;DR shows up in `get_feed`, and the summary goes into the `.nfo` plot of the media library. Shorts and videos shorter
than `SUMMARY_MIN_DURATION_SEC` are skipped; transcript failures are retried with a growing delay, "no captions" is not.
Settings: `SUMMARY_LANGUAGE`, `SUMMARY_DAILY_LIMIT`, `AUTO_SUMMARY` (see `.env.example`).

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

### Security

- Tool arguments come from the model, which reads untrusted text (titles, descriptions, transcripts, comments). The tools refuse dangerous targets themselves: Drive uploads only to `GOOGLE_DRIVE_FOLDER_ID` / `GOOGLE_DRIVE_ALLOWED_FOLDERS`, Sheets exports only to sheets ytome created or `GOOGLE_SHEETS_ALLOWED_IDS`; video IDs must be single videos; language codes ISO only.
- `drive_backup` uploads a snapshot **without** profile API keys and proxy credentials.
- The HTTP server refuses to listen on the network (`MCP_HOST=0.0.0.0`) without `MCP_API_KEY`; send it as `Authorization: Bearer` or `x-api-key`.
- Proxy passwords and API keys are redacted from tool replies and logs.

### Diagnostics

`doctor` (MCP tool) or `npm run doctor [-- --network]` checks yt-dlp and its JavaScript runtime (YouTube needs one since
yt-dlp 2025.11.12; ytome passes its own Node unless deno is installed, `YTDLP_JS_RUNTIME` overrides), ffmpeg, the YouTube
API key and quota, database and disk space, profile cookies, proxies, AI providers, Whisper and Google — each problem with a fix.
Network checks only with `network: true`.

Whisper sends audio to one provider and only with consent: `WHISPER_PROVIDER=off` (default) — only via `transcribe_audio`;
`auto` / `groq` / `openai` — also automatically for videos without captions.

### Export / Import

| Tool | Description |
|------|-------------|
| `export_opml` | Export subscriptions to OPML (compatible with RSS readers) |
| `export_json` | Export subscriptions to JSON. Param: `visibility` |
| `import_opml` | Import subscriptions from an OPML file (ytome, Feedly, Inoreader…); folders become groups (`include_groups: false` to skip) |

### Groups

| Tool | Description |
|------|-------------|
| `create_group` | Create a channel group (`name`, `visibility`) |
| `list_groups` | Groups and the channels in each |
| `add_to_group` / `remove_from_group` | Put channels into a group or take them out. Params: `group` (name or ID), `channels` |
| `delete_group` | Delete a group; its channels stay in subscriptions |

### Profiles (multiple Google accounts)

| Tool | Description |
|------|-------------|
| `profile_add` | Add a profile: cookies.txt + optional own API key |
| `profile_list` | List profiles |
| `profile_remove` | Remove a profile (channels are unlinked) |
| `profile_set_default` | Set the default profile |
| `profile_assign_channel` | Bind a channel to a profile |

Export cookies.txt via a browser extension or `yt-dlp --cookies-from-browser chrome --cookies out.txt`.

### Google Drive / Sheets (Service Account)

| Tool | Description |
|------|-------------|
| `drive_backup` | Backup archive.db to Google Drive |
| `drive_export_transcript` | Export a transcript as .txt to Drive |
| `drive_list` | List backup files |
| `export_subscriptions_sheets` | Subscriptions → Google Sheets |
| `export_watch_later_sheets` | Watch later → Google Sheets |
| `export_stats_sheets` | Quota stats → Google Sheets |
| `sheets_list` | List exported spreadsheets |

Requires `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` in `.env` (see `.env.example`).

### YouTube Music

| Tool | Description |
|------|-------------|
| `music_playlist_add` | Archive a playlist (URL or ID). ~1 quota unit / 50 tracks |
| `music_playlist_list` | List archived playlists |
| `music_playlist_tracks` | Tracks with artist filter |
| `music_playlist_sync` | Re-sync (vanished tracks marked unavailable) |
| `music_playlist_remove` | Remove an archived playlist |

### Media library (Jellyfin / Emby / Plex)

| Tool | Description |
|------|-------------|
| `library_export` | Export videos as `Channel/Season YYYY/` with `.nfo` + posters (hardlinks, no extra space) |
| `library_rebuild` | Rebuild from scratch (`confirm: true`); removes only show folders ytome created (`.ytome-show`), originals untouched |

Point a Jellyfin/Emby **Shows** library at `MEDIA_LIBRARY_PATH` (default `storage/library`).

---

## 6. Usage Examples

### Subscriptions

```
"Subscribe to @veritasium privately. Note: physics and science"
"Show all my public subscriptions"
```

### Feed & Watch Later

```
"What's new from my subscriptions this week?"
"Show only Shorts from the last 3 days"
"Add this video to watch later, priority high, note: interesting idea about memory"
"What's in my high priority watch queue?"
"Mark watch later item 42 as done"
```

### Content Analysis

```
"Summarize video dQw4w9WgXcQ"
"Extract key points from the transcript of this video: [URL]"
"Show top 20 comments on the latest video from @3blue1brown"
"What does the channel author write in the comments on this video?"
```

### Export

```
"Export my public subscriptions to OPML"
"Save all subscriptions as JSON"
"Import subscriptions from file C:\Downloads\subs.opml"
```

---

## 7. Project Structure

```
ytome/
├── src/
│   ├── db/
│   │   ├── init.ts           # SQLite schema
│   │   ├── queries.ts        # Channels, videos, transcripts
│   │   ├── queries-v2.ts     # Watch later, comments
│   │   └── migrate-002.ts    # Migration: new tables
│   ├── youtube/
│   │   ├── api.ts            # YouTube Data API v3
│   │   ├── comments.ts       # Comments fetcher
│   │   └── export.ts         # OPML / JSON export
│   ├── scheduler/
│   │   └── index.ts          # Cron: periodic video checks
│   └── mcp/
│       ├── index.ts          # MCP server (stdio, Claude Desktop)
│       └── server-http.ts    # MCP server (HTTP/SSE, claude.ai)
├── storage/
│   ├── archive.db            # SQLite database (created on init)
│   ├── thumbnails/           # Video thumbnails (.jpg)
│   ├── transcripts/          # Transcript cache
│   ├── media/                # Audio/video on demand
│   └── exports/              # OPML and JSON exports
├── .env                      # Configuration (API key, paths)
├── .env.example              # Configuration template
├── package.json
└── tsconfig.json
```

### Key npm scripts

```bash
npm run build       # Compile TypeScript
npm run start:local # Start MCP server (stdio)
npm run start:server # Start HTTP/SSE server
npm run scheduler   # Start background scheduler only
npm run db:init     # Initialize database
```

---

*ytome v1.1.1 · BSD 3-Clause License · Vladyslav V. Prodan · 2026*
