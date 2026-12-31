# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Git Workflow (follow every session)

Keep branches short-lived and merge fast — long-lived branches drift from `main` and cause painful divergence later.

- **Start every task from fresh `main`:** `git checkout main && git pull`. At the start of a new session, do this before building anything so we never work on stale code.
- **One task = one branch = one PR.** Never branch off another feature branch; never keep adding unrelated work to an existing branch.
- **Merge (or close) the PR before moving on** from a task or ending a session — don't strand work on a branch while `main` advances.
- **After a PR merges:** `git checkout main && git pull`, then delete the branch (local `git branch -d` + remote `git push origin --delete`). Start the next task from the updated `main`.
- **Don't repurpose a branch mid-stream** — if the work changes scope, cut a new branch.
- Sessions and branches are independent (archiving a session does nothing to git); a clean rhythm is one branch per task, merged before the session ends.

## Waiting on slow commands

Half of all command time in this repo's past sessions was spent in `sleep` loops waiting for something else. Avoid that:

- **Start anything over a minute in the background** (packaging, `build-stage.sh`, long renders, uploads) and carry on with other work. Look at it again when you are told it finished, or when you next have nothing else to do; don't poll its log.
- **If you must wait, wait on the process**, not on text in a log: a loop that greps for "done" runs to its time limit when the command crashes. Check for the failure case too.
- **Know what is normal.** `npm run build` in `dashboard/` takes about 5 seconds, lint up to 10, the Python tests about 25, one packaged Mac version 8 to 10 minutes. If a command takes 5 times longer than that, stop it and find out why instead of waiting or starting it again.
- **Check free disk space first** (`df -h .`) before packaging or when a build is unusually slow. The Mac has filled up several times during packaging.
- **Don't repeat a build or test run when no file has changed** since the last one.
- **A browser page that doesn't load within 30 seconds won't.** Check that the server is up with `curl` before opening it.

## Project Overview

OpenShorts is an AI-powered vertical video generator that transforms long YouTube videos or local uploads into viral-ready short clips (9:16 format) for TikTok, Instagram Reels, and YouTube Shorts. Uses an AI model (default `gemini-3.6-flash`, set in `gemini_models.py`) for viral moment detection and title generation. Past decisions and dropped approaches: `docs/decisions.md`.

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
npm run lint      # ESLint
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
2. **Transcription** - word-level timestamps from local Whisper (faster-whisper / MLX), local Cohere Transcribe 2 (MLX on Apple Silicon, transformers elsewhere, CrispASR on Intel Macs), or Soniox (API key)
3. **Scene Detection** - PySceneDetect for segment boundaries
4. **AI Analysis** - Gemini identifies viral moments (15-60 sec each): 3-15 for a video up to 20 minutes, about one per 2 minutes for a longer one, which is searched in parts
5. **FFmpeg Extraction** - Precise clip cutting
6. **AI Cropping** - Vertical reframing with subject tracking
7. **Social Distribution** - Zernio API (publish, schedule, calendar, analytics)

### Key Files
| File | Purpose |
|------|---------|
| `main.py` | Core video processing: transcription, scene detection, clip extraction, vertical reframing |
| `app.py` | FastAPI server with async job queue and REST endpoints |
| `editor.py` | Gemini AI integration for caption enhancement and b-roll suggestions |
| `llm.py` | Picks the AI provider for text prompts (Gemini native; ChatGPT plan via sign-in; OpenRouter, Claude, OpenAI, DeepSeek, xAI, MiMo, custom OpenAI-compatible) and lists each provider's live models |
| `failures.py` | Turns failure codes into the plain-language title and text on the failure screen (`failure` in `/api/status`). A new code goes in both `PIPELINE_FAILURE_CODES` lists and here |
| `chatgpt_auth.py` | Sign in with ChatGPT (OpenAI's official flow for local open-source apps): loopback login on 127.0.0.1:1455, tokens in `~/.openopusclip/chatgpt-auth.json` (0600, override with `CHATGPT_AUTH_FILE`), locked refresh |
| `trailer_story.py` | Podcast trailer: three AI jobs (read the episode, write the cut, check it), then the code cuts pauses, "um"s and stutters. Makes 1-3 trailers per episode from one reading, each on its own angle; the app lists them in `TrailerPicker.jsx`. No imports from main.py; `main.get_trailers` calls it |
| `edit_style.py` | Edit Styles section (`EditStylesPage.jsx`, `main.py --mode style`): the AI marks the graphics ("moments") over a raw talking-head video, the code cuts pauses, "um"s and retakes, and the speaker is cut out of their room (`_cutout.webm`, `_room.jpg`). All of it goes into `framing.look`; `remotion/src/compositions/StyledVideo.tsx` draws it with the look in `compositions/styles/` (one file per style; a new one also goes in `STYLES` and `GRADES` in edit_style.py, `STYLE_CAPTIONS` in main.py, the list in app.py and `EditStylesPage.jsx`), and `lib/editingStyle.ts` holds the placement maths. The editor changes it in `GraphicsPanel.jsx` |
| `translate.py` | Translate section: cuts the transcript into TV-style subtitle events (Netflix/BBC rules: 2 lines x 42 chars, 20 cps, 5/6-7 s, 2-frame gaps), translates them with the chosen AI provider, writes `subtitles.json`, exports SRT/VTT and burns subtitles in with ffmpeg. Also used by the clip generator's "Translate captions" option (`main.py --translate-clips`): moments are found on the original speech, then each clip's speech is translated and written into its framing.json as subtitle-style captions (words carry a `cue` number so a subtitle stays together; `subtitle` caption template) |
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
| POST | `/api/jobs/{job_id}/retry` | Rerun a failed job from where it stopped (reuses the kept video + transcript via `resume.json`; once clips are chosen, makes only the unfinished ones and never touches finished clips). A job running when the app stopped comes back as failed |
| GET/PUT | `/api/translate/{job_id}` | Load / save a Translate project's subtitles, style and export range |
| GET | `/api/translate/{job_id}/download` | SRT or VTT (translation, original, or both), optionally for a time range |
| POST | `/api/translate/{job_id}/retranslate` | Re-translate one subtitle (optionally "shorter") |
| POST/GET | `/api/translate/{job_id}/export[/{task_id}]` | Burn subtitles into an MP4 (any aspect, optional range) + matching SRT |
| POST | `/api/social/post` | Publish/schedule a clip via Zernio |
| GET | `/api/social/accounts` | List connected social accounts (Zernio) |
| GET | `/api/social/connect/{platform}` | Get OAuth URL to connect an account |
| GET/PUT/DELETE | `/api/social/posts[/{id}]` | List, reschedule, delete scheduled posts |
| GET | `/api/social/analytics` | Per-post/per-account stats (Zernio) |

### Concurrency Model
Async job queue with semaphore-based concurrency control. Configure via `MAX_CONCURRENT_JOBS` env var (default: 1). Finished projects are kept until deleted, unless `JOB_RETENTION_SECONDS` is set.

## Environment Variables

**Server-side (.env):**
- `MAX_CONCURRENT_JOBS` - Concurrent processing limit (default: 1)
- `VITE_API_URL` - Production API URL override
- `ALLOWED_ORIGINS` - Address(es) of a dashboard hosted apart from the backend (needed with `VITE_API_URL`; other websites are refused)

**Client-side (localStorage, encrypted):**
- `GEMINI_API_KEY` - Google Gemini API key (default AI provider)
- `ai_provider` / `ai_providers_v1` - chosen AI provider plus its key/model/address (optional; `dashboard/src/lib/aiSettings.js`)
- `ZERNIO_API_KEY` - Zernio API key for social posting, scheduling & analytics (optional)

> API keys are stored encrypted in the browser and sent via headers only when needed. Never stored server-side.

## Tech Stack
- **Backend:** Python 3.11, FastAPI, google-genai, faster-whisper, ultralytics (YOLOv8), mediapipe, opencv-python, yt-dlp, FFmpeg, httpx
- **Frontend:** React 18, Vite 8, Tailwind CSS 3.4
- **External APIs:** Google Gemini, Zernio
- **Infrastructure:** Docker + Docker Compose
