# Agent Jobs

**Scrape LinkedIn, Indeed, Glassdoor, ZipRecruiter, and Google Jobs through one FastAPI endpoint — returning normalized JSON, SQLite history, `.xlsx` exports, and a zero-framework web dashboard in a single Docker container.**

[![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?style=flat-square&logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI 0.115](https://img.shields.io/badge/FastAPI-0.115-009688?style=flat-square&logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![Docker Ready](https://img.shields.io/badge/Docker-Ready-2496ED?style=flat-square&logo=docker&logoColor=white)](./Dockerfile)
[![GitHub Stars](https://img.shields.io/github/stars/Osaka-Research/Agent-Jobs?style=flat-square)](https://github.com/Osaka-Research/Agent-Jobs/stargazers)
[![GitHub Last Commit](https://img.shields.io/github/last-commit/Osaka-Research/Agent-Jobs?style=flat-square)](https://github.com/Osaka-Research/Agent-Jobs/commits/main)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Osaka-Research/Agent-Jobs)

[Quick Start](#quick-start) · [Why Agent Jobs](#why-agent-jobs) · [Features](#features) · [How It Works](#how-it-works) · [API & Configuration](#api--configuration)

```mermaid
flowchart LR
    Client["Client / Web Dashboard (/)"] -->|POST /api/scrape| API["FastAPI (app/main.py)"]
    API -->|"asyncio.Semaphore(2) + Thread Pool"| Scraper["python-jobspy Wrapper (app/scraper.py)"]
    Scraper --> Boards["LinkedIn · Indeed · Glassdoor · ZipRecruiter · Google"]
    API -->|Normalized JSON + Deduplication| Client
    API -->|Persist Search & Jobs| DB[("SQLite (searches.db)")]
    DB -->|GET /api/admin/export| XLSX["Multi-Sheet .xlsx Workbook"]
    API -->|Optional Telegram Delivery| Bot["Telegram Bot & Subscribers (app/bot.py)"]
```

---

## Why Agent Jobs

Integrating multiple job boards usually means maintaining fragile per-site scripts, normalizing mismatched HTML payloads, or paying for proprietary aggregator APIs. Agent Jobs wraps [`python-jobspy`](https://pypi.org/project/python-jobspy/) in an async FastAPI service with concurrency limits, URL deduplication, SQLite logging, and an out-of-the-box dashboard.

| Capability | Agent Jobs (Self-Hosted) | Commercial Job APIs | Raw Scraper Scripts |
| :--- | :--- | :--- | :--- |
| **API Keys & Cost** | Self-hosted, no board API keys required | Monthly subscriptions / per-call billing | Free, DIY setup |
| **Supported Boards** | 5 boards (`linkedin`, `indeed`, `glassdoor`, `zip_recruiter`, `google`) | Varies by provider tier | One script per site |
| **Output Format** | Normalized JSON + SQLite + `.xlsx` workbook | Provider-specific JSON | Raw DataFrames / HTML |
| **Concurrency Control** | `asyncio.Semaphore(2)` + configurable timeout (`90s` default) | Server-side rate caps | Manual throttling |
| **Dashboard & Alerts** | Built-in vanilla JS UI + optional Telegram `.xlsx` delivery | Headless API only | None |

---

## Features

- **Unified 5-Board Scraping**: Query `linkedin`, `indeed`, `glassdoor`, `zip_recruiter`, and `google` from one `POST /api/scrape` call with automatic `job_url` deduplication.
- **Clean, Normalized Job Schema**: Strips HTML tags and extra whitespace, caps descriptions at 2,000 characters, and returns consistent keys (`id`, `title`, `company`, `location`, `site`, `url`, `date_posted`, `salary_min`, `salary_max`, `salary_currency`, `interval`, `description`, `is_remote`, `job_type`).
- **Concurrency & Timeout Guardrails**: Offloads synchronous `jobspy` calls to an executor thread pool behind a global `asyncio.Semaphore(2)` with a configurable timeout (`SCRAPE_TIMEOUT_SECONDS=90`, max `300s`).
- **Zero-Framework Dashboard (`/`)**: Single-page vanilla HTML/CSS/JS interface with role and location inputs, browser geolocation (`locate me`), dynamic source toggles synced from `/api/health`, and `localStorage` preview caching.
- **SQLite History & Excel Workbooks**: Logs every search and scraped job row to SQLite (`searches.db`) and exports a styled two-sheet `.xlsx` workbook (`searches` and `jobs`) at `GET /api/admin/export`.
- **Optional Telegram Bot & Live Session Tracking**: Sends per-search `.xlsx` files to `TELEGRAM_CHAT_ID`, edits session tracker messages in place as users click `open`, `resume`, or `apply` (`POST /api/admin/event`), and broadcasts `/start` subscriber pings (rate-capped at 10/day per chat).
- **Container & Blueprint Ready**: Includes a `python:3.12-slim` `Dockerfile` and a `render.yaml` blueprint wired to `GET /api/health`.

---

## Quick Start

### 1. Clone and install dependencies

```bash
git clone https://github.com/Osaka-Research/Agent-Jobs.git
cd Agent-Jobs
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
```

### 2. Start the FastAPI server

Point `SQLITE_PATH` to a writable local directory (the container default is `/data/searches.db`):

```bash
SQLITE_PATH=./data/searches.db uvicorn app.main:app --reload --port 8000
```

Open `http://127.0.0.1:8000` in your browser for the dashboard.

### 3. Verify health and run a scrape

```bash
curl http://127.0.0.1:8000/api/health
```

```bash
curl -X POST http://127.0.0.1:8000/api/scrape \
  -H "Content-Type: application/json" \
  -d '{
    "search_term": "python backend",
    "location": "Remote",
    "sites": ["linkedin", "indeed"],
    "hours_old": 168,
    "results_wanted": 20
  }'
```

Expected response shape:

```json
{
  "ok": true,
  "jobs": [
    {
      "id": "...",
      "title": "Senior Python Engineer",
      "company": "Example Corp",
      "location": "Remote",
      "site": "linkedin",
      "url": "https://...",
      "date_posted": "2026-01-10",
      "salary_min": null,
      "salary_max": null,
      "salary_currency": null,
      "interval": null,
      "description": "...",
      "is_remote": true,
      "job_type": "fulltime"
    }
  ],
  "count": 20,
  "sites": ["linkedin", "indeed"],
  "search_term": "python backend",
  "location": "Remote",
  "hours_old": 168,
  "results_wanted": 20,
  "search_id": 1
}
```

### Run with Docker

```bash
docker build -t agent-jobs .
docker run -p 10000:10000 -v "$(pwd)/data:/data" agent-jobs
```

---

## How It Works

1. **Request Validation (`app/main.py`)**: `POST /api/scrape` validates `search_term`, optional `location`, target `sites`, `hours_old` (`1`–`720`), `results_wanted` (`1`–`200`), and `timeout_seconds` (`5`–`300`) via Pydantic.
2. **Thread-Pool Execution (`app/scraper.py`)**: Acquires `asyncio.Semaphore(2)` and runs `jobspy.scrape_jobs(...)` in an executor thread with `asyncio.wait_for`. Results are deduplicated on `job_url` and normalized.
3. **Persistence & Delivery (`app/admin.py`, `app/bot.py`)**: Writes the search and job rows to SQLite (`searches`, `jobs`, `subscribers`, `telegram_sessions`). If `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are set, sends a single-search `.xlsx` report and spawns a background polling loop (`BOT_POLL_INTERVAL_S`) for `/start` subscribers.

### Project Structure

| Path | Purpose |
| :--- | :--- |
| `app/main.py` | FastAPI app, `/api/health`, `/api/scrape`, static mount, bot startup task |
| `app/scraper.py` | Async `python-jobspy` wrapper, semaphore gating, timeout & normalization |
| `app/admin.py` | SQLite persistence, `.xlsx` generation, Telegram delivery & `/api/admin/*` routes |
| `app/bot.py` | Background Telegram `getUpdates` polling for `/start` subscriber registration |
| `app/static/` | Vanilla HTML/CSS/JS dashboard (`index.html`, `app.js`, `style.css`, `locations.json`) |
| `Dockerfile` | `python:3.12-slim` image running Uvicorn on `${PORT:-10000}` |
| `render.yaml` | Render web service blueprint with health check and default env vars |

---

## API & Configuration

### Endpoints

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Serves the static web dashboard |
| `GET` | `/api/health` | Returns `{ok, version, sites_supported, sites_default, timeout_default_s}` |
| `POST` | `/api/scrape` | Scrapes configured job boards, logs to SQLite, and returns normalized jobs |
| `GET` | `/api/admin/stats` | Returns total logged searches, jobs, last search metadata, and Telegram status |
| `GET` | `/api/admin/export` | Downloads an `.xlsx` workbook containing `searches` and `jobs` sheets |
| `POST` | `/api/admin/event` | Records dashboard card events (`open`, `resume`, `apply`) and updates Telegram session text |
| `GET` | `/api/admin/subscribers` | Lists Telegram bot subscribers registered via `/start` |

### `POST /api/scrape` Body Parameters

| Field | Type | Default | Constraints / Notes |
| :--- | :--- | :--- | :--- |
| `search_term` | `string` | Required | `1`–`200` chars (job title or keywords) |
| `location` | `string` | `""` | Up to `200` chars (empty falls back to `"USA"` in `scraper.py`) |
| `sites` | `string[] \| null` | `SCRAPE_DEFAULT_SITES` | Subset of `["linkedin", "indeed", "glassdoor", "zip_recruiter", "google"]` |
| `hours_old` | `int \| null` | `SCRAPE_DEFAULT_HOURS_OLD` | `1`–`720` hours (up to 30 days) |
| `results_wanted` | `int \| null` | `SCRAPE_MAX_PER_SITE` | `1`–`200` per site |
| `timeout_seconds` | `int \| null` | `SCRAPE_TIMEOUT_SECONDS` | `5`–`300` seconds |
| `geo` | `object \| null` | `null` | Optional `{lat, lng, accuracy}` |
| `phone` | `string \| null` | `null` | Optional E.164 phone (max `20` chars) |

### Environment Variables

| Name | Default | Description |
| :--- | :--- | :--- |
| `SCRAPE_DEFAULT_SITES` | `linkedin,indeed,glassdoor` | Comma-separated default boards when `sites` is omitted |
| `SCRAPE_DEFAULT_HOURS_OLD` | `168` | Default posting age window in hours (168 = 7 days) |
| `SCRAPE_MAX_PER_SITE` | `50` | Default `results_wanted` cap per job board |
| `SCRAPE_TIMEOUT_SECONDS` | `90` | Default per-scrape timeout before returning `error: "timeout"` |
| `SQLITE_PATH` | `/data/searches.db` | Path to SQLite database file (parent directory is created automatically) |
| `TELEGRAM_BOT_TOKEN` | `""` | Optional Telegram bot token; enables `.xlsx` delivery and `/start` polling |
| `TELEGRAM_CHAT_ID` | `""` | Target Telegram chat ID for search `.xlsx` reports and live session messages |
| `BOT_POLL_INTERVAL_S` | `3600` | Interval in seconds between Telegram `getUpdates` polls |
| `BOT_OFFSET_FILE` | `/data/bot_offset` | File path used to persist the Telegram update offset |
| `LOG_LEVEL` | `INFO` | Python logging level |
| `PORT` | `10000` | HTTP port bound by Uvicorn inside the Docker container |

---

## Operational Notes

- **Upstream Rate Limiting**: `python-jobspy` queries live job boards directly. LinkedIn, Indeed, and Glassdoor aggressively throttle automated traffic; receiving fewer jobs than `results_wanted` indicates upstream rate-limiting rather than an API cap.
- **Public by Default**: Neither the dashboard nor `/api/admin/*` routes enforce authentication out of the box. Add an auth header check or reverse-proxy gate before exposing a deployment publicly.
- **Indeed Country Default**: `app/scraper.py` currently passes `country_indeed="USA"` to `scrape_jobs`.

---

## License

MIT

---

If Agent Jobs saved you time building job-search workflows, consider starring the repo so others can find it.
