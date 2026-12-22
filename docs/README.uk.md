# YouTube Archive — MCP Сервер

> Незалежна система архівування YouTube-контенту з інтеграцією до Claude через Model Context Protocol.

**Стек:** TypeScript / Node.js · SQLite · YouTube Data API v3  
**Платформи:** Windows · Linux · macOS

---

## Зміст

1. [Системні вимоги](#1-системні-вимоги)
2. [YouTube API ключ](#2-youtube-api-ключ)
3. [Встановлення](#3-встановлення)
4. [Підключення до Claude Desktop](#4-підключення-до-claude-desktop)
5. [Довідник інструментів MCP](#5-довідник-інструментів-mcp)
6. [Приклади використання](#6-приклади-використання)
7. [Структура проєкту](#7-структура-проєкту)

---

## 1. Системні вимоги

| Компонент | Вимога |
|-----------|--------|
| Node.js | v20 або новіше — [nodejs.org](https://nodejs.org) |
| npm | v9+ (входить до складу Node.js) |
| yt-dlp | Необов'язково — для завантаження відео/аудіо |
| Дисковий простір | Від 500 МБ (без медіафайлів) |
| YouTube API ключ | Безкоштовний, див. розділ 2 |

> **Примітка:** yt-dlp потрібен лише якщо хочеш завантажувати аудіо/відео на запит. Усі інші функції працюють без нього.

### 1.1 Встановлення Node.js

Якщо Node.js не встановлено:

- **Windows / macOS:** Завантаж інсталятор з [nodejs.org](https://nodejs.org) (рекомендовано LTS). npm входить до складу.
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
- **Будь-яка ОС через nvm** (рекомендовано для розробників):
  ```bash
  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
  nvm install 22
  ```

Перевірка: `node -v` (має бути v20+) та `npm -v` (має бути v9+).

---

## 2. YouTube API ключ

API ключ потрібен для отримання метаданих відео та коментарів.  
**Безкоштовна квота: 10 000 одиниць/день** і ще 100 викликів `search.list` на день — цього достатньо для моніторингу сотень каналів.

### 2.1 Створення проєкту в Google Cloud

1. Перейди на [console.cloud.google.com](https://console.cloud.google.com)
2. Натисни спадний список проєктів вгорі → **Новий проєкт**
3. Назва: `ytome` → **Створити**
4. Переконайся, що вибрано новостворений проєкт

### 2.2 Увімкнення YouTube Data API v3

1. Бічне меню → **APIs & Services → Library**
2. Пошук: `YouTube Data API v3`
3. Натисни на результат → **Enable (Увімкнути)**

### 2.3 Створення API ключа

1. **APIs & Services → Credentials**
2. **+ Create Credentials → API key**
3. Скопіюй згенерований ключ
4. Необов'язково: натисни **Restrict key** → обмеж до YouTube Data API v3

> ⚠️ **Ніколи не публікуй API ключ у відкритому репозиторії.** Зберігай лише у файлі `.env`, який додано до `.gitignore`.

### 2.4 Довідник квот

| Операція | Вартість |
|----------|----------|
| Перша синхронізація каналу (`search.list`) | окремий ліміт: 100 викликів/день, 1 виклик на 50 відео |
| Перевірка каналу на нові відео (RSS + `videos.list`) | ~1 одиниця |
| Деталі відео (batch) | 1 одиниця |
| Коментарі (50 за запит) | 1 одиниця |
| Інформація про канал | 1 одиниця |

> **Примітка:** Транскрипції (субтитри) **не потребують** API ключа — завантажуються напряму через `youtube-transcript`.

---

## 3. Встановлення

### 3.1 Розпакування

Розпакуй архів у зручне місце:

```
Windows:  C:\Projects\ytome
Linux:    ~/projects/ytome
macOS:    ~/Projects/ytome
```

### 3.2 Встановлення залежностей

Відкрий термінал у папці проєкту:

```bash
cd C:\Projects\ytome
npm install
```

> ⚠️ **Лише Windows:** Якщо бачиш помилку _"execution of scripts is disabled"_ — запусти PowerShell від адміністратора та виконай:
> ```powershell
> Set-ExecutionPolicy RemoteSigned
> ```

### 3.3 Налаштування оточення

```bash
# Windows
copy .env.example .env

# Linux / macOS
cp .env.example .env
```

Відкрий `.env` у будь-якому редакторі та заповни:

```env
YOUTUBE_API_KEY=AIzaSy...твій_ключ_тут...

# Windows
STORAGE_PATH=C:\Projects\ytome\storage
DB_PATH=C:\Projects\ytome\storage\archive.db

# Linux / macOS
STORAGE_PATH=/home/yourname/projects/ytome/storage
DB_PATH=/home/yourname/projects/ytome/storage/archive.db
```

### 3.4 Ініціалізація бази даних

```bash
npm run build
```

Обидва MCP-сервери й планувальник самі створюють чи оновлюють схему бази при старті: файл `storage/archive.db` — це і є весь твій архів.

---

## 4. Підключення до Claude Desktop

### 4.1 Встановлення Claude Desktop

Завантаж з [claude.ai/download](https://claude.ai/download) та встанови як звичайний застосунок.

### 4.2 Редагування конфіг-файлу

Відкрий файл конфігурації:

```
Windows:  %APPDATA%\Claude\claude_desktop_config.json
macOS:    ~/Library/Application Support/Claude/claude_desktop_config.json
Linux:    ~/.config/Claude/claude_desktop_config.json
```

Якщо файл не існує — створи його. Вкажи такий вміст:

```json
{
  "mcpServers": {
    "ytome": {
      "command": "node",
      "args": [
        "C:\\Projects\\ytome\\dist\\mcp\\index.js"
      ],
      "env": {
        "YOUTUBE_API_KEY": "твій_api_ключ",
        "STORAGE_PATH": "C:\\Projects\\ytome\\storage",
        "DB_PATH": "C:\\Projects\\ytome\\storage\\archive.db"
      }
    }
  }
}
```

> ⚠️ **Шляхи Windows у JSON потребують подвійного зворотного слеша:** `C:\\Projects\\...` а не `C:\Projects\...`

**Варіант для Linux / macOS:**

```json
{
  "mcpServers": {
    "ytome": {
      "command": "node",
      "args": ["/home/yourname/projects/ytome/dist/mcp/index.js"],
      "env": {
        "YOUTUBE_API_KEY": "твій_api_ключ",
        "STORAGE_PATH": "/home/yourname/projects/ytome/storage",
        "DB_PATH": "/home/yourname/projects/ytome/storage/archive.db"
      }
    }
  }
}
```

### 4.3 Перезапуск Claude Desktop

Повністю закрий і знову відкрий Claude Desktop. Щоб перевірити підключення, у новому чаті запитай:

```
"Покажи список моїх YouTube підписок"
```

Якщо сервер підключено, Claude побачить інструменти `ytome` і відповість (поки що порожнім списком).

---

## 5. Довідник інструментів MCP

### Підписки

| Інструмент | Опис |
|------------|------|
| `subscribe` | Додати канал за `@handle` або channel ID. Параметри: `visibility` (private/public), `notes` |
| `list_subscriptions` | Список підписок. Фільтр: `all` / `private` / `public`, `group` |
| `unsubscribe` | Видалити канал з підписок; його відео, транскрипти й файли лишаються в архіві |

### Стрічка

| Інструмент | Опис |
|------------|------|
| `get_feed` | Нові відео/Shorts за період. Параметри: `since` ("12h","1d","1w","1m","1y" або дата ISO), `type` (video/short/all), `group` |
| `mark_seen` | Позначити відео як переглянуте |
| `sync` | Примусова перевірка. Без параметрів = усі канали |

### Watch Later (Переглянути пізніше)

| Інструмент | Опис |
|------------|------|
| `watch_later_add` | Додати відео. Параметри: `priority` (high/medium/low), `note`, `tags` |
| `watch_later_list` | Список із фільтрами: `status`, `priority`, `tag`, `overdue` |
| `watch_later_update` | Оновити статус / пріоритет / нотатку за ID |
| `watch_later_stats` | Статистика: pending / done / прострочено |

### Контент

| Інструмент | Опис |
|------------|------|
| `get_transcript` | Транскрипція відео (кеш або завантажити). `language`, `force_refresh` |
| `export_transcript` | Зберегти транскрипт у `storage/exports/transcripts/<id>.txt` (`timestamps: true` — рядки з `[mm:ss]`) |
| `analyze_transcript` | Завантажити транскрипцію + вказівка для аналізу (summary/key_points/quotes/full) |
| `transcribe_audio` | Субтитрів немає? Аудіо качається й розпізнається Whisper (Groq `whisper-large-v3` — безкоштовно, або OpenAI). З таймкодами, зберігається як транскрипт відео. Потрібен ffmpeg |
| `search_videos` | Пошук на YouTube через yt-dlp — без API-ключа й квоти. Позначає відео, що вже є в архіві |
| `get_comments` | Топ коментарі. Параметри: `limit`, `owner_only`, `with_replies` |

### AI-підсумки

| Інструмент | Опис |
|------------|------|
| `summarize_video` | TL;DR, ключові тези й розділи з посиланнями `[mm:ss]` за транскриптом; зберігається в архіві. `language`, `force` |
| `summary_auto` | Увімкнути/вимкнути автопідсумки каналу — планувальник підсумовує нові відео після синхронізації |
| `summary_run` | Обробити чергу автопідсумків зараз. `limit` |
| `digest` | Markdown-дайджест нових відео з підсумками за каналами (`storage/exports/digests/`). `since`, `channel`, `group` |

Підсумки йдуть через AI-балансувальник (`BALANCER_MODE`; підходить локальна Ollama), довгі відео — частинами (map-reduce).
TL;DR видно в `get_feed`, підсумок потрапляє в опис `.nfo` медіабібліотеки. Shorts і відео коротші за
`SUMMARY_MIN_DURATION_SEC` пропускаються; збої транскрипту повторюються з паузою, що росте, «немає субтитрів» — ні.
Налаштування: `SUMMARY_LANGUAGE`, `SUMMARY_DAILY_LIMIT`, `AUTO_SUMMARY` (див. `.env.example`).

### AI-провайдери та ключі

Задаються в `.env` (або в блоці `env` у `claude_desktop_config.json`). Потрібні лише для того, що ytome робить сам —
підсумки й `evaluate_video`; у Claude Desktop / claude.ai `analyze_transcript` аналізує сам Claude у чаті.

| Провайдер | Налаштування |
|-----------|--------------|
| Claude | `ANTHROPIC_API_KEY`. Рівні: Haiku 5.5 → Sonnet 5.5 → Opus 5.5, змінюються через `CLAUDE_MODEL_FAST` / `_BALANCED` / `_TOP` (напр. `claude-fable-5-2`) |
| Ollama / LM Studio | локально, безкоштовно: `OLLAMA_ENABLED`, `LMSTUDIO_ENABLED` |
| Groq / OpenRouter | `GROQ_API_KEY`, `OPENROUTER_API_KEY` (через OpenRouter і моделі OpenAI: `OPENROUTER_MODEL=openai/gpt-4o-mini`) |
| OpenAI або будь-який OpenAI-сумісний роутер | `AI_PROXY_URL=https://api.openai.com`, `AI_PROXY_API_KEY`, `AI_PROXY_MODEL` (обов'язково) — усі запити йдуть туди, внутрішній балансувальник — запасний |

`ai_status` з `check_health: true` показує, які провайдери відповідають.

### Безпека

- Аргументи інструментів задає модель, а вона читає неперевірений текст (назви, описи, транскрипти, коментарі). Тому інструменти самі відмовляють небезпечним цілям: вивантаження на Drive — лише в `GOOGLE_DRIVE_FOLDER_ID` / `GOOGLE_DRIVE_ALLOWED_FOLDERS`, експорт у Sheets — лише в таблиці, створені ytome, або `GOOGLE_SHEETS_ALLOWED_IDS`; ID відео — лише одне відео; коди мов — лише ISO.
- `drive_backup` вивантажує знімок бази **без** ключів API профілів і паролів проксі.
- HTTP-сервер у мережі (`MCP_HOST=0.0.0.0`) без `MCP_API_KEY` не стартує; ключ — `Authorization: Bearer` або `x-api-key`.
- Паролі проксі й ключі API вирізаються з відповідей інструментів і логів.

### Діагностика

`doctor` (MCP-інструмент) або `npm run doctor [-- --network]` перевіряє yt-dlp і JS-середовище для нього (YouTube вимагає
його з yt-dlp 2025.11.12; ytome передає свій Node, якщо немає deno, `YTDLP_JS_RUNTIME` — щоб змінити), ffmpeg, ключ
YouTube API і квоту, базу й місце на диску, cookies профілів, проксі, AI-провайдери, Whisper і Google — для кожної проблеми
з підказкою, як виправити. Мережеві перевірки — лише з `network: true`.

Whisper надсилає аудіо одному провайдеру й лише за згодою: `WHISPER_PROVIDER=off` (за замовчуванням) — тільки через
`transcribe_audio`; `auto` / `groq` / `openai` — також автоматично для відео без субтитрів.

### Експорт / Імпорт

| Інструмент | Опис |
|------------|------|
| `export_opml` | Експорт підписок у OPML (сумісний із RSS-рідерами) |
| `export_json` | Експорт підписок у JSON. Параметр: `visibility` |
| `import_opml` | Імпорт підписок з OPML-файлу (ytome, Feedly, Inoreader…); теки стають групами (`include_groups: false` — не створювати) |

### Групи

| Інструмент | Опис |
|------------|------|
| `create_group` | Створити групу каналів (`name`, `visibility`) |
| `list_groups` | Групи й канали в кожній |
| `add_to_group` / `remove_from_group` | Додати канали в групу чи прибрати з неї. Параметри: `group` (назва або ID), `channels` |
| `delete_group` | Видалити групу; канали лишаються в підписках |

### Профілі (кілька Google-акаунтів)

| Інструмент | Опис |
|------------|------|
| `profile_add` | Додати профіль: cookies.txt + опційний власний API key |
| `profile_list` | Список профілів |
| `profile_remove` | Видалити профіль (канали відв'язуються) |
| `profile_set_default` | Профіль за замовчуванням |
| `profile_assign_channel` | Прив'язати канал до профілю |

Експорт cookies.txt через браузерне розширення або `yt-dlp --cookies-from-browser chrome --cookies out.txt`.

### Google Drive / Sheets (Service Account)

| Інструмент | Опис |
|------------|------|
| `drive_backup` | Бекап archive.db на Google Drive |
| `drive_export_transcript` | Експорт транскрипту як .txt на Drive |
| `drive_list` | Список файлів бекапів |
| `export_subscriptions_sheets` | Підписки → Google Sheets |
| `export_watch_later_sheets` | Watch later → Google Sheets |
| `export_stats_sheets` | Статистика квоти → Google Sheets |
| `sheets_list` | Список експортованих таблиць |

Потрібен `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` у `.env` (див. `.env.example`).

### YouTube Music

| Інструмент | Опис |
|------------|------|
| `music_playlist_add` | Архівувати плейлист (URL або ID). ~1 од. квоти / 50 треків |
| `music_playlist_list` | Список архівованих плейлистів |
| `music_playlist_tracks` | Треки з фільтром по артисту |
| `music_playlist_sync` | Пересинхронізація (зниклі треки → unavailable) |
| `music_playlist_remove` | Видалити архівований плейлист |

### Медіабібліотека (Jellyfin / Emby / Plex)

| Інструмент | Опис |
|------------|------|
| `library_export` | Експорт відео у структуру `Канал/Season РРРР/` з `.nfo` і постерами (хардлінки, без зайвого місця) |
| `library_rebuild` | Перебудова з нуля (`confirm: true`); видаляє лише теки шоу, створені ytome (`.ytome-show`), оригінали не зачіпаються |

Вкажи бібліотеці Jellyfin/Emby типу **Shows** теку `MEDIA_LIBRARY_PATH` (за замовчуванням `storage/library`).

---

## 6. Приклади використання

### Підписки

```
"Підпишись на канал @veritasium приватно. Нотатка: фізика і наука"
"Покажи всі мої публічні підписки"
```

### Стрічка та Watch Later

```
"Що нового вийшло в моїх підписках за останній тиждень?"
"Покажи лише Shorts за останні 3 дні"
"Додай це відео до watch later, пріоритет high, нотатка: цікава ідея про пам'ять"
"Що в мене в черзі на перегляд із високим пріоритетом?"
"Позначити пункт watch later 42 як done"
```

### Аналіз контенту

```
"Зроби короткий переказ відео dQw4w9WgXcQ"
"Виділи ключові тези з транскрипції цього відео: [URL]"
"Покажи топ-20 коментарів під останнім відео каналу @3blue1brown"
"Що пише сам автор каналу в коментарях до цього відео?"
```

### Експорт

```
"Експортуй мої публічні підписки в OPML"
"Збережи всі підписки як JSON"
"Імпортуй підписки з файлу C:\Downloads\subs.opml"
```

---

## 7. Структура проєкту

```
ytome/
├── src/
│   ├── db/
│   │   ├── init.ts           # Схема SQLite
│   │   ├── queries.ts        # Канали, відео, транскрипції
│   │   ├── queries-v2.ts     # Watch later, коментарі
│   │   └── migrate-002.ts    # Міграція: нові таблиці
│   ├── youtube/
│   │   ├── api.ts            # YouTube Data API v3
│   │   ├── comments.ts       # Завантаження коментарів
│   │   └── export.ts         # Експорт OPML / JSON
│   ├── scheduler/
│   │   └── index.ts          # Cron: планова перевірка відео
│   └── mcp/
│       ├── index.ts          # MCP сервер (stdio, Claude Desktop)
│       └── server-http.ts    # MCP сервер (HTTP/SSE, claude.ai)
├── storage/
│   ├── archive.db            # База даних SQLite (створюється при init)
│   ├── thumbnails/           # Мініатюри відео (.jpg)
│   ├── transcripts/          # Кеш транскрипцій
│   ├── media/                # Аудіо/відео на запит
│   └── exports/              # OPML та JSON експорти
├── .env                      # Конфігурація (API ключ, шляхи)
├── .env.example              # Шаблон конфігурації
├── package.json
└── tsconfig.json
```

### Основні npm-скрипти

```bash
npm run build        # Компіляція TypeScript
npm run start:local  # Запустити MCP сервер (stdio)
npm run start:server # Запустити HTTP/SSE сервер
npm run scheduler    # Запустити лише фоновий планувальник
npm run db:init      # Ініціалізація бази даних
```

---

*ytome v1.1.1 · BSD 3-Clause License · Vladyslav V. Prodan · 2026*
