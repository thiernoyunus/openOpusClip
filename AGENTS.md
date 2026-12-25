# AGENTS.md

This file provides guidance to Codex (Codex.ai/code) when working with code in this repository.

## Waiting on slow commands

Half of all command time in this repo's past sessions was spent in `sleep` loops waiting for something else. Avoid that:

- **Start anything over a minute in the background** (packaging, `build-stage.sh`, long renders, uploads) and carry on with other work. Look at it again when you are told it finished, or when you next have nothing else to do; don't poll its log.
- **If you must wait, wait on the process**, not on text in a log: a loop that greps for "done" runs to its time limit when the command crashes. Check for the failure case too.
- **Know what is normal.** `npm run build` in `dashboard/` takes about 5 seconds, lint up to 10, the Python tests about 25, one packaged Mac version 8 to 10 minutes. If a command takes 5 times longer than that, stop it and find out why instead of waiting or starting it again.
- **Check free disk space first** (`df -h .`) before packaging or when a build is unusually slow. The Mac has filled up several times during packaging.
- **Don't repeat a build or test run when no file has changed** since the last one.
- **A browser page that doesn't load within 30 seconds won't.** Check that the server is up with `curl` before opening it.

## Project Overview

OpenShorts is an AI-powered vertical video generator that transforms long YouTube videos or local uploads into viral-ready short clips (9:16 format) for TikTok, Instagram Reels, and YouTube Shorts. Uses Google Gemini 2.0 Flash for viral moment detection and title generation.

## Development Commands

### First-time setup (fresh clone or worktree)
```bash
scripts/dev-setup.sh   # Python + all four npm folders at once; skips what is already installed
```

### Local Development (Docker)
```bash
docker compose up --build   # Build and run full stack
```
- Backend: http://localhost:8000 (FastAPI/Uvicorn)
- Frontend: http://localhost:5175 (Vite proxies API calls to backend)

### Frontend Only (Dashboard)
```bash
cd dashboard
npm install
npm run dev       # Dev server with HMR (port 5173)
npm run build     # Production build
npm run lint      # ESLint (strict, --max-warnings 0)
```

### Backend Only
```bash
pip install -r requirements.txt
uvicorn app:app --host 0.0.0.0 --port 8000
```

### Check everything before pushing
```bash
scripts/check.sh               # all lint, type checks, builds and tests, at the same time
scripts/check.sh python lint   # only the checks whose name contains one of these words
```

## Architecture

### Core Processing Pipeline
1. **Ingest** - YouTube download (yt-dlp) or local upload
2. **Transcription** - faster-whisper with word-level timestamps
3. **Scene Detection** - PySceneDetect for segment boundaries
4. **AI Analysis** - Gemini identifies 3-15 viral moments (15-60 sec each)
5. **FFmpeg Extraction** - Precise clip cutting
6. **AI Cropping** - Vertical reframing with subject tracking
7. **S3 Backup** - Silent background upload
8. **Social Distribution** - Zernio API (publish, schedule, calendar, analytics)

### Key Files
| File | Purpose |
|------|---------|
| `main.py` | Core video processing: transcription, scene detection, clip extraction, vertical reframing |
| `app.py` | FastAPI server with async job queue and REST endpoints |
| `editor.py` | Gemini AI integration for caption enhancement and b-roll suggestions |
| `s3_uploader.py` | AWS S3 upload with caching |
| `dashboard/src/App.jsx` | Main React component with state management |

### Dual-Mode Video Reframing
- **TRACK Mode** (single subject): MediaPipe face detection + YOLOv8 fallback with "Heavy Tripod" stabilization
- **GENERAL Mode** (groups/landscapes): Blurred background layout preserving full width

### Key Classes
- `SmoothedCameraman` - Stabilized camera movement with safe zone logic (prevents jitter)
- `SpeakerTracker` - Prevents rapid speaker switching, handles temporary occlusions

### API Endpoints
| Method | Route | Purpose |
|--------|-------|---------|
| POST | `/api/process` | Submit video for processing |
| GET | `/api/status/{job_id}` | Poll job status and logs |
| POST | `/api/social/post` | Publish/schedule a clip via Zernio |
| GET | `/api/social/accounts` | List connected social accounts (Zernio) |
| GET | `/api/social/connect/{platform}` | Get OAuth URL to connect an account |
| GET/PUT/DELETE | `/api/social/posts[/{id}]` | List, reschedule, delete scheduled posts |
| GET | `/api/social/analytics` | Per-post/per-account stats (Zernio) |

### Concurrency Model
Async job queue with semaphore-based concurrency control. Configure via `MAX_CONCURRENT_JOBS` env var (default: 5). Jobs auto-cleanup after 1 hour.

## Environment Variables

**Server-side (.env):**
- `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `AWS_S3_BUCKET` - For S3 backup
- `MAX_CONCURRENT_JOBS` - Concurrent processing limit (default: 5)
- `VITE_API_URL` - Production API URL override
- `ALLOWED_ORIGINS` - Address(es) of a dashboard hosted apart from the backend (needed with `VITE_API_URL`; other websites are refused)

**Client-side (localStorage, encrypted):**
- `GEMINI_API_KEY` - Google Gemini API key (required)
- `ZERNIO_API_KEY` - Zernio API key for social posting, scheduling & analytics (optional)

> API keys are stored encrypted in the browser and sent via headers only when needed. Never stored server-side.

## Tech Stack
- **Backend:** Python 3.11, FastAPI, google-genai, faster-whisper, ultralytics (YOLOv8), mediapipe, opencv-python, yt-dlp, FFmpeg, httpx
- **Frontend:** React 18, Vite 4, Tailwind CSS 3.4
- **External APIs:** Google Gemini, Zernio
- **Infrastructure:** Docker + Docker Compose, AWS S3
