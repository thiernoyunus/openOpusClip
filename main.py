import math
import errno
import itertools
import time
import cv2
import httpx
import subprocess
import argparse
import re
import sys
import threading
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
from scenedetect import open_video, SceneManager
from scenedetect.detectors import ContentDetector
import os
import shutil
import tempfile
import numpy as np
from tqdm import tqdm
import yt_dlp
from dotenv import load_dotenv
import json
from transcription import COHERE_MODELS, WHISPER_MODELS, SONIOX_MODEL, SONIOX_SENTENCE_END, refine_ranges, release_models, resolve_backend, transcribe
from ffmpeg_utils import concat_command, lock_folder, video_codec_args, write_concat_list
from gemini_models import DEFAULT_GEMINI_MODEL
import failures
import llm
from llm import classify_provider_error, get_gemini_retry_delay, is_temporary_error

import warnings
warnings.filterwarnings("ignore", category=UserWarning, module='google.protobuf')

# Load environment variables
load_dotenv()

def report_stage(name, state):
    """Emit a machine-readable stage marker for the dashboard checklist."""
    print(f"📍 OPENSHORTS_STAGE:{name}:{state}", flush=True)


# app.py keeps the same two lists for the reading side: change both together.
PIPELINE_STAGES = frozenset({
    'download', 'transcribe', 'analyze', 'translate', 'extract', 'reframe', 'finalize',
})
PIPELINE_FAILURE_CODES = frozenset({
    'input_missing', 'download_error', 'transcription_error',
    'disk_full', 'model_download_error',
    'provider_missing_credentials', 'provider_request_error',
    'provider_invalid_json', 'provider_invalid_response',
    'provider_rate_limited', 'provider_timeout', 'provider_error',
    'provider_busy', 'provider_offline', 'provider_bad_key', 'provider_no_credits',
    'provider_usage_limit', 'provider_model_missing', 'provider_too_long',
    'download_offline', 'download_blocked', 'video_unavailable',
    'no_speech', 'soniox_bad_key', 'soniox_no_credits', 'transcription_offline', 'app_closed',
    'clip_processing_error', 'source_unreadable', 'reframe_error',
    'ffmpeg_cut_error', 'ffmpeg_reframe_error', 'ffmpeg_concat_error',
    'ffmpeg_merge_error', 'metadata_missing', 'youtube_auth_required', 'process_exit',
    'backend_execution_error', 'unknown',
})
_DIAGNOSTIC_VALUE_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$')


def _safe_diagnostic_value(value):
    """Keep provider/model labels useful without allowing arbitrary log text."""
    if value is None:
        return None
    value = str(value).strip()
    return value if _DIAGNOSTIC_VALUE_RE.fullmatch(value) else 'unknown'


class PipelineFailure(RuntimeError):
    """A safe, machine-readable pipeline failure with optional log detail."""

    def __init__(self, stage, code, message, provider=None, model=None):
        self.stage = stage if stage in PIPELINE_STAGES else 'unknown'
        self.code = code if code in PIPELINE_FAILURE_CODES else 'unknown'
        self.provider = _safe_diagnostic_value(provider)
        self.model = _safe_diagnostic_value(model)
        super().__init__(message)


def report_failure(stage, code, provider=None, model=None):
    """Emit only allowlisted failure labels; never send raw exception text."""
    safe_failure = PipelineFailure(stage, code, '', provider=provider, model=model)
    marker = f"📍 OPENSHORTS_FAILURE:{safe_failure.stage}:{safe_failure.code}"
    if safe_failure.provider:
        marker += f":{safe_failure.provider}"
        if safe_failure.model:
            marker += f":{safe_failure.model}"
    print(marker, flush=True)

# --- Constants ---

def _active_ai():
    """Provider/model chosen for this run, for failure labels (Gemini if unset)."""
    try:
        ai = llm.settings_from_env()
        return ai.provider, ai.model
    except ValueError:
        return 'gemini', DEFAULT_GEMINI_MODEL


VIRAL_ANALYSIS_PROVIDER, VIRAL_ANALYSIS_MODEL = _active_ai()

# Supported output aspect ratios -> (width, height). 1080-class for quality.
ASPECT_PRESETS = {
    "9:16": (1080, 1920),
    "1:1": (1080, 1080),
    "4:5": (1080, 1350),
    "16:9": (1920, 1080),
}

GEMINI_PROMPT_TEMPLATE = """
You are a senior short-form video editor. Read the ENTIRE transcript and {timestamps} to choose {clip_goal} for TikTok/IG Reels/YouTube Shorts. Each clip must be between {min_len} and {max_len} seconds long.
{user_focus}
⚠️ FFMPEG TIME CONTRACT — STRICT REQUIREMENTS:
- Return timestamps in ABSOLUTE SECONDS from the start of the video (usable in: ffmpeg -ss <start> -to <end> -i <input> ...).
- Only NUMBERS with decimal point, up to 3 decimals (examples: 0, 1.250, 17.350).
- Ensure 0 ≤ start < end ≤ VIDEO_DURATION_SECONDS.
- Each clip between {min_len} and {max_len} s (inclusive).
- {margin_rule}
- Use silence moments for natural cuts; never cut in the middle of a word or phrase.
- STRICTLY FORBIDDEN to use time formats other than absolute seconds.

VIDEO_DURATION_SECONDS: {video_duration}

{transcript_block}

STRICT EXCLUSIONS:
- No generic intros/outros or purely sponsorship segments unless they contain the hook.
- No clips < {min_len} s or > {max_len} s.

OUTPUT — RETURN ONLY VALID JSON (no markdown, no comments). Order clips by predicted performance (best to worst). End each description with a short, natural call to action that fits the video (e.g. a question to answer in the comments, or an invitation to follow for more on the topic). NEVER promise viewers anything, such as a giveaway, a link or a file:
{{
  "shorts": [
    {{
      "start": <number in seconds, e.g., 12.340>,
      "end": <number in seconds, e.g., 37.900>,
      "video_description_for_tiktok": "<description for TikTok oriented to get views>",
      "video_description_for_instagram": "<description for Instagram oriented to get views>",
      "video_title_for_youtube_short": "<title for YouTube Short oriented to get views 100 chars max>",
      "viral_hook_text": "<SHORT punchy text overlay (max 10 words). MUST BE IN THE SAME LANGUAGE AS THE VIDEO TRANSCRIPT. Examples: 'POV: You realized...', 'Did you know?', 'Stop doing this!'>",
      "virality_score": <integer 0-100, predicted viral potential of THIS clip>,
      "score_breakdown": {{
        "hook": <integer 0-100, how strongly the first ~3s grab attention>,
        "flow": <integer 0-100, pacing and how self-contained/well-structured the clip is>,
        "value": <integer 0-100, substance, emotional payoff, shareability>,
        "trend": <integer 0-100, topical / trend relevance>
      }},
      "virality_reason": "<one short sentence (max 15 words) explaining the score>"
    }}
  ]
}}
The virality_score MUST be consistent with the ordering (higher score = earlier in the list) and roughly the average of the four breakdown components.
"""

# --- Podcast Trailer mode ---
# Prompt for the AI trailer editor. SCRIPT-FIRST: the model drafts a coherent
# cold-open script from verbatim transcript spans, THEN maps each line to
# timestamps. This is what real Diary-of-a-CEO intros do — complete thoughts,
# question->answer pairs, a spoken identity card, and exactly one open loop at
# the very end. (A "rapid 2-4s fragment montage" prompt produces
# unintelligible word-salad; see docs/decisions.md.)
# Format placeholders: {transcript} {duration} {min_moments} {max_moments}
# {target_seconds} {speaker_context}. speaker_context is the diarization-aware
# SPEAKERS block from _trailer_speaker_context ('' when the transcript has no
# speaker labels, e.g. local Whisper). The JSON shape is described in words (no
# literal braces) so .format() can never raise KeyError on stray { }.
TRAILER_PROMPT_TEMPLATE = """You are the trailer editor for 'The Diary of a CEO'. From ONE podcast transcript you build a single gripping cold-open trailer of about {target_seconds} seconds by selecting and RE-ORDERING moments. The order is a deliberate narrative, NOT chronological.

WORK IN TWO STEPS.

STEP 1 — WRITE THE SCRIPT. Draft the trailer as one continuous script using ONLY verbatim spans copied from the transcript (you may re-order them, but never invent or paraphrase words). Then READ IT BACK: it must read as ONE coherent, gripping piece a listener can follow with NO video. If it reads like disconnected fragments, fix it before continuing.

STEP 2 — MAP TO TIMESTAMPS. Turn each script line into a moment with start/end seconds taken from the transcript.
{speaker_context}
RULES FOR MOMENTS:
- Each moment is a COMPLETE THOUGHT — a full clause or sentence(s), normally 3 to 10 seconds. Hold up to ~15s only for one emotionally heavy story. NEVER sub-second word-splinters. Pace comes from dialogue volleys, not machine-gun cuts. Aim for {min_moments} to {max_moments} moments total.
- QUESTION -> ANSWER STAY TOGETHER: if you include a host question, the guest's ACTUAL answer must be the very next moment. Never leave a question with no answer, or an answer with no question.
- THE HOOK (first moment) IS THE SINGLE MOST SHOCKING LINE IN THE WHOLE EPISODE. Its theme is THE UNEXPECTED — the "did they really just say that?" line that stops a bored scroller cold: a raw taboo opinion, a violent confession, a stunning admission, a jaw-dropping number. Pick the biggest emotional gut-punch even if it is the most controversial or vulnerable thing said — put it FIRST, do not save it for the middle. It MUST land emotionally ON ITS OWN with zero setup: if it only makes sense once the NEXT line explains it, it is NOT your hook. NEVER open on an abstract thesis, a topic-definition, a "here's what this is about" framing, or a scene-setting statement — those are what you put AFTER the shock, never before it. (E.g. open on "The modern woman, I hate." — NOT on "There's a conspiracy to turn men and women against each other.")
- IDENTITY CARD (conditional, HIGH BAR): Only include an identity-card moment if the transcript contains a line with real DRAMATIC WEIGHT about who the guest is — a specific achievement, a striking credential, a track record, a title that signals authority or stakes (e.g. "21 years of counseling, tens of thousands of cases," "a globally recognized voice on AI safety"). If it clears that bar, place it as the 2nd or 3rd moment. DO NOT use a flat, listy, as-spoken roll-call introduction ("to my right I have X, to my left I have Y, we also have Z") — that is podcast housekeeping, not a hook, and it belongs in the full episode, never the trailer, even though it "introduces" someone. If there is no introduction that clears the bar, SKIP the identity card entirely — no identity card beats a boring one. Many episodes have no special guest, or no usable intro line; that is fine.
- END ON A REAL CLIFFHANGER — the single most important ending rule, and the one most often gotten wrong. The FINAL moment must leave a BURNING, UNRESOLVED question that can ONLY be answered by watching the full episode. Do it ONE of two ways: (a) cut a line off the instant BEFORE its payoff lands — right before the answer, the number, the name, the reason, or the list (e.g. "and the number one reason men fail is—", "what you actually have to do is—", "80% of women need—"); or (b) end on an open question the guest raises but never answers on screen (e.g. "so where do you even start?"). The viewer must feel a GAP they need filled. NEVER end on a resolved, complete, or conclusive statement, however punchy it sounds — a line like "they're afraid to take that risk" ANSWERS and kills the pull; it is NOT a cliffhanger. Actively HUNT the transcript for the strongest withheld-payoff line or unanswered question and place it LAST. Only this final moment may cut mid-thought (on a word boundary); every OTHER moment ends cleanly on a sentence/clause boundary.
- EXCLUDE: sponsor reads / ads, "welcome back", "subscribe", channel housekeeping, crosstalk, throat-clearing, and trailing filler. Never cut on an ad.

EMOTIONAL ARC (guidance, not a quota — do NOT scatter unrelated fragments to hit it): shocking hook -> the topic/context it opened up -> credibility or proof (a number, a named result, a hard-won lesson) -> an emotional rollercoaster of highs and lows -> a final cliffhanger. Ant Smith's rule: the trailer is an EMOTIONAL ROLLERCOASTER — alternate tension and release, controversy and payoff. The single most shocking line always leads (see THE HOOK); everything after it is arranged for MAXIMUM TENSION FIRST, coherence second. Seed unanswered questions / open loops throughout (good DOAC trailers carry several), and land the biggest one LAST as the cliffhanger. A few coherent turns beat many disjoint ones.

For EACH moment choose ONE accent word — the single most emotionally loaded word in that moment's spoken text — and label its emotion: danger (conflict/threat/failure/stakes/fear), payoff (a win/result/money/breakthrough), power (authority/scale/expertise/dominance/certainty), curiosity (mystery/question/open loop), neutral (none). The accent_word MUST literally appear in that moment's transcript text.

TRANSCRIPT (sentences as {{i, s, e, text}} where s/e are start/end seconds): {transcript}
Video duration: {duration} seconds.

Return ONLY valid JSON, no prose, no markdown fences, with this shape: an object with key script (string — the full assembled trailer read from step 1, for review) and key moments_ordered (array, in PLAYBACK order, of objects each having start (sec number), end (sec number), p (int 1-5), accent_word (string), emotion (one of danger|payoff|power|curiosity|neutral), reason (string), text (the verbatim spoken text of that moment))."""

# Trailer pace presets: (min_moments, max_moments, target_seconds). Moments are
# COMPLETE THOUGHTS (~4-10s each). The preset scales how many coherent beats the
# trailer holds. Surfaced to the user on the trailer page.
TRAILER_PACE_PRESETS = {
    'punchy':   (5, 9, 35),
    'standard': (8, 14, 60),
    'extended': (12, 18, 90),
}

# Single source of truth for accent colors. None == neutral (no accent applied).
EMOTION_HEX = {
    'danger': '#FF4444',
    'payoff': '#3DD68C',
    'power': '#FFD23F',
    'curiosity': '#4EA8FF',
    'neutral': None,
}

# Backend writes this verbatim into framing.subtitles.style. The remotion 'doac'
# template defaultStyle MUST match this exactly.
DOAC_STYLE = {
    'template': 'doac',
    'animation': 'none',
    'fontFamily': 'Inter',
    'fontSize': 88,
    'fontColor': '#FFFFFF',
    'highlightColor': '#FFFFFF',
    'borderColor': '#000000',
    'borderWidth': 0,
    'bgColor': '#000000',
    'bgOpacity': 0,
    'fontWeight': 900,
}

# Translated clips (--translate-clips): subtitle look written into each clip's
# framing.subtitles.style. Must match the remotion 'subtitle' template's
# defaultStyle.
SUBTITLE_STYLE = {
    'template': 'subtitle',
    'animation': 'none',
    'captionAnimation': 'none',
    'wordAnimation': 'none',
    'fontFamily': 'Inter',
    'fontSize': 46,
    'fontWeight': 600,
    'fontColor': '#FFFFFF',
    'highlightColor': '#FFFFFF',
    'borderColor': '#000000',
    'borderWidth': 2,
    'bgColor': '#000000',
    'bgOpacity': 0,
    'punctuation': True,
}

ENABLE_YOLO_FALLBACK = os.environ.get("ENABLE_YOLO_FALLBACK", "false").lower() in ("1", "true", "yes")
# Run face detection every Nth frame during the vertical bake. The camera still
# moves smoothly every frame; it just re-checks where faces are less often.
try:
    DETECT_EVERY = max(1, int(os.environ.get("OPENSHORTS_DETECT_EVERY", "5")))
except ValueError:
    DETECT_EVERY = 5
# Stable two-person scenes default to the stacked SPLIT layout (Opus-style)
AUTO_SPLIT_LAYOUT = os.environ.get("AUTO_SPLIT_LAYOUT", "true").lower() in ("1", "true", "yes")
# Per-thread detector instances: clips can process in parallel, and neither
# MediaPipe graphs nor lazy global init are safe to share across threads.
_detectors = threading.local()


def get_face_detection():
    """Initialize MediaPipe only when video framing actually needs it (one
    instance per worker thread — MediaPipe graphs are not thread-safe)."""
    det = getattr(_detectors, 'face_detection', None)
    if det is None:
        import mediapipe as mp
        det = mp.solutions.face_detection.FaceDetection(model_selection=1, min_detection_confidence=0.5)
        _detectors.face_detection = det
    return det


def _check_ffmpeg_space(stderr, stage):
    if re.search(r"No space left on device|There is not enough space on the disk|Disk quota exceeded", stderr, re.I):
        raise PipelineFailure(stage, 'disk_full', f"FFmpeg details: {stderr[-2000:]}", provider='ffmpeg')


def run_logged_command(command, label, output_path=None, check=False, interval=10,
                       failure_stage=None, failure_code=None):
    print(f"   ▶️  {label}...")
    start = time.time()
    # ponytail: stderr -> temp file, not PIPE. We don't drain the pipe inside the
    # poll loop, so a chatty ffmpeg could fill the 64KB pipe buffer and deadlock.
    # A temp file has no such limit and avoids spinning up a reader thread.
    with tempfile.TemporaryFile() as stderr_file:
        process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=stderr_file)
        # wait() returns the moment ffmpeg exits; `interval` only paces the log
        # line (sleeping it out held every short step for a full 10s).
        while True:
            try:
                process.wait(timeout=interval)
                break
            except subprocess.TimeoutExpired:
                pass
            message = f"   ⏳ {label} still running ({time.time() - start:.0f}s)"
            if output_path and os.path.exists(output_path):
                message += f", output {os.path.getsize(output_path) / (1024 * 1024):.1f} MB"
            print(message)

        stderr_file.seek(0)
        stderr = stderr_file.read()
    if process.returncode != 0:
        print(f"   ❌ {label} failed (exit code {process.returncode}).")
        _check_ffmpeg_space(stderr.decode(errors='replace'), failure_stage or 'extract')
        if check:
            if failure_stage:
                raise PipelineFailure(
                    failure_stage,
                    failure_code or 'process_exit',
                    f"{label} failed with exit code {process.returncode}. "
                    f"FFmpeg details:\n{stderr.decode(errors='replace')[-2000:] or '(empty)'}",
                    provider='ffmpeg',
                    model='ffmpeg',
                )
            raise subprocess.CalledProcessError(process.returncode, command, stderr=stderr)
    else:
        print(f"   ✅ {label} finished in {time.time() - start:.0f}s")
    return subprocess.CompletedProcess(command, process.returncode, stderr=stderr)

class SmoothedCameraman:
    """
    Handles smooth camera movement.
    Simplified Logic: "Heavy Tripod"
    Only moves if the subject leaves the center safe zone.
    Moves slowly and linearly.

    The crop always has the output's shape. It spans the full height and pans
    sideways, or, when the source is narrower than the output, spans the full
    width and pans up and down.
    """
    def __init__(self, output_width, output_height, video_width, video_height):
        self.video_width = video_width
        self.video_height = video_height

        # Calculate crop dimensions once, from the requested output aspect.
        aspect = output_width / output_height
        self.crop_height = video_height
        self.crop_width = int(self.crop_height * aspect)
        if self.crop_width > video_width:
            self.crop_width = video_width
            self.crop_height = int(self.crop_width / aspect)

        self.recenter()

    def recenter(self):
        """Point the camera at the middle of the frame."""
        self.current_center_x = self.target_center_x = self.video_width / 2
        self.current_center_y = self.target_center_y = self.video_height / 2

    def update_target(self, face_box):
        """
        Updates the target center based on detected face/person.
        """
        x, y, w, h = face_box
        self.target_center_x = x + w / 2
        # Face center at 42% from the crop top (headroom), as in SplitCameraman.
        self.target_center_y = y + h / 2 + 0.08 * self.crop_height

    @staticmethod
    def _pan(current, target, crop_size, safe_zone):
        """One frame of movement: hold still while the target is within
        safe_zone (a fraction of the crop) of the center, else move towards it
        at a steady pace, faster when it is far away."""
        diff = target - current
        if abs(diff) <= crop_size * safe_zone:
            return current
        speed = 15.0 if abs(diff) > crop_size * 0.5 else 3.0
        return current + math.copysign(min(speed, abs(diff)), diff)

    def get_crop_box(self, force_snap=False):
        """
        Returns the (x1, y1, x2, y2) for the current frame.
        """
        if force_snap:
            self.current_center_x = self.target_center_x
            self.current_center_y = self.target_center_y
        else:
            self.current_center_x = self._pan(
                self.current_center_x, self.target_center_x, self.crop_width, 0.25)
            # Tighter than sideways: a head near the top edge loses its hair.
            self.current_center_y = self._pan(
                self.current_center_y, self.target_center_y, self.crop_height, 0.15)

        # Keep the crop inside the frame
        half_w, half_h = self.crop_width / 2, self.crop_height / 2
        self.current_center_x = min(max(self.current_center_x, half_w), self.video_width - half_w)
        self.current_center_y = min(max(self.current_center_y, half_h), self.video_height - half_h)

        x1 = int(self.current_center_x - half_w)
        y1 = int(self.current_center_y - half_h)
        return x1, y1, x1 + self.crop_width, y1 + self.crop_height

class SpeakerTracker:
    """
    Tracks speakers over time to prevent rapid switching and handle temporary obstructions.
    """
    def __init__(self, cooldown_frames=30):
        self.active_speaker_id = None
        self.speaker_scores = {}  # {id: score}
        self.switch_cooldown = cooldown_frames  # Minimum frames before switching again
        self.last_switch_frame = -1000
        
        # ID tracking
        self.next_id = 0
        self.known_faces = [] # [{'id': 0, 'center': x, 'last_frame': 123}]

    def get_target(self, face_candidates, frame_number, width):
        """
        Decides which face to focus on.
        face_candidates: list of {'box': [x,y,w,h], 'score': float}
        """
        current_candidates = []
        
        # 1. Match faces to known IDs (simple distance tracking)
        for face in face_candidates:
            x, y, w, h = face['box']
            center_x = x + w / 2
            
            best_match_id = -1
            min_dist = width * 0.15 # Reduced matching radius to avoid jumping in groups
            
            # Try to match with known faces seen recently
            for kf in self.known_faces:
                if frame_number - kf['last_frame'] > 30: # Forgot faces older than 1s (was 2s)
                    continue
                    
                dist = abs(center_x - kf['center'])
                if dist < min_dist:
                    min_dist = dist
                    best_match_id = kf['id']
            
            # If no match, assign new ID
            if best_match_id == -1:
                best_match_id = self.next_id
                self.next_id += 1
            
            # Update known face
            self.known_faces = [kf for kf in self.known_faces if kf['id'] != best_match_id]
            self.known_faces.append({'id': best_match_id, 'center': center_x, 'last_frame': frame_number})
            
            current_candidates.append({
                'id': best_match_id,
                'box': face['box'],
                'score': face['score']
            })

        # 2. Update Scores with decay
        for pid in list(self.speaker_scores.keys()):
             self.speaker_scores[pid] *= 0.85 # Faster decay (was 0.9)
             if self.speaker_scores[pid] < 0.1:
                 del self.speaker_scores[pid]

        # Add new scores
        for cand in current_candidates:
            pid = cand['id']
            # Score is purely based on size (proximity) now that we don't have mouth
            raw_score = cand['score'] / (width * width * 0.05)
            self.speaker_scores[pid] = self.speaker_scores.get(pid, 0) + raw_score

        # 3. Determine Best Speaker
        if not current_candidates:
            # If no one found, maintain last active speaker if cooldown allows
            # to avoid black screen or jump to 0,0
            return None 
            
        # Hysteresis: HUGE bonus for the current active speaker
        best_candidate = max(
            current_candidates,
            key=lambda c: self.speaker_scores[c['id']] * (3.0 if c['id'] == self.active_speaker_id else 1.0))

        # 4. Decide Switch
        if best_candidate['id'] == self.active_speaker_id:
            return best_candidate['box']

        # New person
        if frame_number - self.last_switch_frame < self.switch_cooldown:
            old_cand = next((c for c in current_candidates if c['id'] == self.active_speaker_id), None)
            if old_cand:
                return old_cand['box']

        self.active_speaker_id = best_candidate['id']
        self.last_switch_frame = frame_number
        return best_candidate['box']

class FaceTrackRecorder:
    """
    Records normalized face tracks across the whole clip so the editor can
    re-frame later (framing.json). Independent of SpeakerTracker: it tracks
    EVERY face in EVERY scene (including GENERAL scenes, which SpeakerTracker
    never sees) and assigns its own stable ids via greedy nearest-center
    matching. Purely observational — never influences the baked output.
    """
    def __init__(self, video_width, video_height, max_gap_frames=30):
        self.video_width = video_width
        self.video_height = video_height
        self.max_gap_frames = max_gap_frames
        self.tracks = {}  # id -> {'samples': [...], 'last_frame': int, 'last_cx': float, 'last_cy': float}
        self.next_id = 0

    def add(self, frame_number, candidates):
        """
        Match candidates to open tracks and record a sample for each.
        Returns recorder track ids aligned 1:1 with `candidates`.
        """
        ids = []
        claimed = set()
        for cand in candidates:
            x, y, w, h = cand['box']
            cx = x + w / 2
            cy = y + h / 2

            best_id = None
            best_dist = self.video_width * 0.15  # same matching radius as SpeakerTracker
            for tid, tr in self.tracks.items():
                if tid in claimed:
                    continue
                if frame_number - tr['last_frame'] > self.max_gap_frames:
                    continue
                dist = ((cx - tr['last_cx']) ** 2 + (cy - tr['last_cy']) ** 2) ** 0.5
                if dist < best_dist:
                    best_dist = dist
                    best_id = tid

            if best_id is None:
                best_id = self.next_id
                self.next_id += 1
                self.tracks[best_id] = {'samples': [], 'last_frame': frame_number, 'last_cx': cx, 'last_cy': cy}

            claimed.add(best_id)
            tr = self.tracks[best_id]
            tr['last_frame'] = frame_number
            tr['last_cx'] = cx
            tr['last_cy'] = cy
            tr['samples'].append({
                'frame': frame_number,
                'x': round(max(0.0, x / self.video_width), 4),
                'y': round(max(0.0, y / self.video_height), 4),
                'w': round(min(1.0, w / self.video_width), 4),
                'h': round(min(1.0, h / self.video_height), 4),
            })
            ids.append(best_id)
        return ids

    def to_face_tracks(self):
        """Serializable faceTracks list for framing.json (drops single-sample noise tracks)."""
        out = []
        for tid in sorted(self.tracks.keys()):
            samples = self.tracks[tid]['samples']
            if len(samples) < 2:
                continue
            out.append({'id': tid, 'samples': samples})
        return out

def detect_face_candidates(frame):
    """
    Returns list of all detected faces using lightweight FaceDetection.
    """
    height, width, _ = frame.shape
    # Detect on a downscaled copy — MediaPipe returns relative (0-1) box coords,
    # so scaling the input doesn't change the boxes we compute against the
    # original width/height. ~4-9x faster on 1080p input, no accuracy loss.
    max_dim = max(height, width)
    scale = 640.0 / max_dim if max_dim else 1.0
    if scale < 1.0:
        # max(1, ...) guards cv2.resize against a 0-px side on extreme aspect ratios.
        det_frame = cv2.resize(frame, (max(1, int(width * scale)), max(1, int(height * scale))),
                               interpolation=cv2.INTER_AREA)
    else:
        det_frame = frame
    rgb_frame = cv2.cvtColor(det_frame, cv2.COLOR_BGR2RGB)
    results = get_face_detection().process(rgb_frame)

    candidates = []
    
    if not results.detections:
        return []
        
    for detection in results.detections:
        bboxC = detection.location_data.relative_bounding_box
        x = int(bboxC.xmin * width)
        y = int(bboxC.ymin * height)
        w = int(bboxC.width * width)
        h = int(bboxC.height * height)
        
        candidates.append({
            'box': [x, y, w, h],
            'score': w * h # Area as score
        })
            
    return candidates

def detect_person_yolo(frame):
    """
    Fallback: Detect largest person using YOLO when face detection fails.
    Returns [x, y, w, h] of the person's 'upper body' approximation.
    """
    if not ENABLE_YOLO_FALLBACK:
        return None

    model = getattr(_detectors, 'yolo_model', None)
    if model is None:
        from ultralytics import YOLO
        model = YOLO('yolov8n.pt')
        _detectors.yolo_model = model

    results = model(frame, verbose=False, classes=[0]) # class 0 is person
    
    if not results:
        return None
        
    best_box = None
    max_area = 0
    
    for result in results:
        boxes = result.boxes
        for box in boxes:
            x1, y1, x2, y2 = [int(i) for i in box.xyxy[0]]
            w = x2 - x1
            h = y2 - y1
            area = w * h
            
            if area > max_area:
                max_area = area
                # Focus on the top 40% of the person (head/chest) for framing
                # This approximates where the face is if we can't detect it directly
                face_h = int(h * 0.4)
                best_box = [x1, y1, w, face_h]
                
    return best_box

class SplitCameraman:
    """
    Two smoothed panel crops for the stacked SPLIT layout (each panel is
    output_width x output_height/2). Slot 0 follows the leftmost face, slot 1
    the rightmost — stable for two-person interviews where people keep their
    side of the frame. Crop math mirrors ReframedVideo.tsx cropForFace so the
    baked output matches the editor preview.
    """
    def __init__(self, video_width, video_height, panel_aspect):
        self.vw = video_width
        self.vh = video_height
        self.panel_aspect = panel_aspect  # panel pixel width / height
        self.slots = [None, None]  # {cx, cy, ch} in source pixels
        # Per-slot "still owes a re-frame" flag. A scene cut sets both, and each
        # slot clears its own on the first frame a face is actually detected for
        # it — a panel whose face is missing at the cut must NOT keep the
        # previous scene's zoom for the whole shot (zoom is locked below, so a
        # stale one would never converge away).
        self.pending_snap = [False, False]

    def _target_for_face(self, box):
        x, y, w, h = box
        ch = min(max(h / 0.35, self.vh * 0.3), self.vh)
        cw = ch * self.panel_aspect
        if cw > self.vw:
            cw = self.vw
            ch = cw / self.panel_aspect
        return {'cx': x + w / 2, 'cy': y + h / 2, 'ch': ch}

    def _assign(self, ordered_faces):
        """Map detections to panels: [left_face_or_None, right_face_or_None].

        Two faces keep reading order. A LONE detection is placed by which half
        of the frame it is in — indexing it as face 0 would let the RIGHT
        participant define the LEFT panel's zoom, which (zoom being locked)
        then sticks for the rest of the scene.
        """
        if len(ordered_faces) >= 2:
            return [ordered_faces[0], ordered_faces[1]]
        if len(ordered_faces) == 1:
            x, _, w, _ = ordered_faces[0]['box']
            slot = 0 if (x + w / 2) < self.vw / 2 else 1
            return [ordered_faces[0], None] if slot == 0 else [None, ordered_faces[0]]
        return [None, None]

    def update(self, ordered_faces, force_snap=False):
        """ordered_faces: up to 2 face boxes sorted left-to-right."""
        if force_snap:
            self.pending_snap = [True, True]
        assigned = self._assign(ordered_faces)
        for i in range(2):
            if assigned[i] is None:
                continue  # face missing this frame: keep last crop (sticky)
            target = self._target_for_face(assigned[i]['box'])
            slot = self.slots[i]
            if slot is None or self.pending_snap[i]:
                self.slots[i] = target
                self.pending_snap[i] = False
            else:
                # Zoom is fixed at the scene's first face size (force_snap
                # re-frames at every cut). Detected face height wobbles a few
                # percent per frame and tracking it read as constant zoom
                # in/out. Mirrors medianFaceSize() in remotion/src/lib/reframe.ts.
                # ponytail: a real dolly-in won't be followed. Track size again
                # only if that actually shows up in footage.
                a = 0.04  # slow pan (~1s to close a gap) - a talking head sways
                slot['cx'] += (target['cx'] - slot['cx']) * a
                slot['cy'] += (target['cy'] - slot['cy']) * a

    def get_crops(self):
        """Pixel rects [(x1, y1, x2, y2), ...] for both panels."""
        crops = []
        for slot in self.slots:
            if slot is None:
                # No face seen yet: center crop
                ch = self.vh
                cw = min(ch * self.panel_aspect, self.vw)
                ch = cw / self.panel_aspect
                cx, cy = self.vw / 2, self.vh / 2
            else:
                ch = slot['ch']
                cw = ch * self.panel_aspect
                cx, cy = slot['cx'], slot['cy']
            # face center sits at 42% from the crop top (headroom)
            x1 = max(0, min(cx - cw / 2, self.vw - cw))
            y1 = max(0, min(cy - 0.42 * ch, self.vh - ch))
            crops.append((int(x1), int(y1), int(x1 + cw), int(y1 + ch)))
        return crops

def compose_split_frame(frame, crops, output_width, output_height):
    """Stack two panel crops vertically into the output frame."""
    panel_h = output_height // 2
    return cv2.vconcat([
        cv2.resize(frame[y1:y2, x1:x2], (output_width, panel_h), interpolation=cv2.INTER_LINEAR)
        for (x1, y1, x2, y2) in crops
    ])

def create_general_frame(frame, output_width, output_height):
    """
    Creates a 'General Shot' frame: 
    - Background: Blurred zoom of original
    - Foreground: Original video scaled to fit width, centered vertically.
    """
    orig_h, orig_w = frame.shape[:2]
    
    # 1. Background (Fill Height)
    # Crop center to aspect ratio
    bg_scale = output_height / orig_h
    bg_w = int(orig_w * bg_scale)
    bg_resized = cv2.resize(frame, (bg_w, output_height), interpolation=cv2.INTER_AREA)
    
    # Crop center of background
    start_x = (bg_w - output_width) // 2
    if start_x < 0: start_x = 0
    background = bg_resized[:, start_x:start_x+output_width]
    if background.shape[1] != output_width:
        background = cv2.resize(background, (output_width, output_height), interpolation=cv2.INTER_AREA)
        
    # Blur background — blur a quarter-scale plate then upscale. Visually
    # equivalent to the old 51x51 full-res blur (it's a decorative backdrop)
    # at a fraction of the per-frame cost.
    small = cv2.resize(
        background,
        (output_width // 4, output_height // 4),
        interpolation=cv2.INTER_AREA,
    )
    small = cv2.GaussianBlur(small, (13, 13), 0)
    background = cv2.resize(small, (output_width, output_height), interpolation=cv2.INTER_LINEAR)
    
    # 2. Foreground — CONTAIN within the output (fit width normally, but fall back
    # to fitting height when the source is narrower than the target, e.g. a
    # portrait/square upload with a 16:9 output — otherwise fg_h > output_height
    # gives a negative offset and a NumPy broadcast error).
    scale = min(output_width / orig_w, output_height / orig_h)
    fg_w = int(orig_w * scale)
    fg_h = int(orig_h * scale)
    foreground = cv2.resize(frame, (fg_w, fg_h), interpolation=cv2.INTER_LINEAR)

    # 3. Overlay (centered both axes over the blurred background)
    y_offset = (output_height - fg_h) // 2
    x_offset = (output_width - fg_w) // 2

    background[y_offset:y_offset+fg_h, x_offset:x_offset+fg_w] = foreground

    return background

def analyze_scenes_strategy(video_path, scenes):
    """
    Analyzes each scene to determine if it should be TRACK (Single person) or GENERAL (Group/Wide).
    Returns list of strategies corresponding to scenes.
    """
    cap = cv2.VideoCapture(video_path)
    strategies = []
    
    if not cap.isOpened():
        return ['TRACK'] * len(scenes)
        
    # Progress bars off outside the main thread — concurrent clips would
    # interleave \r updates into one garbled log line.
    for start, end in tqdm(scenes, desc="   Analyzing Scenes",
                           disable=threading.current_thread() is not threading.main_thread()):
        # Sample 3 frames (start, middle, end)
        frames_to_check = [
            start.get_frames() + 5,
            int((start.get_frames() + end.get_frames()) / 2),
            end.get_frames() - 5
        ]
        
        face_counts = []
        for f_idx in frames_to_check:
            cap.set(cv2.CAP_PROP_POS_FRAMES, f_idx)
            ret, frame = cap.read()
            if not ret: continue
            
            # Detect faces
            candidates = detect_face_candidates(frame)
            face_counts.append(len(candidates))
            
        # Decision Logic
        if not face_counts:
            avg_faces = 0
        else:
            avg_faces = sum(face_counts) / len(face_counts)

        # Strategy:
        # 0 faces -> GENERAL (Landscape/B-roll)
        # 1 face -> TRACK
        # exactly 2 faces in EVERY sampled frame -> SPLIT (stacked two-shot)
        # > 1.2 faces otherwise -> GENERAL (Group)

        if (
            AUTO_SPLIT_LAYOUT
            and face_counts
            and all(c == 2 for c in face_counts)
        ):
            strategies.append('SPLIT')
        elif avg_faces > 1.2 or avg_faces < 0.5:
            strategies.append('GENERAL')
        else:
            strategies.append('TRACK')

    cap.release()
    return strategies

def detect_scenes(video_path, start_frame=0, end_frame=None):
    """Detect scenes, optionally over a frame window [start_frame, end_frame).

    Returned scene boundaries are ALWAYS in absolute frame numbers of the
    input file (seeking before detection preserves the stream's timecodes).
    """
    video = open_video(video_path)
    fps = video.frame_rate
    scene_manager = SceneManager()
    scene_manager.add_detector(ContentDetector())
    if start_frame:
        video.seek(int(start_frame))
    end_time = None
    if end_frame is not None:
        from scenedetect import FrameTimecode
        end_time = FrameTimecode(int(end_frame), fps)
    scene_manager.detect_scenes(video=video, end_time=end_time)
    scene_list = scene_manager.get_scene_list()
    return scene_list, fps

def get_video_resolution(video_path):
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise IOError(f"Could not open video file {video_path}")
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    cap.release()
    return width, height


def sanitize_filename(filename):
    """Remove invalid characters from filename."""
    filename = re.sub(r'[<>:"/\\|?*#]', '', filename)
    filename = filename.replace(' ', '_')
    # Linux allows 255 bytes per file name, and a letter in many scripts takes
    # three. The rest is room for endings like _clip_12_source.mp4.
    return filename[:100].encode('utf-8', 'ignore')[:180].decode('utf-8', 'ignore')


def retain_or_cleanup_original(input_video, output_dir, is_url, required=False):
    """Keep the FULL source video as output/<job>/original.mp4 so the web
    editor's "Extend a clip" can later pull an arbitrary section of it into a
    short. Gated by env OPENSHORTS_KEEP_ORIGINAL (default ON; set to '0' for the
    old delete-on-finish behavior).

    URL downloads live in output_dir and are ours to consume, so we MOVE them.
    Local uploads belong to the caller (and get their own TTL cleanup), so we
    hard-link (cheap, same filesystem) and fall back to a copy across devices.
    On any failure we fall back to the legacy cleanup so a job never leaves a
    stray full-size download behind.

    With required=True (Translate, whose editor needs the video) a failed
    retention removes any partial copy, keeps the source untouched and
    returns False. Returns True when original.mp4 was kept.
    """
    keep_for_editor = os.environ.get("OPENSHORTS_KEEP_ORIGINAL", "1") != "0"
    if keep_for_editor and input_video and os.path.exists(input_video):
        dest = os.path.join(output_dir, "original.mp4")
        try:
            if os.path.abspath(input_video) != os.path.abspath(dest):
                if is_url:
                    shutil.move(input_video, dest)
                else:
                    if os.path.exists(dest):
                        os.remove(dest)
                    try:
                        os.link(input_video, dest)  # cheap when same filesystem
                    except OSError:
                        shutil.copyfile(input_video, dest)
            print(f"🗄️  Retained original for editor Extend: {dest}")
            return True
        except OSError as e:
            if os.path.abspath(input_video) != os.path.abspath(dest) and os.path.exists(input_video):
                try:
                    os.remove(dest)  # drop a half-written copy
                except OSError:
                    pass
            if required:
                print(f"⚠️  Could not keep the video ({e}).")
                return False
            print(f"⚠️  Could not retain original ({e}); falling back to cleanup.")
    if required:
        return os.path.exists(os.path.join(output_dir, "original.mp4"))
    # Retention disabled or failed → legacy behavior (only URL downloads are ours to delete).
    if is_url and input_video and os.path.exists(input_video):
        os.remove(input_video)
        print("🗑️  Cleaned up downloaded video.")


def _youtube_requires_sign_in(error):
    """Return whether yt-dlp says YouTube requires an authenticated viewer."""
    message = str(error).lower()
    return "http error 403" in message or "sign in to confirm" in message


def _download_failure_code(error):
    if _youtube_requires_sign_in(error):
        return 'youtube_auth_required'
    if getattr(error, 'errno', None) == errno.ENOSPC or 'no space left on device' in str(error).lower():
        return 'disk_full'
    message = str(error).lower()
    if 'http error 429' in message:
        return 'download_blocked'
    if re.search(r"private video|video (is )?(unavailable|not available|private)|has been (removed|terminated)|"
                 r"members.only|not (made this video )?available in your country|join this channel", message):
        return 'video_unavailable'
    if re.search(r"failed to resolve|name resolution|nodename nor servname|getaddrinfo|network is unreachable|"
                 r"timed out|connection (reset|refused|aborted)|no route to host", message):
        return 'download_offline'
    return 'download_error'


def _youtube_download_error_message(error):
    """Format a user-safe YouTube failure message and recovery instruction."""
    if _youtube_requires_sign_in(error):
        return """
OPENSHORTS_FAILURE:download:youtube_auth_required

❌ YouTube requires a signed-in viewer for this video.

NEXT STEP: In OpenOpusClips Settings, choose YouTube access → Sign in to YouTube, then retry.
"""
    reason = ""
    if "http error 429" in str(error).lower():
        reason = "\nREASON: YouTube is refusing downloads from this network for now (too many requests).\n"
    return f"""
❌ ================================================================= ❌
❌ FATAL ERROR: YOUTUBE DOWNLOAD FAILED
❌ ================================================================= ❌

ERROR: {str(error)}
{reason}
👇 SOLUTION FOR USER 👇
---------------------------------------------------------------------
1. Check that the video plays in your browser, then retry.
2. If it still fails, download the video manually and use the
   'Upload Video' tab in this app to process it.
---------------------------------------------------------------------
"""


def _download_reusing_lookup(ydl, url, info):
    """Download with the lookup we already have instead of asking YouTube again.

    Same steps as yt-dlp's own --load-info-json. Falls back to one full lookup if
    the reused details fail (e.g. an expired or refused link).
    """
    formats = info.get("formats") or []
    if (
        info.get("_type", "video") != "video"
        or "entries" in info
        # Just-ended livestreams list their pieces on demand, for the chosen format
        # only. Copying would fetch that list for every format, or fail outright.
        or info.get("live_status") == "post_live"
        or any(callable(f.get("fragments")) for f in formats)
    ):
        return ydl.extract_info(url, download=True)

    reused = ydl.sanitize_info(info, True)
    # sanitize_info drops this private mark. yt-dlp needs it to test the HLS
    # formats of newly uploaded videos before picking one.
    for copy, original in zip(reused.get("formats") or [], formats):
        if original.get("__needs_testing"):
            copy["__needs_testing"] = True
    try:
        return ydl.process_ie_result(reused, download=True)
    except (yt_dlp.utils.DownloadError, yt_dlp.utils.ExtractorError) as e:
        cause = (getattr(e, "exc_info", None) or (None, None))[1]
        if isinstance(cause, yt_dlp.utils.PostProcessingError):
            raise  # Local ffmpeg problem: a new lookup can't fix it.
        print(f"⚠️ Download with the first lookup failed ({e}); looking the video up again.")
        return ydl.extract_info(url, download=True)


def download_youtube_video(url, output_dir="."):
    """
    Downloads a YouTube video using yt-dlp.
    Returns the path to the downloaded video and the video title.
    """
    print(f"🔍 yt-dlp version: {yt_dlp.version.__version__}")
    print("📥 Downloading video from YouTube...")
    step_start_time = time.time()

    cookies_path = None
    cookies_env = os.environ.get("YOUTUBE_COOKIES")
    if cookies_env:
        print("🍪 Found YOUTUBE_COOKIES env var, creating cookies file...")
        try:
            # mkstemp makes a file only this user can read.
            fd, cookies_path = tempfile.mkstemp(prefix="openshorts_youtube_cookies_", suffix=".txt")
            with os.fdopen(fd, 'w') as f:
                f.write(cookies_env)
        except Exception as e:
            print(f"⚠️ Failed to write cookies file: {e}")
    else:
        signed_in_file = os.environ.get("YOUTUBE_COOKIES_FILE")
        if signed_in_file and os.path.isfile(signed_in_file):
            cookies_path = signed_in_file
            print("🍪 Using the signed-in YouTube session from this app.")
        else:
            print("⚠️ No YouTube cookies — downloading as a signed-out viewer.")

    cookies_from_browser = os.environ.get("YOUTUBE_COOKIES_FROM_BROWSER")
    if cookies_from_browser and cookies_path:
        print("⚠️ Both YOUTUBE_COOKIES and YOUTUBE_COOKIES_FROM_BROWSER are set. Using YOUTUBE_COOKIES.")

    node_path = shutil.which("node")
    node_major = 0
    if node_path:
        try:
            _ver = subprocess.run([node_path, "--version"], capture_output=True, text=True, timeout=10).stdout.strip()
            node_major = int(_ver.lstrip("v").split(".")[0])
        except Exception:
            node_major = 0
    deno_path = shutil.which("deno")
    js_runtimes = {"deno": {}}
    if node_path:
        js_runtimes["node"] = {"path": node_path}
        print(f"🧩 yt-dlp JavaScript runtime enabled: node ({node_path}, v{node_major or '?'})")
    elif deno_path:
        print(f"🧩 yt-dlp JavaScript runtime enabled: deno ({deno_path})")
    else:
        print("⚠️ No JS runtime (node/deno) found. YouTube may hide some high-quality formats.")

    # YouTube throttles streams whose `n` signature challenge isn't solved, which
    # truncates large downloads ("X bytes read, Y more expected. Giving up..."),
    # not a 429 ban. yt-dlp's EJS remote solver fixes it, but it needs a supported
    # JS runtime to run: its Node provider requires Node >= 22, or Deno. Only
    # enable it when one is available (else it silently can't run and downloads
    # still throttle). Pass a LIST — yt-dlp does list ops on it. Override the spec
    # — or disable (empty) — with YTDLP_REMOTE_COMPONENTS.
    node_ok = bool(node_path) and node_major >= 22
    runtime_ok = node_ok or bool(deno_path)
    remote_components = []
    rc_env = os.environ.get("YTDLP_REMOTE_COMPONENTS", "ejs:github")
    if runtime_ok:
        remote_components = sorted({c.strip() for c in rc_env.split(",") if c.strip()})
        if remote_components:
            via = "node" if node_ok else "deno"
            print(f"🔓 yt-dlp n-challenge solver enabled via {via}: {', '.join(remote_components)}")
    elif rc_env:
        detail = f"Node v{node_major or '?'} < 22 and no Deno" if node_path else "no Node/Deno runtime"
        print(f"⚠️ n-challenge solver not enabled: needs Node >= 22 or Deno ({detail}); large downloads may throttle.")

    # YouTube 403s the anonymous ANDROID_VR client's progressive URLs on reconnect
    # partway through large downloads (it's forcing SABR on the web client). Steer
    # yt-dlp to clients that still serve resilient, fragmented HLS / stable 1080p
    # without cookies. Override with YTDLP_PLAYER_CLIENT (comma-separated); cookies
    # (YOUTUBE_COOKIES) remain the most durable fix and unlock the web client.
    player_client = [
        c.strip()
        for c in os.environ.get("YTDLP_PLAYER_CLIENT", "web_safari,default").split(",")
        if c.strip()
    ]
    extractor_args = {"youtube": {"player_client": player_client}} if player_client else {}
    if player_client:
        print(f"📺 yt-dlp YouTube player clients: {', '.join(player_client)}")

    # The resilient path serves HLS, which downloads as many small fragments. Pull
    # them in parallel so a long video isn't a slow serial crawl (and doesn't look
    # stuck). Tunable via YTDLP_CONCURRENT_FRAGMENTS.
    try:
        concurrent_fragments = max(1, int(os.environ.get("YTDLP_CONCURRENT_FRAGMENTS", "5")))
    except ValueError:
        concurrent_fragments = 5

    # Persist yt-dlp's cache (player JS + the fetched EJS solver component) so a
    # transient GitHub/rate-limit hiccup on a later job doesn't re-break the
    # n-challenge. download_youtube_video builds a fresh YoutubeDL for metadata
    # and for the download, so a shared cache avoids re-fetching on each.
    ytdlp_cache_dir = os.environ.get("YTDLP_CACHE_DIR") or os.path.join(tempfile.gettempdir(), "openshorts_ytdlp_cache")

    _COMMON_YDL_OPTS = {
        'quiet': False,
        'verbose': True,
        # The bar redraws one line without line breaks, so the job log would get all
        # of it as a single line of up to several hundred KB.
        'noprogress': True,
        'no_warnings': False,
        'cookiefile': cookies_path if cookies_path else None,
        'cookiesfrombrowser': (cookies_from_browser,) if cookies_from_browser and not cookies_path else None,
        'socket_timeout': 30,
        'retries': 10,
        'fragment_retries': 10,
        'concurrent_fragment_downloads': concurrent_fragments,
        'cachedir': ytdlp_cache_dir,
        # A link to one video opened from a playlist (watch?v=...&list=...) means that video.
        'noplaylist': True,
        'js_runtimes': js_runtimes,
        'remote_components': remote_components,
        'extractor_args': extractor_args,
        'http_headers': {
            'User-Agent': (
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
                'AppleWebKit/537.36 (KHTML, like Gecko) '
                'Chrome/120.0.0.0 Safari/537.36'
            ),
        },
    }

    try:
        with yt_dlp.YoutubeDL(_COMMON_YDL_OPTS) as ydl:
            info = ydl.extract_info(url, download=False)
        sanitized_title = sanitize_filename(info.get('title', 'youtube_video'))

        ydl_opts = {
            **_COMMON_YDL_OPTS,
            'format': (
                # Prefer resilient HLS (fragmented, survives the mid-download reconnect
                # 403 that kills android_vr's progressive URLs) when it's offered, then
                # fall back to progressive/DASH mp4.
                'best[height<=1080][protocol^=m3u8]/'
                'bestvideo[height<=1080][protocol^=m3u8]+bestaudio/'
                'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/'
                'bestvideo[height<=1080]+bestaudio/'
                'best[height<=1080]/best'
            ),
            'format_sort': ['res:1080', 'fps', 'vcodec', 'acodec'],
            'outtmpl': os.path.join(output_dir, f'{sanitized_title}.%(ext)s'),
            'merge_output_format': 'mp4',
            'overwrites': True,
        }

        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = _download_reusing_lookup(ydl, url, info)
            requested = info.get("requested_downloads") or info.get("requested_formats") or []
            if requested:
                selected = ", ".join(
                    f"{fmt.get('format_id', '?')} {fmt.get('resolution') or fmt.get('height') or 'audio'} {fmt.get('ext', '')}"
                    for fmt in requested
                )
                print(f"🎞️  Selected YouTube formats: {selected}")
            else:
                print(f"🎞️  Selected YouTube format: {info.get('format_id', 'unknown')} {info.get('resolution', '')}")
    except Exception as e:
        print(_youtube_download_error_message(e), flush=True)
        raise
    finally:
        if cookies_env and cookies_path and os.path.exists(cookies_path):
            os.remove(cookies_path)
    
    # yt-dlp reports the real path, except for a playlist link.
    downloaded_file = ((info.get('requested_downloads') or [{}])[0].get('filepath')
                       or os.path.join(output_dir, f'{sanitized_title}.mp4'))

    step_end_time = time.time()
    print(f"✅ Video downloaded in {step_end_time - step_start_time:.2f}s: {downloaded_file}")
    
    return downloaded_file, sanitized_title

# --- Single-speaker fast path ---------------------------------------------
# A clip that is one speaker who barely moves would have the tracking cameraman
# hold essentially the same crop for every frame. Detecting that up front lets
# us skip the per-frame Python decode/crop/re-encode loop and hand FFmpeg a
# single crop+scale pass instead — visually the same clip, a fraction of the
# work. Toggle off with OPENSHORTS_STATIC_FASTPATH=0.
STATIC_FASTPATH = os.environ.get("OPENSHORTS_STATIC_FASTPATH", "1") != "0"


def _track_id(candidates, rec_ids, box):
    """The recorder track of the detection that has this box."""
    return next(rid for cand, rid in zip(candidates, rec_ids) if cand['box'] == box)


def _normalized_crop(crop_box, width, height):
    """A pixel crop as the fractions framing.json keyframes use."""
    x1, y1, x2, y2 = crop_box
    return {
        'x': round(x1 / width, 4),
        'y': round(y1 / height, 4),
        'w': round((x2 - x1) / width, 4),
        'h': round((y2 - y1) / height, 4),
    }


def plan_static_reframe(input_video, scene_boundaries, scene_strategies,
                        original_width, original_height,
                        output_width, output_height):
    """Decide whether a single-speaker clip can be reframed with one fixed crop.

    Returns (crop_box, face_recorder, segment_votes, segment_keyframes) when the
    speaker stays inside the camera's safe zone for the whole clip, else None.
    crop_box is (x1, y1, x2, y2) in original-frame pixels; the other three are
    the same framing-metadata structures the tracking loop builds, so the web
    editor still gets a valid recipe.

    Only tried when every scene is TRACK (single speaker). GENERAL/SPLIT scenes
    need the full compositor, and hard cuts to different speaker positions are
    not a single static crop."""
    if not STATIC_FASTPATH:
        return None
    if any(s != 'TRACK' for s in scene_strategies):
        print("   ⏭️ Static fast path skipped: mixed scene layouts "
              "(group/split scenes need the per-frame compositor).")
        return None

    # Crop geometry mirrors SmoothedCameraman: full height, width from aspect.
    aspect = output_width / output_height
    crop_height = original_height
    crop_width = int(crop_height * aspect)
    if crop_width > original_width:
        crop_width = original_width
        crop_height = int(crop_width / aspect)
    # Only fire the fast path when the crop keeps full source height. When the
    # output is WIDER than the source, the cameraman pans up and down instead of
    # sideways, and the eligibility check below only tracks X.
    if crop_height < original_height:
        print("   ⏭️ Static fast path skipped: output aspect wider than source "
              "(needs vertical framing the tracking loop handles).")
        return None
    # The real cameraman only pans when the target leaves this band, so if every
    # sampled speaker center stays inside it the fixed crop is identical output.
    safe_zone_radius = crop_width * 0.25

    win_start = scene_boundaries[0][0]
    win_end = scene_boundaries[-1][1]
    span = max(1, win_end - win_start)

    tracker = SpeakerTracker(cooldown_frames=30)
    recorder = FaceTrackRecorder(original_width, original_height)

    # ≥40 samples across the clip catches real movement while costing little
    # (we grab() every frame anyway; only sampled frames pay detection).
    # Cap the stride at 15 frames: the editor's tracksInClip() treats a face
    # track as usable only above 10% coverage (one sample per ~20 frames), so
    # anything sparser makes the tracked-speaker UI (re-track picker,
    # screenshare panel assignment, non-9:16 tracking) silently go blind on
    # long clips. 15 also stays under the recorder's 30-frame matching gap,
    # keeping each face one connected track. Still ~3x fewer detections than
    # the tracking loop's every-5-frames, with zero encode cost.
    step = max(1, min(span // 40, 15))
    sample_frames = range(win_start, win_end, step)
    centers = []
    lowest, highest = float('inf'), float('-inf')
    sampled = 0
    segment_votes = defaultdict(Counter)  # scene index -> {recorder_track_id: votes}

    cap = cv2.VideoCapture(input_video)
    try:
        # Sequential grab() to each sample instead of CAP_PROP_POS_FRAMES
        # seeks — property seeking is not frame-accurate (see the bake loop's
        # skip note) and re-decodes from the nearest keyframe on every seek.
        # grab() decodes but skips read()'s retrieve/convert cost for the
        # frames we don't sample.
        current_f = 0
        for f in sample_frames:
            while current_f < f:
                if not cap.grab():
                    break
                current_f += 1
            if current_f != f:
                break  # ran out of frames while skipping
            ret, frame = cap.read()
            if not ret:
                break
            current_f += 1
            sampled += 1
            candidates = detect_face_candidates(frame)
            rec_ids = recorder.add(f, candidates)
            scene_idx = 0
            for i, (s, e) in enumerate(scene_boundaries):
                if s <= f < e:
                    scene_idx = i
                    break
            target_box = tracker.get_target(candidates, f, original_width)
            if target_box:
                center = target_box[0] + target_box[2] / 2.0
                centers.append(center)
                lowest, highest = min(lowest, center), max(highest, center)
                segment_votes[scene_idx][_track_id(candidates, rec_ids, target_box)] += 1
            # Stop reading once the checks below can only say no: the spread
            # never shrinks, and with over a third of all planned samples
            # missed, faces can't reach two thirds even if the rest all hit.
            if (highest - lowest > safe_zone_radius
                    or (sampled - len(centers)) * 3 > len(sample_frames)):
                break
    finally:
        cap.release()

    # Need faces on most samples to trust the "speaker never moved" verdict.
    # A few scattered detections could all look static while the speaker moved
    # with their face turned away — the tracking loop covers that with a YOLO
    # person fallback the pre-pass doesn't have, so bail to it instead.
    if sampled == 0 or len(centers) < sampled * 2 / 3:
        print(f"   ⏭️ Static fast path skipped: speaker's face not consistently "
              f"detected ({len(centers)}/{sampled} samples) — tracking loop's "
              "body fallback handles this.")
        return None
    if (max(centers) - min(centers)) > safe_zone_radius:
        print(f"   ⏭️ Static fast path skipped: speaker moves across the frame "
              f"(spread {int(max(centers) - min(centers))}px > "
              f"{int(safe_zone_radius)}px safe zone) → per-frame tracking.")
        return None

    # The editor hides a face track (re-track picker, panel assignment,
    # non-9:16 tracking) when it covers 10% or less of a clip, and every scene
    # becomes its own clip there (tracksInClip in useEditorState.js,
    # framingToClips in edl.ts). So check each scene's winning track.
    for i, (s_f, e_f) in enumerate(scene_boundaries):
        votes = segment_votes.get(i, {})
        winning_id = max(votes, key=votes.get) if votes else None
        seg_len = e_f - s_f
        # to_face_tracks() drops any track (globally, not per-scene) with
        # fewer than 2 total samples as noise. A winning id that would get
        # pruned there leaves this scene's trackedFaceIds pointing at an id
        # absent from faceTracks entirely — reject before checking coverage,
        # since a per-scene sample count can't rescue an id that won't even
        # be serialized.
        if winning_id is not None and len(recorder.tracks[winning_id]['samples']) < 2:
            winning_id = None
        if winning_id is None:
            seg_samples = 0
        else:
            seg_samples = sum(
                1 for smp in recorder.tracks[winning_id]['samples']
                if s_f <= smp['frame'] < e_f
            )
        coverage = seg_samples / (seg_len / 2) if seg_len else 0
        if winning_id is None or coverage <= 0.1:
            print(f"   ⏭️ Static fast path skipped: scene {i}'s tracked speaker "
                  f"editor coverage too low ({coverage:.3f} ≤ 0.1 cutoff) — "
                  "per-frame tracking samples densely enough to stay visible "
                  "to the editor.")
            return None

    centers.sort()
    center_x = centers[len(centers) // 2]  # median
    half = crop_width / 2.0
    center_x = min(max(center_x, half), original_width - half)
    x1 = max(0, int(center_x - half))
    x2 = min(original_width, int(center_x + half))

    # The guard above guarantees crop_height == original_height.
    y1, y2 = 0, original_height

    # One static keyframe per scene (normalized), matching the tracking loop's
    # 'fill' segment schema so the editor can re-frame non-destructively.
    norm_kf = _normalized_crop((x1, y1, x2, y2), original_width, original_height)
    segment_keyframes = {i: [{'frame': s, **norm_kf}]
                         for i, (s, e) in enumerate(scene_boundaries)}

    return (x1, y1, x2, y2), recorder, segment_votes, segment_keyframes


def render_static_crop(input_video, temp_video_output, crop_box, fps,
                       output_width, output_height,
                       bake_in_frame, bake_end_frame, window_active):
    """One-pass FFmpeg reframe for a stable single-speaker clip: crop the fixed
    window, scale to output, apply the same finishing filters as the frame loop.
    No audio here — the shared Step 5/6 muxes it, exactly like the tracking path."""
    x1, y1, x2, y2 = crop_box
    cw, ch = x2 - x1, y2 - y1
    # setsar=1: anamorphic sources carry a non-square sample aspect that scale
    # would propagate to the output tag; the rawvideo path always emitted
    # square pixels, so force the same here or the clip displays stretched.
    vf = (f"crop={cw}:{ch}:{x1}:{y1},scale={output_width}:{output_height},setsar=1,"
          "unsharp=5:5:1.5,eq=brightness=0.06:contrast=1.1:saturation=1.15")
    cmd = ['ffmpeg', '-y']
    if window_active:
        # Bake only the clip's window; -ss/-to re-encode is sample-accurate.
        cmd += ['-ss', str(bake_in_frame / float(fps)),
                '-to', str(bake_end_frame / float(fps))]
    cmd += ['-i', input_video, '-vf', vf, '-r', str(fps),
            *video_codec_args('final'), '-an', temp_video_output]
    run_logged_command(
        cmd,
        "Static single-speaker reframe",
        temp_video_output,
        check=True,
        failure_stage='reframe',
        failure_code='ffmpeg_reframe_error',
    )


def open_frame_encoder(output_width, output_height, fps, temp_video_output):
    """Start the ffmpeg that turns raw frames written to its stdin into the silent
    finished video. Returns (process, stderr file) for close_frame_encoder."""
    command = [
        'ffmpeg', '-y', '-f', 'rawvideo', '-vcodec', 'rawvideo',
        '-s', f'{output_width}x{output_height}', '-pix_fmt', 'bgr24',
        '-r', str(fps), '-i', '-',
        '-vf', 'unsharp=5:5:1.5,eq=brightness=0.06:contrast=1.1:saturation=1.15',
        *video_codec_args('final'), '-an', temp_video_output
    ]
    # stderr goes to a file: nobody reads it until the last frame is written,
    # and on a long clip FFmpeg's progress lines would fill a pipe and hang.
    stderr_file = tempfile.TemporaryFile()
    return subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=stderr_file), stderr_file


def close_frame_encoder(process, stderr_file, pipe_broke):
    """Wait for the encoder and raise with FFmpeg's own error if it failed."""
    try:
        process.stdin.close()
    except BrokenPipeError:
        pass
    process.wait()
    stderr_file.seek(0)
    stderr_output = stderr_file.read().decode(errors="replace")
    stderr_file.close()
    if pipe_broke or process.returncode != 0:
        print(f"\n   ❌ FFmpeg frame processing failed (exit code {process.returncode}).")
        print("   FFmpeg stderr:\n" + (stderr_output.strip() or "(empty)"))
        _check_ffmpeg_space(stderr_output, 'reframe')
        # Raise with the real cause so it lands in the job log, instead of a bare
        # BrokenPipeError that hides why FFmpeg exited.
        raise PipelineFailure(
            'reframe',
            'ffmpeg_reframe_error',
            "FFmpeg encoder exited early during frame processing. "
            "Cause (FFmpeg stderr):\n" + (stderr_output.strip()[-2000:] or "(no stderr captured)"),
            provider='ffmpeg',
            model='ffmpeg',
        )


def compose_frame(frame, crops, output_width, output_height):
    """One finished frame. crops as in a finish plan: None = the whole picture over
    a blurred backdrop, one box = fill, two boxes = split."""
    if crops is None:
        return create_general_frame(frame, output_width, output_height)
    if len(crops) > 1:
        return compose_split_frame(frame, crops, output_width, output_height)
    x1, y1, x2, y2 = crops[0]
    return cv2.resize(frame[y1:y2, x1:x2], (output_width, output_height), interpolation=cv2.INTER_LINEAR)


def finish_plan_frames(source, plan):
    """The finished frames of a clip, in order."""
    width, height = plan['size']
    cap = cv2.VideoCapture(source)
    try:
        # Frame by frame: CAP_PROP_POS_FRAMES seeking is not frame-accurate.
        for _ in range(plan['start']):
            if not cap.grab():
                return
        for crops in plan['frames'] or itertools.repeat([plan['static']], plan['end'] - plan['start']):
            ret, frame = cap.read()
            if not ret:
                return
            yield compose_frame(frame, crops, width, height)
    finally:
        cap.release()


def save_cover(source, plan, out_path):
    """A small picture of the clip's first frame, shown on its card."""
    frame = next(finish_plan_frames(source, plan), None)
    if frame is not None:
        height, width = frame.shape[:2]
        ok, jpg = cv2.imencode('.jpg', cv2.resize(frame, (540, round(540 * height / width)), interpolation=cv2.INTER_AREA))
        if ok:
            with open(out_path, 'wb') as f:
                f.write(jpg.tobytes())


def finish_clip(source, plan_path, final_output_video):
    """Make the finished video of a clip that so far only has its framing. The
    result is what process_video_to_vertical would have made straight away."""
    with open(plan_path) as f:
        plan = json.load(f)
    width, height = plan['size']
    fps = Fraction(plan['fps']) if '/' in plan['fps'] else float(plan['fps'])
    start, end = plan['start'], plan['end']
    # Names of this run's own: one that outlived a crashed server may still be writing.
    base = f"{os.path.splitext(final_output_video)[0]}_temp_{os.getpid()}"
    whole = f"{base}.mp4"
    temp_video, temp_audio = f"{base}_temp_video.mp4", f"{base}_temp_audio.aac"
    try:
        if plan['static']:
            render_static_crop(source, temp_video, plan['static'], fps, width, height, start, end, True)
        else:
            process, stderr_file = open_frame_encoder(width, height, fps, temp_video)
            broke = False
            for frame in finish_plan_frames(source, plan):
                try:
                    process.stdin.write(np.ascontiguousarray(frame).tobytes())
                except BrokenPipeError:
                    broke = True
                    break
            close_frame_encoder(process, stderr_file, broke)
        add_audio_and_save(source, temp_video, temp_audio, whole, fps, True, start, end)
        flush_to_disk(whole)
        os.replace(whole, final_output_video)
    finally:
        for path in (temp_video, temp_audio, f"{base}_temp_merged.mp4", whole):
            if os.path.exists(path):
                os.remove(path)


def add_audio_and_save(input_video, temp_video_output, temp_audio_output, final_output_video,
                       fps, window_active, bake_in_frame, bake_end_frame):
    """Steps 5-6 of the reframe: cut the clip's audio and join it to the silent video."""
    print("\n   🔊 Step 5: Extracting audio...")
    if window_active:
        # Only the baked window's audio; re-encode so the cut is sample-accurate
        # (stream copy can only cut on packet boundaries).
        # float(): fps can be a Fraction (NTSC 30000/1001); str() on a Fraction
        # yields "3003/1000", which ffmpeg -ss/-to reject -> silent clip.
        in_seconds = bake_in_frame / float(fps)
        out_seconds = bake_end_frame / float(fps)
        audio_extract_command = [
            'ffmpeg', '-y', '-ss', str(in_seconds), '-to', str(out_seconds),
            '-i', input_video, '-vn', '-c:a', 'aac', temp_audio_output
        ]
    else:
        audio_extract_command = [
            'ffmpeg', '-y', '-i', input_video, '-vn', '-acodec', 'copy', temp_audio_output
        ]
    try:
        run_logged_command(audio_extract_command, "Extracting audio", temp_audio_output, check=True)
    except subprocess.CalledProcessError:
        print("\n   ❌ Audio extraction failed (maybe no audio?). Proceeding without audio.")

    print("\n   ✨ Step 6: Merging...")
    # Joined under another name first: a clip file that is there is complete.
    merged = f"{os.path.splitext(final_output_video)[0]}_temp_merged.mp4"
    if os.path.exists(merged): os.remove(merged)
    if os.path.exists(temp_audio_output):
        merge_command = [
            'ffmpeg', '-y', '-i', temp_video_output, '-i', temp_audio_output,
            '-c:v', 'copy', '-c:a', 'copy', merged
        ]
    else:
         merge_command = [
            'ffmpeg', '-y', '-i', temp_video_output,
            '-c:v', 'copy', merged
        ]
        
    try:
        run_logged_command(
            merge_command,
            "Merging audio/video",
            merged,
            check=True,
            failure_stage='finalize',
            failure_code='ffmpeg_merge_error',
        )
        os.replace(merged, final_output_video)
        print(f"   ✅ Clip saved to {final_output_video}")
    except PipelineFailure:
        print("\n   ❌ Final merge failed.")
        raise

def process_video_to_vertical(input_video, final_output_video, framing_output_path,
                              aspect_ratio="9:16",
                              bake_in_frame=0, bake_out_frame=None, analysis_only=False,
                              finish_plan_path=None):
    """
    Core logic to convert horizontal video to vertical using scene detection and Active Speaker Tracking (MediaPipe).

    Also writes framing_output_path, a framing.json describing every framing
    decision (face tracks, per-segment layout, crop keyframes) in normalized
    coordinates, so the web editor can re-frame non-destructively.

    bake_in_frame / bake_out_frame (optional) restrict the bake to a frame
    window of the input file (None = whole file). This lets the clip pipeline
    feed the PADDED editor source directly and bake only the clip's window —
    no second re-encoded cut needed. Scene detection, frame numbering and all
    recorded framing coordinates stay in ABSOLUTE input-file frames, so when
    the input is the padded source they are already padded-source coordinates.

    analysis_only makes the same framing decisions and writes the same
    framing.json, but builds no output video. With finish_plan_path it writes
    down there how to build it later, see finish_clip.
    """
    # Define temporary file paths based on the output name
    base_name = os.path.splitext(final_output_video)[0]
    temp_video_output = f"{base_name}_temp_video.mp4"
    temp_audio_output = f"{base_name}_temp_audio.aac"
    
    # Clean up previous temp files if they exist
    if os.path.exists(temp_video_output): os.remove(temp_video_output)
    if os.path.exists(temp_audio_output): os.remove(temp_audio_output)
    if os.path.exists(final_output_video): os.remove(final_output_video)

    window_active = bool(bake_in_frame) or bake_out_frame is not None
    report_stage("reframe", "start")

    print(f"🎬 Processing clip: {input_video}")
    print("   Step 1: Detecting scenes...")
    scenes, fps = detect_scenes(input_video, start_frame=bake_in_frame, end_frame=bake_out_frame)

    if not scenes:
        # PySceneDetect returns nothing for a video without a cut.
        print("   No cuts found, treating the clip as one scene.")
        cap = cv2.VideoCapture(input_video)
        file_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        cap.release()
        fallback_end = bake_out_frame if bake_out_frame is not None else file_frames
        from scenedetect import FrameTimecode
        scenes = [(FrameTimecode(int(bake_in_frame), fps), FrameTimecode(int(fallback_end), fps))]

    print(f"   ✅ Found {len(scenes)} scenes.")

    print("\n   🧠 Step 2: Preparing Active Tracking...")
    original_width, original_height = get_video_resolution(input_video)
    
    # Output dimensions from the requested aspect ratio (default vertical 9:16).
    OUTPUT_WIDTH, OUTPUT_HEIGHT = ASPECT_PRESETS.get(aspect_ratio, ASPECT_PRESETS["9:16"])

    # Initialize Cameraman
    cameraman = SmoothedCameraman(OUTPUT_WIDTH, OUTPUT_HEIGHT, original_width, original_height)
    
    # --- New Strategy: Per-Scene Analysis ---
    print("\n   🤖 Step 3: Analyzing Scenes for Strategy (Single vs Group)...")
    if aspect_ratio != "9:16":
        # GENERAL/SPLIT layouts exist to fit a wide scene into a tall 9:16 frame.
        # Other ratios don't need them: a single tracked fill keeps the speaker
        # framed, and for 16:9 the crop fills the width so it's the full frame.
        print(f"      Aspect {aspect_ratio} ≠ 9:16 → single fill for all scenes (no GENERAL/SPLIT).")
        scene_strategies = ['TRACK'] * len(scenes)
    else:
        scene_strategies = analyze_scenes_strategy(input_video, scenes)
    # scene_strategies is a list of 'TRACK' / 'GENERAL' / 'SPLIT' per scene
    
    print("\n   ✂️ Step 4: Processing video frames...")

    cap = cv2.VideoCapture(input_video)
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))

    # Bake window in absolute input-file frames (defaults to the whole file).
    bake_end_frame = bake_out_frame if bake_out_frame is not None else total_frames
    window_frames = max(0, bake_end_frame - bake_in_frame)

    frame_number = bake_in_frame
    current_scene_index = 0
    pipe_broke = False  # set if FFmpeg dies mid-stream (write hits a closed pipe)

    # Pre-calculate scene boundaries (absolute frames; clamp to the window so
    # framing coordinates never spill past the baked range)
    scene_boundaries = []
    for s_start, s_end in scenes:
        scene_boundaries.append((s_start.get_frames(), s_end.get_frames()))
    if window_active:
        # Drop scenes that don't overlap the window and clamp the survivors.
        # Filter scene_strategies in tandem so the two stay index-aligned
        # (the bake loop and the framing writer both index them together).
        kept_boundaries, kept_strategies = [], []
        for (s, e), strategy in zip(scene_boundaries, scene_strategies):
            cs, ce = max(bake_in_frame, s), min(bake_end_frame, e)
            if ce <= cs:
                continue  # scene lies entirely outside the bake window
            kept_boundaries.append((cs, ce))
            kept_strategies.append(strategy)
        scene_boundaries = kept_boundaries
        scene_strategies = kept_strategies
        if not scene_boundaries:
            # Degenerate: nothing overlapped (shouldn't happen with windowed
            # detection) — fall back to the whole window as one tracked scene.
            scene_boundaries = [(bake_in_frame, bake_end_frame)]
            scene_strategies = ['TRACK']

    # Global tracker for single-person shots
    speaker_tracker = SpeakerTracker(cooldown_frames=30)

    # Framing recording (editor metadata) — observational only
    face_recorder = FaceTrackRecorder(original_width, original_height)
    segment_votes = defaultdict(Counter)  # scene_index -> {recorder_track_id: vote_count}
    segment_keyframes = {}  # scene_index -> [normalized crop keyframes]
    split_votes = defaultdict(Counter)    # scene_index -> {(panel_idx, recorder_track_id): vote_count}

    # Cameraman for stacked two-person SPLIT scenes (panels are W x H/2)
    split_cameraman = SplitCameraman(original_width, original_height, OUTPUT_WIDTH / (OUTPUT_HEIGHT / 2))

    frame_crops = []  # one entry per frame, see compose_frame

    static_plan = plan_static_reframe(
        input_video, scene_boundaries, scene_strategies,
        original_width, original_height, OUTPUT_WIDTH, OUTPUT_HEIGHT)
    if static_plan is not None:
        # Single speaker, stable framing: one FFmpeg crop+scale pass instead of
        # the frame-by-frame tracking loop. Reuse the pre-pass's framing metadata.
        crop_box, face_recorder, segment_votes, segment_keyframes = static_plan
        cap.release()
        print("   ⚡ Single speaker with stable framing → one-pass static crop "
              "(skipping per-frame tracking).")
        if not analysis_only:
            render_static_crop(
                input_video, temp_video_output, crop_box, fps,
                OUTPUT_WIDTH, OUTPUT_HEIGHT, bake_in_frame, bake_end_frame, window_active)
    else:
        ffmpeg_process = None
        if not analysis_only:
            ffmpeg_process, stderr_file = open_frame_encoder(OUTPUT_WIDTH, OUTPUT_HEIGHT, fps, temp_video_output)
        scene_starts = {s for s, _ in scene_boundaries}

        # Skip decode up to the window start. cap.grab() frame-by-frame is the
        # reliable way — CAP_PROP_POS_FRAMES seeking is not frame-accurate.
        # Only the tracking loop needs this; the static fast path never reads
        # from this capture, so skipping here would be wasted decode.
        for _ in range(bake_in_frame):
            if not cap.grab():
                break

        # Bar off outside the main thread (see analyze_scenes_strategy note).
        with tqdm(total=window_frames, desc="   Processing", file=sys.stdout,
                  disable=threading.current_thread() is not threading.main_thread()) as pbar:
            while cap.isOpened():
                if bake_out_frame is not None and frame_number >= bake_out_frame:
                    break
                if analysis_only and frame_number % DETECT_EVERY and frame_number not in scene_starts:
                    ret, frame = cap.grab(), None  # no face detection on this frame: pixels unused
                else:
                    ret, frame = cap.read()
                if not ret:
                    break

                # Update Scene Index
                if (frame_number >= scene_boundaries[current_scene_index][1]
                        and current_scene_index < len(scene_boundaries) - 1):
                    current_scene_index += 1
                current_strategy = scene_strategies[current_scene_index]

                # Snap cameras on scene change to avoid panning from previous scene position
                is_scene_start = (frame_number == scene_boundaries[current_scene_index][0])

                # Apply Strategy
                if current_strategy == 'GENERAL':
                    # "Plano General" -> Blur Background + Fit Width
                    crops = None

                    # Reset cameraman/tracker so they don't drift while inactive
                    cameraman.recenter()

                    # Record face tracks even in GENERAL scenes (multi-person scenes
                    # land here — the editor needs these tracks to offer split/three/four).
                    # Recorder only; never feeds speaker_tracker, so baked output is untouched.
                    if frame_number % DETECT_EVERY == 0 or is_scene_start:
                        face_recorder.add(frame_number, detect_face_candidates(frame))

                elif current_strategy == 'SPLIT':
                    # Stable two-person scene -> stacked panels, one per face.
                    # Always detect on scene-start so force_snap targets the new
                    # scene's faces, not stale positions from the previous scene.
                    if frame_number % DETECT_EVERY == 0 or is_scene_start:
                        candidates = detect_face_candidates(frame)
                        rec_ids = face_recorder.add(frame_number, candidates)
                        # Two most prominent faces, ordered left -> right
                        top2 = sorted(candidates, key=lambda c: -c['score'])[:2]
                        ordered = sorted(top2, key=lambda c: c['box'][0])
                        split_cameraman.update(ordered, force_snap=is_scene_start)
                        # Record which recorder track each panel follows
                        for panel_idx, face in enumerate(ordered):
                            track = _track_id(candidates, rec_ids, face['box'])
                            split_votes[current_scene_index][(panel_idx, track)] += 1

                    crops = split_cameraman.get_crops()

                else:
                    # "Single Speaker" -> Track & Crop

                    # Detect every DETECT_EVERY frames for performance (env-tunable),
                    # plus on scene-start so the snap lands on the new speaker.
                    if frame_number % DETECT_EVERY == 0 or is_scene_start:
                        candidates = detect_face_candidates(frame)
                        rec_ids = face_recorder.add(frame_number, candidates)
                        target_box = speaker_tracker.get_target(candidates, frame_number, original_width)
                        if target_box:
                            cameraman.update_target(target_box)
                            # Vote: which recorder track is the active speaker in this scene?
                            track = _track_id(candidates, rec_ids, target_box)
                            segment_votes[current_scene_index][track] += 1
                        else:
                            person_box = detect_person_yolo(frame)
                            if person_box:
                                cameraman.update_target(person_box)

                    x1, y1, x2, y2 = cameraman.get_crop_box(force_snap=is_scene_start)

                    # Record the smoothed crop window as a keyframe (every 3rd frame)
                    if frame_number % 3 == 0 or is_scene_start:
                        segment_keyframes.setdefault(current_scene_index, []).append({
                            'frame': frame_number,
                            **_normalized_crop((x1, y1, x2, y2), original_width, original_height),
                        })

                    crops = [(x1, y1, x2, y2)]

                if analysis_only:
                    frame_crops.append(crops)
                    frame_number += 1
                    pbar.update(1)
                    continue

                # If FFmpeg already died, stop and surface ITS error below instead of
                # letting an opaque BrokenPipeError bubble up with no context.
                output_frame = compose_frame(frame, crops, OUTPUT_WIDTH, OUTPUT_HEIGHT)
                try:
                    ffmpeg_process.stdin.write(np.ascontiguousarray(output_frame).tobytes())
                except BrokenPipeError:
                    pipe_broke = True
                    break

                frame_number += 1
                pbar.update(1)

        cap.release()
        if ffmpeg_process is not None:
            close_frame_encoder(ffmpeg_process, stderr_file, pipe_broke)

    if not analysis_only:
        add_audio_and_save(input_video, temp_video_output, temp_audio_output, final_output_video,
                           fps, window_active, bake_in_frame, bake_end_frame)
    elif finish_plan_path:
        static = [int(v) for v in static_plan[0]] if static_plan is not None else None
        plan = {'size': [OUTPUT_WIDTH, OUTPUT_HEIGHT], 'fps': str(fps), 'start': int(bake_in_frame),
                'end': int(bake_end_frame), 'static': static, 'frames': frame_crops}
        with open(finish_plan_path, 'w') as f:
            json.dump(plan, f, separators=(',', ':'), default=int)

    # Clean up temp files
    if os.path.exists(temp_video_output): os.remove(temp_video_output)
    if os.path.exists(temp_audio_output): os.remove(temp_audio_output)

    # Write framing metadata for the web editor (schema:
    # remotion/src/lib/types.ts).
    # frame_number ran in absolute input-file frames, so every recorded
    # coordinate is already in input-file frames.
    segments_out = []
    for i, (s_f, e_f) in enumerate(scene_boundaries):
        strategy = scene_strategies[i]
        if strategy == 'SPLIT':
            layout = 'split'
            # Per panel: the recorder track it followed most often
            votes = split_votes.get(i, {})
            tracked = []
            for panel_idx in range(2):
                panel_votes = {tid: n for (p, tid), n in votes.items() if p == panel_idx}
                if panel_votes:
                    tracked.append(max(panel_votes, key=panel_votes.get))
        elif strategy == 'GENERAL':
            layout = 'fit'
            tracked = []
        else:
            layout = 'fill'
            votes = segment_votes.get(i, {})
            tracked = [max(votes, key=votes.get)] if votes else []
        segments_out.append({
            'id': f'seg-{i}',
            'startFrame': s_f,
            'endFrame': e_f,
            'layout': layout,
            'trackedFaceIds': tracked,
            'cameraKeyframes': segment_keyframes.get(i, []),
            'manualCrop': None,
        })
    if window_active:
        segments_out[-1]['endFrame'] = bake_end_frame
    framing_data = {
        'version': 2,
        'source': {
            'file': os.path.basename(input_video),
            'fps': float(fps),
            'width': original_width,
            'height': original_height,
            'durationFrames': total_frames,
        },
        'outputWidth': OUTPUT_WIDTH,
        'outputHeight': OUTPUT_HEIGHT,
        'clipInFrame': bake_in_frame,
        'clipOutFrame': bake_end_frame,
        # Immutable caption origin: word ms are relative to the original clip
        # start (== this initial clipInFrame). Recorded separately so trimming
        # the head later doesn't shift the subtitles.
        'captionsOriginFrame': bake_in_frame,
        'cuts': [],
        'segments': segments_out,
        'faceTracks': face_recorder.to_face_tracks(),
    }
    with open(framing_output_path, 'w') as f:
        json.dump(framing_data, f)
    print(f"   🎯 Framing metadata saved to {framing_output_path}")

    report_stage("reframe", "done")

def analyze_framing_range(input_video, start_frame, end_frame, aspect_ratio, out_path):
    """Framing analysis for one frame window of `input_video`: run the normal
    reframe without building any video. Writes {"segments": [...], "faceTracks": [...]} to
    out_path (frame numbers absolute in the input file). Used by the editor's
    "Extend a clip" so an appended section is reframed exactly like the
    original pipeline framed the clip."""
    tmp_dir = tempfile.mkdtemp(prefix="openshorts_analyze_")
    try:
        tmp_video = os.path.join(tmp_dir, "bake.mp4")  # never written
        tmp_framing = os.path.join(tmp_dir, "framing.json")
        process_video_to_vertical(
            input_video, tmp_video,
            framing_output_path=tmp_framing,
            aspect_ratio=aspect_ratio,
            bake_in_frame=int(start_frame), bake_out_frame=int(end_frame),
            analysis_only=True,
        )
        with open(tmp_framing) as f:
            data = json.load(f)
        with open(out_path, "w") as f:
            json.dump({
                "segments": data.get("segments", []),
                "faceTracks": data.get("faceTracks", []),
            }, f)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

def transcribe_video(video_path, whisper_model="base", exact_times=True):
    try:
        return transcribe(video_path, whisper_model, exact_times=exact_times)
    finally:
        # The rest of the job is video work: don't hold 1-4 GB of speech
        # models in memory while clips are being tracked and encoded.
        release_models()


def trim_range(args, duration):
    """The [start, end) seconds "Don't clip" mode turns into its one clip."""
    start = max(0.0, float(args.trim_start)) if args.trim_start is not None else 0.0
    end = min(duration, float(args.trim_end)) if args.trim_end is not None else duration
    return (start, end) if end > start else (0.0, duration)


# Speech written down on each side of a trimmed part: a run-up gives the speech
# model its context, and the editor's Extend can offer the nearby sentences.
TRIM_SPEECH_PAD = 60.0


def partial_speech_range(args, duration):
    """Seconds (start, end) to transcribe when only a short trimmed part of a
    long video is wanted, else None (transcribe everything, as always)."""
    if not args.skip_analysis or args.mode != 'normal' or duration <= 0:
        return None
    if resolve_backend() == 'soniox':
        return None  # finishing the transcript later would need the user's key
    start, end = trim_range(args, duration)
    start, end = max(0.0, start - TRIM_SPEECH_PAD), min(duration, end + TRIM_SPEECH_PAD)
    return (start, end) if end - start <= duration / 2 else None


def _has_times(word):
    return word.get('start') is not None and word.get('end') is not None


def _keep_words(segments, keep):
    """The segments with only the words `keep` accepts, without the ones left empty."""
    kept_segments = []
    for segment in segments:
        words = segment.get('words') or []
        if not words and not keep(segment):
            continue  # text without word times: placed by its own start and end
        kept = [w for w in words if keep(w)]
        if len(kept) < len(words):
            timed = [w for w in kept if _has_times(w)]
            if not timed:
                continue
            segment = {**segment, 'words': kept, 'start': timed[0]['start'], 'end': timed[-1]['end'],
                       'text': ' '.join(w['word'].strip() for w in kept)}
        kept_segments.append(segment)
    return kept_segments


def transcribe_part(video_path, whisper_model, start, end, duration):
    """Transcribe only [start, end) of the video, with times on the whole
    video's clock. result["partial"] says what was covered and how, so app.py
    can write down the rest when the user asks for it."""
    with tempfile.TemporaryDirectory(prefix="openshorts_speech_") as tmp:
        audio = os.path.join(tmp, "speech.wav")
        # aresample: silence instead of a shift where the sound starts late.
        subprocess.run([
            'ffmpeg', '-v', 'error', '-y', '-ss', str(start), '-t', str(end - start),
            '-i', video_path, '-vn', '-ac', '1', '-ar', '16000',
            '-af', 'aresample=async=1:first_pts=0', audio,
        ], check=True)
        result = transcribe_video(audio, whisper_model)
    # The cuts can fall inside a word, so the last second at each cut is dropped.
    covered_start = start + 1 if start > 0 else 0.0
    covered_end = end - 1 if end < duration else end
    for segment in result.get('segments', []):
        for item in (segment, *segment.get('words', [])):
            for key in ('start', 'end'):
                if item.get(key) is not None:
                    item[key] += start
    result['segments'] = _keep_words(result.get('segments', []), lambda w: not _has_times(w)
                                     or (w['start'] >= covered_start and w['end'] <= covered_end))
    result['partial'] = {
        'start': covered_start, 'end': covered_end,
        'whisper_model': whisper_model, 'backend': os.getenv('WHISPER_BACKEND'),
    }
    return result


def complete_transcript(video_path, transcript):
    """The whole video's transcript, given one from transcribe_part. The part
    already written down keeps its exact words: finished clips show them as
    captions, and those must not change when the rest is added."""
    partial = transcript['partial']
    full = transcribe_video(video_path, partial['whisper_model'])
    known = _timed_words(transcript)
    if not known:
        return full
    # The 0.2 s and the middle of each word keep a word at the seam from being
    # lost or doubled when the two runs time it slightly differently.
    first, last = known[0]['start'], known[-1]['end']
    before = _keep_words(full['segments'], lambda w: _has_times(w)
                         and w['start'] < partial['start'] + 0.2 and (w['start'] + w['end']) / 2 < first)
    after = _keep_words(full['segments'], lambda w: _has_times(w)
                        and w['end'] > partial['end'] - 0.2 and (w['start'] + w['end']) / 2 > last)
    full['segments'] = before + transcript['segments'] + after
    full['text'] = ' '.join(s['text'].strip() for s in full['segments'])
    return full


def refine_chosen_clips(video_path, transcript, clips):
    """Line up the words of the chosen clips with the audio, and move each
    clip's start and end along."""
    timed = []
    for clip in clips:
        try:
            timed.append((clip, (float(clip['start']), float(clip['end']))))
        except (KeyError, TypeError, ValueError):
            pass
    if transcript.get('rough_times'):
        moved = refine_ranges(video_path, transcript, [r for _, r in timed])
        for (clip, _), (start, end) in zip(timed, moved):
            clip['start'], clip['end'] = start, end
        release_models()


def transcription_diagnostic_context(whisper_model):
    """Return the selected speech provider and model without loading the model."""
    try:
        provider = resolve_backend()
    except Exception:
        provider = 'transcription'
    if provider == 'soniox':
        model = SONIOX_MODEL
    elif provider in COHERE_MODELS:
        model = COHERE_MODELS[provider].split('/')[-1]
    else:
        model = whisper_model
    return provider, model

def _transcription_failure_code(error):
    if isinstance(error, OSError) and error.errno == errno.ENOSPC:
        return 'disk_full'
    if isinstance(error, httpx.TransportError):  # only Soniox works over the internet
        return 'transcription_offline'
    if isinstance(error, httpx.HTTPStatusError):
        return {401: 'soniox_bad_key', 403: 'soniox_bad_key',
                402: 'soniox_no_credits'}.get(error.response.status_code, 'transcription_error')
    return getattr(error, 'failure_code', 'transcription_error')


class ClipAnalysisError(Exception):
    """Raised when a model provider cannot produce usable clip selections."""

    def __init__(self, message, code='provider_invalid_response', provider=None, model=None):
        self.code = code if code in PIPELINE_FAILURE_CODES else 'unknown'
        self.failure_code = self.code  # for classify_provider_error
        self.provider = _safe_diagnostic_value(provider)
        self.model = _safe_diagnostic_value(model)
        super().__init__(message)

def build_more_clips_prompt(exclude_ranges):
    """Compose the moment_prompt for 'generate more clips'.

    Lists the already-used [start, end] ranges (mm:ss for readability + raw
    seconds) and demands NEW, NON-OVERLAPPING moments. The model decides how
    many strong moments remain — same quality bar as a first pass, no padding.
    """
    def _fmt(t):
        t = max(0, int(round(t)))
        return f"{t // 60}:{t % 60:02d}"

    ranges_block = "\n".join(
        f"  - {_fmt(s)}–{_fmt(e)} (seconds {s:.2f}–{e:.2f})" for s, e in exclude_ranges)

    return (
        "GENERATE MORE CLIPS — the time ranges below were ALREADY turned into "
        "clips and MUST NOT be reused. Choose only NEW moments that do NOT "
        "overlap any of them:\n"
        f"{ranges_block}\n"
        "Find ALL remaining genuinely viral moments OUTSIDE those ranges. "
        "Apply the same quality bar as a first pass — if only a few strong "
        "moments remain, return fewer; do NOT pad with weak picks."
    )


def filter_excluded_overlaps(shorts, exclude_ranges, overlap_threshold=0.2):
    """Drop shorts overlapping any excluded [start, end] range by more than
    overlap_threshold (fraction of the SHORT's own duration).

    Prompt-level exclusion isn't reliable, so this is the hard guarantee.
    Returns (kept_shorts, dropped_count).
    """
    kept, dropped = [], 0
    for s in shorts:
        s_start, s_end = s['start'], s['end']
        worst = max((min(s_end, r_end) - max(s_start, r_start)) / (s_end - s_start)
                    for r_start, r_end in exclude_ranges)
        if worst > overlap_threshold:
            dropped += 1
        else:
            kept.append(s)
    return kept, dropped


class ReplyShapeError(ValueError):
    """The model answered with JSON, but not JSON that holds usable moments."""


_CLIP_LIST_KEYS = ("shorts", "clips", "moments", "viral_moments", "viral_clips", "results", "items", "data")


def _looks_like_clip(item):
    return isinstance(item, dict) and "start" in item and "end" in item


def _find_clip_list(value, depth=0):
    """Return the first list of clip-shaped dicts found in value, or None.

    Models sometimes rename the top-level key ("clips", "moments"), wrap the
    object one level deeper ({"result": {"shorts": [...]}}), or return the
    bare list. All of those carry the same information, so accept them.
    """
    if depth > 3:
        return None
    if isinstance(value, list):
        # Any clip-shaped entry makes this the clip list; parse_clip_response
        # then drops the entries that lack a usable start/end.
        if any(_looks_like_clip(v) for v in value):
            return [v for v in value if isinstance(v, dict)]
        # A one-element list wrapping the real object: [{"shorts": [...]}]
        if len(value) == 1 and isinstance(value[0], (dict, list)):
            return _find_clip_list(value[0], depth + 1)
        return None
    if isinstance(value, dict):
        if _looks_like_clip(value):
            return [value]
        for key in _CLIP_LIST_KEYS:
            if key in value:
                found = _find_clip_list(value[key], depth + 1)
                if found is not None:
                    return found
        for v in value.values():
            if isinstance(v, (dict, list)):
                found = _find_clip_list(v, depth + 1)
                if found is not None:
                    return found
    return None


def _decode_first_json(text):
    """Parse the JSON in a model reply, tolerating code fences, <think> blocks
    and prose before/after it. Raises json.JSONDecodeError if none parses."""
    text = re.sub(r"<think>.*?</think>", "", text or "", flags=re.DOTALL).strip()
    fence = re.search(r"```(?:json|JSON)?\s*(.*?)```", text, flags=re.DOTALL)
    if fence:
        text = fence.group(1).strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError as first_error:
        decoder = json.JSONDecoder()
        for i, ch in enumerate(text):
            if ch in "{[":
                try:
                    value, _ = decoder.raw_decode(text, i)
                    return value
                except json.JSONDecodeError:
                    continue
        raise first_error


def parse_clip_response(text):
    """Turn a model reply into {"shorts": [...]} or raise.

    Raises json.JSONDecodeError when there is no JSON at all, and ValueError
    when the JSON holds no usable clips (ReplyShapeError). Clips missing a numeric start/end
    are dropped rather than failing the whole run.
    """
    value = _decode_first_json(text)
    clips = _find_clip_list(value)
    if clips is None:
        shape = type(value).__name__
        if isinstance(value, dict):
            shape += " with keys " + ", ".join(sorted(map(str, value.keys()))[:8])
        raise ReplyShapeError(f"no clip list found in the reply (got {shape})")
    usable = []
    for clip in clips:
        try:
            start, end = float(clip["start"]), float(clip["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if not (math.isfinite(start) and math.isfinite(end)) or end <= start:
            continue
        usable.append({**clip, "start": start, "end": end})
    if not usable:
        raise ReplyShapeError(f"the reply listed {len(clips)} clip(s) but none had a valid start/end")
    result = dict(value) if isinstance(value, dict) else {}
    result["shorts"] = usable
    return result


def _save_raw_reply(debug_dir, attempt, text):
    """Keep a failed model reply on disk and show its start in the log."""
    preview = (text or "").strip().replace("\n", " ")
    print(f"   Raw reply (first 400 chars): {preview[:400]}")
    if not debug_dir:
        return
    try:
        path = os.path.join(debug_dir, f"ai_reply_attempt_{attempt}.txt")
        with open(path, "w") as f:
            f.write(text or "")
        print(f"   Full raw reply saved to {path}")
    except OSError as e:
        print(f"   (Could not save the raw reply: {e})")


# Sentence-ending marks across scripts: Latin, CJK/fullwidth, Arabic, Urdu, Hindi.
CLIP_LINE_END = ('.', '?', '!', '…', '。', '？', '！', '؟', '۔', '।')
CLIP_LINE_CLOSERS = '"\'”’»)]」』）'
CLIP_LINE_MAX_WORDS = 12
CLIP_LINE_PAUSE = 0.6
# Chinese/Japanese characters and their punctuation are written without spaces.
_NO_SPACE_SCRIPT = re.compile(r'[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]')


def _join_words(tokens):
    text = ''
    for tok in tokens:
        if text and not (_NO_SPACE_SCRIPT.match(text[-1]) and _NO_SPACE_SCRIPT.match(tok[0])):
            text += ' '
        text += tok
    return text


def _build_clip_lines(transcript_result):
    """The transcript as `[start-end] text` lines for the clip prompt.

    A line ends at sentence punctuation, before a pause over 0.6 s or a speaker
    change, or after 12 words. Speaker labels are added when known. Words that
    lack timings stay in the text of the line around them. Returns '' when no
    word has timings. (The trailer has its own _build_sentence_transcript.)
    """
    segments = transcript_result.get('segments') or []
    if not any(_has_times(w) for seg in segments for w in seg.get('words') or []):
        return ''
    lines, cur = [], []

    def flush():
        timed = [w for w in cur if _has_times(w)]
        if not timed:
            return  # untimed words wait for the next line
        speaker = next((w['speaker'] for w in timed if w.get('speaker') is not None), None)
        label = f"S{speaker}: " if speaker is not None else ''
        text = _join_words([w['word'] for w in cur])
        lines.append(f"[{float(timed[0]['start']):.2f}-{float(timed[-1]['end']):.2f}] {label}{text}")
        cur.clear()

    for seg in segments:
        # A segment without words is kept whole, as if it were one long word.
        for w in seg.get('words') or [{**seg, 'word': seg.get('text')}]:
            token = ' '.join(str(w.get('word') or '').split())
            if not token:
                continue
            last = next((p for p in reversed(cur) if _has_times(p)), None)
            if last and _has_times(w):
                speakers = (last.get('speaker'), w.get('speaker'))
                if (float(w['start']) - float(last['end']) > CLIP_LINE_PAUSE
                        or (None not in speakers and speakers[0] != speakers[1])):
                    flush()
            cur.append({**w, 'word': token})
            if token.rstrip(CLIP_LINE_CLOSERS).endswith(CLIP_LINE_END) or len(cur) >= CLIP_LINE_MAX_WORDS:
                flush()
    flush()
    if cur and lines:  # untimed words at the very end
        lines[-1] += ' ' + _join_words([w['word'] for w in cur])
    return '\n'.join(lines)


def build_viral_prompt(transcript_result, video_duration, min_clip_length=15,
                       max_clip_length=60, moment_prompt="", clip_goal="the 3–15 MOST VIRAL moments"):
    """The full clip-picking prompt.

    The transcript goes in as short timed lines. OPENSHORTS_WORD_PROMPT=1, or a
    transcript without word timings, uses the older form: the raw text plus a
    [word, start, end] list (about four times as many tokens).
    """
    user_focus = ""
    if moment_prompt and moment_prompt.strip():
        user_focus = (
            "\n🎯 USER FOCUS — PRIORITISE moments that match this request "
            "(they must still be genuinely engaging/clippable):\n"
            f"\"{moment_prompt.strip()}\"\n"
        )

    lines = '' if os.environ.get('OPENSHORTS_WORD_PROMPT') == '1' else _build_clip_lines(transcript_result)
    if lines:
        timestamps = "line timestamps"
        # snap_clips_to_words adds the margin, and only where there is silence.
        margin_rule = ("Start exactly on the first word of the hook and end exactly on the last "
                       "word of the payoff. A short margin is added for you.")
        transcript_block = (
            "TRANSCRIPT (one line per phrase: [start-end] text, where start/end are "
            "seconds; a label like \"S1:\" names the speaker when known):\n" + lines)
    else:
        timestamps = "word-level timestamps"
        margin_rule = "Prefer starting 0.2–0.4 s BEFORE the hook and ending 0.2–0.4 s AFTER the payoff."
        words = [[w.get('word', ''), round(w['start'], 2), round(w['end'], 2)]
                 for seg in transcript_result['segments']
                 for w in seg.get('words', []) if _has_times(w)]
        transcript_block = (
            "TRANSCRIPT_TEXT (raw):\n"
            + json.dumps(transcript_result['text'], ensure_ascii=False)
            + "\n\nWORDS_JSON (array of [word, start, end] where start/end are seconds):\n"
            + json.dumps(words, separators=(',', ':'), ensure_ascii=False))

    return GEMINI_PROMPT_TEMPLATE.format(
        clip_goal=clip_goal,
        video_duration=video_duration,
        timestamps=timestamps,
        margin_rule=margin_rule,
        transcript_block=transcript_block,
        min_len=min_clip_length,
        max_len=max_clip_length,
        user_focus=user_focus,
    )


SNAP_PAD = 0.3    # silence kept before the first and after the last word
SNAP_TOL = 0.02   # a time this close to a word's edge counts as on the edge


def _snap_range(start, end, words, duration, max_len):
    """Move one [start, end] off the middle of words. `words` is a list of
    (start, end) sorted by start. The result never exceeds max_len, or the
    clip's own length if the model already went over."""
    limit = max(max_len, end - start)

    # Each option is (edge, edge with padding); the first is the outward snap,
    # the second gives up the half-covered word and is only for clips at the limit.
    def start_option(i):
        word_start = words[i][0]
        before = max((w[1] for w in words[:i]), default=0.0)
        return word_start, min(word_start, max(before, word_start - SNAP_PAD, 0.0))

    def end_option(i):
        word_end = min(words[i][1], duration)
        after = words[i + 1][0] if i + 1 < len(words) else duration
        return word_end, max(word_end, min(after, word_end + SNAP_PAD, duration))

    starts, ends = [(start, start)], [(end, end)]
    i = next((i for i, w in enumerate(words) if w[1] > start + SNAP_TOL), None)
    if i is not None:
        if words[i][0] <= start:
            starts = [start_option(k) for k in (i, i + 1) if k < len(words)]
        else:  # already in silence
            before = max((w[1] for w in words[:i]), default=0.0)
            edge = min(max(start, before), words[i][0])
            starts = [(edge, min(edge, start_option(i)[1]))]
    j = next((j for j in range(len(words) - 1, -1, -1) if words[j][0] < end - SNAP_TOL), None)
    if j is not None:
        if words[j][1] >= end:
            ends = [end_option(k) for k in (j, j - 1) if k >= 0]
        else:
            after = words[j + 1][0] if j + 1 < len(words) else duration
            edge = max(min(end, after), words[j][1])
            ends = [(edge, max(edge, end_option(j)[1]))]

    fits = [(s, e) for s in starts for e in ends if 0 < e[0] - s[0] <= limit + 1e-6]
    if not fits:
        return start, end
    s, e = max(fits, key=lambda pair: pair[1][0] - pair[0][0])
    spare = max(0.0, limit - (e[0] - s[0]))
    lead = min(s[0] - s[1], spare)
    tail = min(e[1] - e[0], spare - lead)
    return s[0] - lead, e[0] + tail


def snap_clips_to_words(clips, transcript_result, video_duration, max_clip_length):
    """Adjust the model's clip times in place so no clip starts or ends inside
    a word. Never removes a clip; entries without usable times are untouched."""
    words = sorted(
        (round(float(w['start']), 3), round(float(w['end']), 3))
        for seg in transcript_result.get('segments') or []
        for w in seg.get('words') or [] if _has_times(w))
    duration = float(video_duration or 0) or float('inf')
    for clip in clips or []:
        try:
            start = min(max(float(clip['start']), 0.0), duration)
            end = min(max(float(clip['end']), 0.0), duration)
        except (KeyError, TypeError, ValueError):
            continue
        if not start < end:
            continue
        if words:
            start, end = _snap_range(start, end, words, duration, float(max_clip_length))
        clip['start'], clip['end'] = round(start, 3), round(end, 3)


def _open_ai():
    """The chosen AI provider's settings and client, or ClipAnalysisError."""
    # The request boundary validates the setting; this keeps direct CLI runs
    # safe too and lets diagnostics identify the actual model used.
    try:
        ai = llm.settings_from_env()
    except ValueError as e:
        raise ClipAnalysisError(
            str(e), provider=VIRAL_ANALYSIS_PROVIDER, model=VIRAL_ANALYSIS_MODEL)
    if not llm.has_credentials(ai):
        print(f"❌ Error: no API key for {ai.label}.")
        raise ClipAnalysisError(
            f"API key for {ai.label} is missing.",
            'provider_missing_credentials',
            provider=ai.provider,
            model=ai.model,
        )
    client = llm.make_client(ai)
    print(f"🤖  Initializing {ai.label} with model: {ai.model}")
    return ai, client


def _call_cost(response, model_name):
    """Token usage and cost of one model response, or None when the provider
    reports no usage. total_cost is None when it publishes no price."""
    try:
        usage = response.usage_metadata
        if not usage:
            return None
        input_tokens = usage.prompt_token_count
        output_tokens = llm.output_tokens(usage)
        input_cost, output_cost, total_cost, basis = llm.estimate_cost(model_name, usage)
        cost_note = f" (${total_cost:.6f} estimated)" if total_cost is not None else ""
        print(f"💰 {model_name}: {input_tokens} tokens in, {output_tokens} out{cost_note}")
        return {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "input_cost": input_cost,
            "output_cost": output_cost,
            "total_cost": total_cost,
            "model": model_name,
            "estimate_basis": basis,
        }
    except Exception as e:
        print(f"⚠️ Could not calculate cost: {e}")
        return None


# How long an AI call waits for the internet to come back, or for a model that is
# too busy. The transcript behind it can be an hour of work, Wi-Fi needs a moment
# after a laptop wakes up, and a busy spell often passes within minutes.
OFFLINE_PATIENCE = 300


def _generate(ai, client, prompt):
    """One AI call. After a lost connection or a "too busy" answer it is tried
    again until OFFLINE_PATIENCE is over."""
    from google.genai import types  # slow to load, see llm._gemini_client
    lost_at, wait = None, 5
    while True:
        try:
            return client.models.generate_content(
                model=ai.model,
                contents=prompt,
                config=types.GenerateContentConfig(response_mime_type="application/json"),
            )
        except Exception as e:
            problem = classify_provider_error(e)
            if problem not in ('provider_offline', 'provider_busy'):
                raise  # the caller decides
            lost_at = lost_at or time.monotonic()
            if time.monotonic() - lost_at + wait > OFFLINE_PATIENCE:
                raise
            what = f"⏳ {ai.label} is too busy" if problem == 'provider_busy' else f"📡 Lost the connection to {ai.label}"
            print(f"{what} ({e}). Trying again in {wait}s...", flush=True)
            time.sleep(wait)
            wait = min(60, wait * 2)


def check_ai_first(stage):
    """Ask the AI one tiny question before the long transcription, so a wrong key,
    a missing model or used-up credits stop the job now and not an hour later.
    Exits the job only for errors that waiting cannot fix."""
    problem = []

    def ask():
        try:
            ai = llm.settings_from_env()
            if not llm.has_credentials(ai):
                raise RuntimeError(f"401 No API key for {ai.label}. Add it in Settings.")
            if llm.is_local(ai):
                # Only see if it runs: loading the model now would fill the memory.
                try:
                    httpx.get(ai.base_url, timeout=5)
                except httpx.ConnectError:
                    raise RuntimeError(f"404 {ai.label} is not running at {ai.base_url}. Start it first.")
            else:
                llm.make_client(ai).models.generate_content(
                    model=ai.model, contents='Reply with this JSON: {"ok": true}',
                    config={"response_mime_type": "application/json"})
        except Exception as e:
            problem.append(e)

    # A slow answer is no reason to wait: the real call comes later anyway.
    thread = threading.Thread(target=ask, daemon=True)
    thread.start()
    thread.join(timeout=20)
    if not problem:
        return
    error, (provider, model) = problem[0], _active_ai()
    if llm.is_permanent_error(error):
        report_failure(stage, classify_provider_error(error), provider, model)
        print(f"❌ The AI model does not work, so nothing was transcribed yet: {error}")
        print("👉 Fix it in Settings > AI Model, then press Retry.")
        sys.exit(2)
    print(f"⚠️ The AI model did not answer a test question ({error}). Going on, it is needed only later.")


def _ask_ai_json(ai, client, prompt, parse, goal, max_retries=3, debug_dir=None):
    """Send prompt to the model and return parse(reply text), a dict, with the
    call's cost added as 'cost_analysis'.

    parse raises json.JSONDecodeError or ReplyShapeError for an unusable reply.
    Such a reply is asked for again (it is usually a one-off) and saved to
    debug_dir so the cause can be checked later. Raises ClipAnalysisError when
    no attempt worked; goal completes its "could not ..." message.
    """
    last_error = None
    last_failure_code = 'provider_request_error'
    for attempt in range(1, max_retries + 1):
        try:
            call_started = time.perf_counter()
            response = _generate(ai, client, prompt)
            latency_ms = int(round((time.perf_counter() - call_started) * 1000))
            cost_analysis = _call_cost(response, ai.model)

            text = response.text or ""
            try:
                result = parse(text)
            except (json.JSONDecodeError, ReplyShapeError):
                _save_raw_reply(debug_dir, attempt, text)
                raise
            if cost_analysis:
                result['cost_analysis'] = {
                    **cost_analysis,
                    "latency_ms": latency_ms,
                    "attempts_used": attempt,
                    "max_retries": max_retries,
                }
            return result
        except json.JSONDecodeError as e:
            last_error = e
            last_failure_code = 'provider_invalid_json'
            print(f"❌ AI attempt {attempt}/{max_retries} returned invalid JSON: {e}")
        except ReplyShapeError as e:
            last_error = f"Model returned JSON in an unexpected shape: {e}"
            last_failure_code = 'provider_invalid_response'
            print(f"❌ AI attempt {attempt}/{max_retries} returned JSON in an unexpected shape: {e}")
        except Exception as e:
            last_error = e
            last_failure_code = classify_provider_error(e)
            print(f"❌ AI attempt {attempt}/{max_retries} failed: {e}")
            waited_already = last_failure_code in ('provider_offline', 'provider_busy')  # in _generate
            if waited_already or not is_temporary_error(e):
                break
            if attempt < max_retries:
                fallback_wait = min(60, 5 * (2 ** (attempt - 1)))
                wait_seconds = get_gemini_retry_delay(e, fallback_wait)
                print(f"⏳ AI retry {attempt + 1}/{max_retries}. Trying again in {wait_seconds}s...")
                time.sleep(wait_seconds)
            continue
        # A malformed reply: ask again right away (same prompt, new sample).
        if attempt < max_retries:
            print(f"🔁 Asking the model again ({attempt + 1}/{max_retries})...")

    raise ClipAnalysisError(
        f"The AI model could not {goal} after retrying. Last error: {last_error}",
        last_failure_code,
        provider=ai.provider,
        model=ai.model,
    )


def _clips_inside_video(clips_data, duration, first=0.0):
    """Cut clips off at the end of the video and drop those that start there, or
    before `first` seconds: one that cannot be cut would fail the whole job.
    Changes clips_data in place."""
    inside = []
    for clip in clips_data['shorts']:
        start, end = max(0.0, clip['start']), min(clip['end'], duration)
        if start >= first and end - start >= min(1.0, clip['end'] - clip['start']):
            inside.append({**clip, 'start': start, 'end': end})
        else:
            print(f"⚠️ Dropped a clip outside the video ({clip['start']}s - {clip['end']}s).")
    if not inside:
        raise ReplyShapeError(f"every clip is outside {first:.1f}s - {duration:.1f}s")
    clips_data['shorts'] = inside
    return clips_data


# Asked for the best clips of a whole long video, a model names about as many as
# for a short one (8 for 94 minutes). So a long video is searched in parts.
SEARCH_PART_SECONDS = 20 * 60
SEARCH_WORKERS = 3
# One answer about a whole video: more clips than this may not fit in the reply.
MAX_CLIPS_PER_REPLY = 25


def _clip_target(seconds, min_len, max_len):
    """How many clips to ask for: one per 2 minutes, fewer when clips are long."""
    return max(3, round(seconds / max(120, min_len + max_len)))


def _search_parts(words, duration):
    """[start, end] of the equal parts a video is searched in, without silent ones."""
    count = max(1, math.ceil(duration / SEARCH_PART_SECONDS))
    size = duration / count
    parts = [(i * size, (i + 1) * size) for i in range(count)]
    return [(a, b) for a, b in parts if any(a <= w['start'] < b for w in words)]


def _parse_part(text, first, last):
    """parse_clip_response for one part, where "nothing good here" is an answer."""
    value = _decode_first_json(text)
    if value == [] or isinstance(value, dict) and any(value.get(k) == [] for k in _CLIP_LIST_KEYS):
        return {'shorts': []}
    return _clips_inside_video(parse_clip_response(text), last, first)


def _clip_score(clip):
    try:
        score = float(clip.get('virality_score'))
    except (TypeError, ValueError):
        return 0.0
    return score if math.isfinite(score) else 0.0


def _best_first(shorts):
    """Clips by score, without those that mostly repeat a better one."""
    kept = []
    for clip in sorted(shorts, key=_clip_score, reverse=True):
        if not kept or filter_excluded_overlaps([clip], [(k['start'], k['end']) for k in kept])[0]:
            kept.append(clip)
    return kept


def _add_costs(costs):
    """One cost_analysis for several AI calls. An unknown price stays unknown."""
    costs = [c for c in costs if c]
    if not costs:
        return None
    total = dict(costs[0])
    for key in ("input_tokens", "output_tokens", "input_cost", "output_cost", "total_cost"):
        values = [c[key] for c in costs]
        total[key] = None if None in values else sum(values)
    for key in ("latency_ms", "attempts_used"):
        total[key] = max(c[key] for c in costs)
    return total


def get_viral_clips(transcript_result, video_duration, max_retries=3,
                    min_clip_length=15, max_clip_length=60, moment_prompt="",
                    debug_dir=None, exclude_ranges=(), user_request=""):
    """Ask the selected AI model to identify timestamped viral moments.

    A video over SEARCH_PART_SECONDS is searched part by part, so every part of it
    gets clips. A user_request ("only the part about X", "give me 3 clips") is
    about the whole video, so then the model sees all of it at once.
    exclude_ranges are the [start, end] of clips that exist already.
    """
    ai, client = _open_ai()

    user_request = (user_request or "").strip()
    parts = _search_parts(_timed_words(transcript_result), video_duration)

    def ask(client, goal, transcript, parse, ranges):
        focus = [user_request] if user_request else []
        if ranges:
            focus.append(build_more_clips_prompt(ranges))
        if moment_prompt and moment_prompt.strip():
            focus.append(moment_prompt.strip())
        prompt = build_viral_prompt(transcript, video_duration, min_clip_length, max_clip_length,
                                    "\n\n".join(focus), goal)
        return _ask_ai_json(ai, client, prompt, parse, "identify clips", max_retries, debug_dir)

    if user_request or len(parts) < 2:
        most = min(MAX_CLIPS_PER_REPLY, max(15, _clip_target(video_duration, min_clip_length, max_clip_length)))
        return ask(client, f"the 3–{most} MOST VIRAL moments", transcript_result,
                   lambda text: _clips_inside_video(parse_clip_response(text), video_duration),
                   exclude_ranges)

    print(f"🔎 Searching the video in {len(parts)} parts...")

    def search(part):
        start, end = part
        # A moment may run on into the next part.
        last = min(video_duration, end + max_clip_length)
        spoken = _keep_words(transcript_result['segments'], lambda w: not _has_times(w)
                             or (w['end'] > start and w['start'] < last))
        spoken = {'segments': spoken, 'text': ' '.join(
            str(w['word']).strip() for s in spoken for w in s.get('words') or [])}
        ranges = [r for r in exclude_ranges if r[1] > start and r[0] < last]
        made = sum(1 for r in ranges if start <= r[0] < end)
        target = max(3, _clip_target(end - start, min_clip_length, max_clip_length) - made)
        goal = (
            f"about {target} of the best moments. The transcript is ONE PART of a longer video, from "
            f"{start:.0f} s to {last:.0f} s. Look for them from its start to its end: a strong statement, "
            "a story, a lesson, a surprising fact or a full answer to a question each make a clip when a "
            "viewer who has not seen the rest can follow it. Do not repeat a point. If fewer moments are "
            "good enough, return fewer, or an empty list. Clips of other parts are ranked together with "
            "these, so score strictly: 80 or more only for the rare moment that could stand out in the "
            "whole video. Pick them"
        )
        result = ask(llm.make_client(ai), goal, spoken,
                     lambda text: _parse_part(text, max(0.0, start - 5), last), ranges)
        print(f"   {start / 60:.0f}-{end / 60:.0f} min: {len(result['shorts'])} clip(s)")
        return result

    found, errors, missed = [], [], []
    # A model on this computer answers one question at a time.
    with ThreadPoolExecutor(max_workers=1 if llm.is_local(ai) else SEARCH_WORKERS) as pool:
        futures = [pool.submit(search, part) for part in parts]
    for (start, end), future in zip(parts, futures):
        if future.exception():
            errors.append(future.exception())
            missed.append(f"{start / 60:.0f}-{end / 60:.0f}")
            print(f"⚠️ {start / 60:.0f}-{end / 60:.0f} min could not be searched: {errors[-1]}")
        else:
            found.append(future.result())
    shorts = [clip for result in found for clip in result['shorts']]
    if exclude_ranges:
        # First, or a repeat of an existing clip could push out a new one near it.
        shorts, _ = filter_excluded_overlaps(shorts, exclude_ranges)
    shorts = _best_first(shorts)
    if not shorts:
        if errors:
            raise errors[0]
        raise ClipAnalysisError("The AI model found no clips in this video.", 'provider_invalid_response',
                                provider=ai.provider, model=ai.model)
    if missed:
        # The app shows this line above the clips (projectHistory.js clipsNotice).
        cause = failures.reason(classify_provider_error(errors[0]), ai.provider)
        print(f"📦 Minutes {', '.join(missed)} could not be searched for clips"
              f"{f' ({cause})' if cause else ''}. Click Generate more clips to search them again.")
    result = {'shorts': shorts}
    cost = _add_costs([r.get('cost_analysis') for r in found])
    if cost:
        result['cost_analysis'] = cost
    return result


# Disk space a clip may take: the editor's source (8 Mbit/s, 6 s longer) and the
# finished clip (12 Mbit/s), see video_codec_args.
CLIP_BYTES_PER_SECOND = 2_500_000
DISK_RESERVE_BYTES = 2 * 1024 ** 3
ALWAYS_TRY_CLIPS = 8


def clips_that_fit(shorts, free_bytes):
    """The first clips (the best ones) that fit on the disk. A full disk fails
    the whole job, and a long video can ask for gigabytes."""
    room = free_bytes - DISK_RESERVE_BYTES
    for i, clip in enumerate(shorts):
        room -= (clip['end'] - clip['start'] + 6) * CLIP_BYTES_PER_SECOND
        if room < 0 and i >= ALWAYS_TRY_CLIPS:
            return shorts[:i]
    return shorts


def _timed_words(transcript_result):
    """Every transcript word that has timestamps (bad ASR output can lack them)."""
    return [w for segment in transcript_result['segments'] for w in segment.get('words', [])
            if w.get('start') is not None and w.get('end') is not None]


# Arabic marks come with Soniox's list; the last three are Chinese/Japanese.
SENTENCE_END = tuple(SONIOX_SENTENCE_END) + ('。', '？', '！')


def _build_sentence_transcript(transcript_result):
    """Group transcript words into sentences for script-first trailer selection.

    Returns a list of {i, s, e, text}: sentence index, start sec, end sec, and
    the verbatim joined text. A sentence ends on a word carrying terminal
    punctuation (SENTENCE_END), after a >1.2s pause, after ~22 words (so a rambling
    unpunctuated ASR stream still splits), or on a speaker change. When the
    transcript carries diarization labels (Soniox), each sentence also gets
    'sp' — its speaker id — so the trailer model knows who said what; a
    sentence never spans two voices. Feeding sentences instead of raw word
    timings nudges the model to pick coherent, boundary-aligned spans and cuts
    prompt tokens ~10x.
    """
    sentences = []
    cur = []

    def flush():
        if not cur:
            return
        text = ' '.join(w['word'].strip() for w in cur).strip()
        if text:
            sentence = {
                'i': len(sentences),
                's': round(float(cur[0]['start']), 2),
                'e': round(float(cur[-1]['end']), 2),
                'text': text,
            }
            if cur[0].get('speaker') is not None:
                sentence['sp'] = cur[0]['speaker']  # single-voice by construction
            sentences.append(sentence)
        cur.clear()

    prev_end = None
    for w in _timed_words(transcript_result):
        if cur and prev_end is not None and float(w['start']) - prev_end > 1.2:
            flush()
        if cur and w.get('speaker') is not None and cur[-1].get('speaker') is not None \
                and w['speaker'] != cur[-1]['speaker']:
            flush()
        cur.append(w)
        prev_end = float(w['end'])
        if w['word'].strip().endswith(SENTENCE_END) or len(cur) >= 22:
            flush()
    flush()
    return sentences


# Question punctuation across the languages we transcribe: ASCII '?', Arabic
# '؟' (U+061F), fullwidth '？' (U+FF1F, CJK). Each must also be in SENTENCE_END, or sentences are not
# split at it — the host of an interview is
# identified by question COUNT, so a missing mark would report 0 questions for
# every speaker and silently kill host detection in that language.
# ponytail: no Greek ';' (U+037E) — it NFC-normalizes to ASCII ';' (U+003B), so
# matching it would count every English semicolon as a question. Add it only if
# Greek transcripts show up, and gate it on the detected language.
QUESTION_MARKS = ('?', '؟', '？')


def _trailer_speaker_context(sentences):
    """Build the SPEAKERS block for the trailer prompt, or '' when the
    transcript carries no diarization labels (local Whisper is speaker-blind,
    so the prompt then reads exactly as before — graceful degradation).

    Gives the model ground truth it previously had to guess from text alone:
    how many voices there are, each voice's talk share and question count
    (the host is reliably the low-talk-share, high-question voice), plus
    conversation-shape rules keyed to the speaker count. The 1- and 2-speaker
    rules are grounded in real DOAC intro analysis
    (docs/decisions.md); the 3+ panel rule is our own
    extrapolation — no published breakdown of panel cold-opens exists.
    """
    talk = {}
    questions = {}
    for s in sentences:
        sp = s.get('sp')
        if sp is None:
            continue
        talk[sp] = talk.get(sp, 0.0) + (s['e'] - s['s'])
        if s['text'].rstrip().endswith(QUESTION_MARKS):
            questions[sp] = questions.get(sp, 0) + 1
    if not talk:
        return ""
    total = sum(talk.values()) or 1.0
    stats = ", ".join(
        f"speaker {sp}: {100 * secs / total:.0f}% of talk time, "
        f"{questions.get(sp, 0)} questions asked"
        for sp, secs in sorted(talk.items(), key=lambda kv: -kv[1]))
    n = len(talk)
    if n == 1:
        shape = (
            "This is a MONOLOGUE — one voice, no interview dynamics. The "
            "QUESTION -> ANSWER rule does not apply (there is no second voice). "
            "Rhetorical questions the speaker poses to themselves are your open "
            "loops: include the question and its striking answer, or — for the "
            "final moment only — the question with the answer withheld. The arc "
            "comes from the speaker's own contrast: confident claim -> "
            "vulnerable admission -> stakes -> withheld payoff.")
    elif n == 2:
        shape = (
            "This is an INTERVIEW. The HOST is the voice with less talk time "
            "and more questions (see the stats above); sanity-check that "
            "against content. The trailer's voice is the GUEST: the hook, the "
            "identity card, every confession and claim, and the cliffhanger all "
            "come from the guest. Host lines are CONNECTIVE TISSUE ONLY — a "
            "short punchy question that sets up the guest line right after it. "
            "Use the sp labels to enforce QUESTION -> ANSWER literally: a "
            "host-question moment must be immediately followed by the guest's "
            "actual reply from the transcript (the sp MUST change between "
            "them). Never include a host monologue, a host opinion, or two "
            "host lines in a row.")
    else:
        shape = (
            f"This is a MULTI-VOICE conversation ({n} speakers). Anchor the "
            "trailer on ONE dominant voice — the guest with the most gripping "
            "material — so a listener who cannot see the room is never lost "
            "about who is talking. Other voices appear only as short "
            "connective questions or ONE sharp interjection; a genuine "
            "disagreement between two guests is trailer gold and makes the "
            "best rollercoaster turn. QUESTION -> ANSWER pairs must be real "
            "cross-speaker pairs per the sp labels — never stitch a question "
            "from one exchange onto an answer from another.")
    return (
        f"\nSPEAKERS: every sentence carries sp — its diarized speaker id. "
        f"{n} distinct voice(s) detected ({stats}).\n{shape}\n")


def _refine_trailer_moments(moments, words, duration):
    """Snap AI moment boundaries to real word edges, pad into silence, and drop
    incoherent picks. Returns a new cleaned list (playback order preserved).

    Guards the failure that made trailers unwatchable — sub-second cuts and words
    sliced mid-utterance:
      - snap start -> nearest word start, end -> nearest word end
      - enforce >= MIN_DUR (2.0s); a too-short non-final moment is extended to the
        first sentence end that makes it long enough, else dropped. The FINAL moment (the open-loop
        cliffhanger) may stay short, down to MIN_FINAL (1.2s).
      - pad start/end outward ONLY into real silence (never into an adjacent word,
        which would clip it), clamped to [0, duration]
      - drop a moment whose snapped span duplicates one already kept
    """
    MIN_DUR = 2.0
    MIN_FINAL = 1.2
    MAX_DUR = 15.0  # the longest moment the prompt allows
    PAD = 0.15
    if not words:
        return moments
    ws = sorted(words, key=lambda w: float(w['start']))
    starts = [float(w['start']) for w in ws]
    ends = [float(w['end']) for w in ws]

    def nearest(vals, t):
        best_i, best_d = 0, None
        for i, v in enumerate(vals):
            d = abs(v - t)
            if best_d is None or d < best_d:
                best_i, best_d = i, d
        return best_i

    out = []
    seen = set()
    n = len(moments)
    for idx, m in enumerate(moments):
        is_final = idx == n - 1
        si = nearest(starts, float(m['start']))
        ei = nearest(ends, float(m['end']))
        if ei < si:
            ei = si
        s = starts[si]
        e = ends[ei]

        # Extend a too-short non-final moment to a sentence end, else drop. Speech
        # without punctuation has none, so there any word past the floor will do.
        floor = MIN_FINAL if is_final else MIN_DUR
        if (e - s) < floor and not is_final:
            reach = [j for j in range(ei + 1, len(ws)) if MIN_DUR <= ends[j] - s <= MAX_DUR]
            if reach:
                ei = next((j for j in reach if ws[j]['word'].strip().endswith(SENTENCE_END)), reach[0])
                e = ends[ei]
        if (e - s) < floor:
            print(f"   ⚠️  Trailer moment {idx} too short after refine "
                  f"({e - s:.2f}s); dropping.")
            continue

        # Pad outward into silence only.
        left = s - PAD
        prev_end = ends[si - 1] if si > 0 else 0.0
        s = max(left, prev_end, 0.0)
        right = e + PAD
        next_start = starts[ei + 1] if ei + 1 < len(starts) else duration
        e = min(right, next_start, duration)

        key = (round(s, 2), round(e, 2))
        if key in seen:
            continue
        seen.add(key)

        refined = dict(m)
        refined['start'] = s
        refined['end'] = e
        out.append(refined)
    return out


def _norm_text(s):
    """Lowercase, strip punctuation, collapse whitespace — for fuzzy matching."""
    return re.sub(r'\s+', ' ', re.sub(r'[^\w ]', ' ', str(s).lower())).strip()


def _span_text(words, start, end):
    """Verbatim transcript text for words overlapping [start, end)."""
    return ' '.join(
        w['word'].strip() for w in words
        if float(w['end']) > start and float(w['start']) < end
    ).strip()


def _verbatim_align_moments(moments, sentences, words, match_threshold=0.85):
    """Catch the model paraphrasing (or mistiming) a moment: compare its stated
    `text` to the ACTUAL transcript at its timestamps, and when they diverge,
    snap the moment to the enclosing sentence boundaries so the cut starts/ends
    on a real, coherent edge instead of mid-phrase.

    Root cause this fixes: the script-first prompt sometimes returns a moment
    whose `text` is a coherent line ("We can just double our labour force...")
    but whose start timestamp lands a few words in ("labour force..."), producing
    an awkward joint. Snapping start to the sentence that contains the model's
    text recovers the clean line. The FINAL moment keeps its model `end` (the
    intended mid-sentence cliffhanger). Returns a new list; logs every snap.
    """
    if not moments or not sentences:
        return moments
    import difflib
    out = []
    n = len(moments)
    for idx, m in enumerate(moments):
        model_text = m.get('text', '')
        s = float(m['start'])
        e = float(m['end'])
        if not model_text:
            out.append(m)
            continue
        actual = _span_text(words, s, e)
        ratio = difflib.SequenceMatcher(
            None, _norm_text(actual), _norm_text(model_text)).ratio()
        if ratio >= match_threshold:
            out.append(m)
            continue

        overlap = [snt for snt in sentences if snt['e'] > s and snt['s'] < e]
        if not overlap:
            print(f"   ⚠️  Trailer moment {idx}: text mismatch (ratio {ratio:.2f}), "
                  f"no sentence overlap; keeping model span.")
            out.append(m)
            continue
        new_s = overlap[0]['s']
        # Preserve the final open-loop's mid-sentence cut; snap end for the rest.
        new_e = e if idx == n - 1 else overlap[-1]['e']
        if new_e <= new_s:
            new_e = e
        aligned = dict(m)
        aligned['start'] = new_s
        aligned['end'] = new_e
        print(f"   ⚠️  Trailer moment {idx}: text mismatch (ratio {ratio:.2f}); "
              f"snapped to sentence bounds [{new_s:.2f},{new_e:.2f}].")
        out.append(aligned)
    return out


def _parse_trailer_reply(text, sentences, refine_words, video_duration, lo, hi):
    """Turn a model reply into {moments_ordered, script} with cleaned-up moments,
    or raise json.JSONDecodeError / ReplyShapeError."""
    reply = _decode_first_json(text)
    if not isinstance(reply, dict):
        raise ReplyShapeError("the trailer reply is not a JSON object")
    moments = reply.get('moments_ordered')
    if not isinstance(moments, list):
        raise ReplyShapeError("the trailer reply has no 'moments_ordered' array")
    if not (lo <= len(moments) <= hi):
        raise ReplyShapeError(f"a trailer needs {lo}-{hi} moments, got {len(moments)}")
    for idx, m in enumerate(moments):
        try:
            start, end = float(m['start']), min(float(m['end']), video_duration)
        except (KeyError, TypeError, ValueError):
            raise ReplyShapeError(f"moment {idx} has no valid start/end")
        if not 0 <= start < end:
            raise ReplyShapeError(
                f"moment {idx} is out of range: start={start}, end={m['end']}, duration={video_duration}")
        m['end'] = end

    moments = _verbatim_align_moments(moments, sentences, refine_words)
    moments = _refine_trailer_moments(moments, refine_words, video_duration)
    if len(moments) < lo:
        raise ReplyShapeError(f"only {len(moments)} usable moments survived refine (need >= {lo})")

    script = reply.get('script')
    if not isinstance(script, str) or not script.strip():
        script = ' '.join(str(m.get('text', '')).strip() for m in moments).strip()
    return {'moments_ordered': moments, 'script': script}


def get_trailer_moments(transcript_result, video_duration, pace='standard', max_retries=3):
    """Ask Gemini to SCRIPT+ORDER coherent moments into a DOAC cold-open trailer.

    Script-first: the model drafts a readable trailer from verbatim sentence
    spans, then maps each to timestamps (TRAILER_PROMPT_TEMPLATE). `pace` picks a
    TRAILER_PACE_PRESETS entry (moment count + target seconds). moments_ordered is
    PLAYBACK order (may be non-chronological). Validates bounds, then
    _refine_trailer_moments snaps to word edges / enforces min durations / drops
    incoherent picks. Returns {moments_ordered, script[, cost_analysis]}. Raises
    ClipAnalysisError when no reply was usable (no silent fallback).
    """
    min_moments, max_moments, target_seconds = TRAILER_PACE_PRESETS.get(
        pace, TRAILER_PACE_PRESETS['standard'])
    print(f"🎬  Analyzing trailer moments (pace={pace}, "
          f"~{target_seconds}s, {min_moments}-{max_moments} cuts)...")

    ai, client = _open_ai()

    # Sentence-grouped transcript for the model (script-first selection), plus a
    # flat full-word list kept ONLY for deterministic boundary snapping afterward.
    sentences = _build_sentence_transcript(transcript_result)
    refine_words = _timed_words(transcript_result)
    print(f"   🧩 Grouped transcript into {len(sentences)} sentences "
          f"from {len(refine_words)} words.")

    speaker_context = _trailer_speaker_context(sentences)
    if speaker_context:
        n_speakers = len({s['sp'] for s in sentences if 'sp' in s})
        print(f"   🗣️  Diarization: {n_speakers} speaker(s) detected — "
              f"using speaker-aware trailer rules.")
    else:
        print("   🗣️  No speaker labels in transcript (local Whisper?) — "
              "model will infer host/guest from text alone.")

    prompt = TRAILER_PROMPT_TEMPLATE.format(
        transcript=json.dumps(sentences, separators=(',', ':'), ensure_ascii=False),
        duration=video_duration,
        min_moments=min_moments,
        max_moments=max_moments,
        target_seconds=target_seconds,
        speaker_context=speaker_context,
    )

    # lo/hi guard against DEGENERATE responses, not the exact pace window — the
    # prompt drives the target. A slightly-short response must not fail a job that
    # already paid for download + transcription.
    lo = 3
    hi = max_moments + 12

    trailer = _ask_ai_json(
        ai, client, prompt,
        lambda text: _parse_trailer_reply(text, sentences, refine_words, video_duration, lo, hi),
        "build a trailer", max_retries)

    print("   📜 Trailer script:")
    print("      " + trailer['script'].replace("\n", "\n      "))
    durs = [round(float(m['end']) - float(m['start']), 1) for m in trailer['moments_ordered']]
    print(f"   ⏱️  {len(durs)} moments, ~{round(sum(durs), 1)}s, durations(s)={durs}")
    return trailer

def _accent_normalize(token):
    """Case- and punctuation-insensitive normalization for accent matching."""
    return re.sub(r'[^\w]', '', str(token).lower(), flags=re.UNICODE)

def retime_captions(transcript_result, moments_ordered, offsets_frames, seg_frames, fps):
    """Map original transcript words into trailer (concat-frame) time.

    Pure, import-safe function. For each moment k in PLAYBACK order, collect the
    transcript words that OVERLAP [s_k, e_k) (a word straddling the cut start is
    kept, its timing clamped to the segment). A word overlapping no moment is
    DROPPED. Coordinates are frames first, then ms.

      trailer_start_frame = O_k + round((t_start - s_k) * fps)
      trailer_end_frame   = O_k + round((t_end   - s_k) * fps), clamped <= O_k + F_k
      startMs = trailer_start_frame / fps * 1000
      endMs   = max(trailer_end_frame / fps * 1000, startMs + 60)

    For each moment's accent_word (case+punctuation-insensitive, FIRST occurrence
    within that moment) set accentColor=EMOTION_HEX[emotion], unless the emotion
    is neutral/None or no token matches. All other words get no accentColor.

    Returns a list of CaptionWord dicts {text, startMs, endMs[, accentColor]} in
    trailer time order (monotonic by construction).
    """
    all_words = _timed_words(transcript_result)

    captions = []
    for k, moment in enumerate(moments_ordered):
        s_k = float(moment['start'])
        e_k = float(moment['end'])
        O_k = offsets_frames[k]
        F_k = seg_frames[k]

        emotion = moment.get('emotion')
        accent_color = EMOTION_HEX.get(emotion) if emotion else None
        accent_target = _accent_normalize(moment.get('accent_word', '')) if accent_color else ''
        accent_assigned = False

        for word in all_words:
            t_start = float(word['start'])
            t_end = float(word['end'])
            # Overlap membership: keep any word that OVERLAPS [s_k, e_k) — not only
            # words STARTING inside it — so a word straddling the cut's start isn't
            # dropped (missing first subtitle). Its timing is clamped to the
            # segment bounds, so trailer_start_frame stays >= O_k.
            if not (t_end > s_k and t_start < e_k):
                continue

            trailer_start_frame = O_k + round((max(t_start, s_k) - s_k) * fps)
            trailer_end_frame = O_k + round((min(t_end, e_k) - s_k) * fps)
            # Clamp the tail inside this segment's frames.
            if trailer_end_frame > O_k + F_k:
                trailer_end_frame = O_k + F_k

            start_ms = trailer_start_frame / fps * 1000
            end_ms = max(trailer_end_frame / fps * 1000, start_ms + 60)

            cap = {
                'text': word['word'],
                'startMs': start_ms,
                'endMs': end_ms,
            }

            # First occurrence of the accent word within this moment.
            if (accent_color and not accent_assigned and accent_target
                    and _accent_normalize(word['word']) == accent_target):
                cap['accentColor'] = accent_color
                accent_assigned = True

            captions.append(cap)

    return captions

def compute_smart_placements(framing_data):
    """DOAC 'smart placement': per segment, place captions in the WIDEST
    face-free horizontal band — beside a lone speaker, or in the gap between
    people — so the caption dodges every face. Governing rule: never sit over a
    face. Mutates segments (adds captionPlacement) in place; returns framing_data.

    Works for multi-person shots (panels/interviews): it considers EVERY face in
    the segment, not just one. Portrait output keeps the default bottom (no
    horizontal room). If no gap is wide enough (faces span the frame) the segment
    stays at the bottom. The caption is narrowed (maxWidthPct) to fit its gap.
    """
    MARGIN = 0.04   # breathing room added around each face box
    MIN_GAP = 0.30  # a usable gap must be at least this wide (fraction of width)
    ASYM = 0.12     # widest gap must beat the next by this much (else ~centered → bottom)
    out_w = framing_data.get('outputWidth') or 1080
    out_h = framing_data.get('outputHeight') or 1920
    aspect = out_w / out_h if out_h else 0.5625
    if aspect < 1.0:
        return framing_data  # portrait → bottom everywhere (no side room)

    segments = framing_data.get('segments', [])
    face_tracks = framing_data.get('faceTracks', [])

    for seg in segments:
        sf, ef = seg['startFrame'], seg['endFrame']
        crop = None
        if seg.get('cameraKeyframes'):
            ks = [k for k in seg['cameraKeyframes'] if sf <= k['frame'] < ef] or seg['cameraKeyframes']
            crop = {k: sum(kf[k] for kf in ks) / len(ks) for k in ('x', 'y', 'w', 'h')}

        # Occupied x-intervals from EVERY face present, mapped to output + margin.
        occ = []
        for ft in face_tracks:
            pts = [(s['x'] + s['w'] / 2.0, s['w']) for s in ft.get('samples', [])
                   if sf <= s['frame'] < ef]
            if len(pts) < 2:
                continue
            scx = sum(p[0] for p in pts) / len(pts)
            sw = sum(p[1] for p in pts) / len(pts)
            if crop and crop.get('w'):
                ocx = (scx - crop['x']) / crop['w']
                ohw = (sw / 2.0) / crop['w']
            else:
                ocx, ohw = scx, sw / 2.0
            occ.append((max(0.0, ocx - ohw - MARGIN), min(1.0, ocx + ohw + MARGIN)))
        if not occ:
            continue  # no faces → bottom

        # Merge occupied intervals; the free gaps are their complement in [0,1].
        occ.sort()
        merged = [list(occ[0])]
        for a, b in occ[1:]:
            if a <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], b)
            else:
                merged.append([a, b])
        gaps = []  # (width, start, end)
        cursor = 0.0
        for a, b in merged:
            if a - cursor > 0:
                gaps.append((a - cursor, cursor, a))
            cursor = max(cursor, b)
        if 1.0 - cursor > 0:
            gaps.append((1.0 - cursor, cursor, 1.0))
        if not gaps:
            continue  # faces span the width → bottom

        gaps.sort(reverse=True)  # widest first
        gw, ga, gb = gaps[0]
        second = gaps[1][0] if len(gaps) > 1 else 0.0
        # Side-place only when the widest gap CLEARLY beats the rest — true for an
        # off-center speaker or a real between-people gap. A single CENTERED face
        # splits the frame into two ~equal side gaps; that's not a deliberate open
        # side, so keep the caption at the bottom.
        if gw >= MIN_GAP and (gw - second) >= ASYM:
            seg['captionPlacement'] = {
                'x': round((ga + gb) / 2.0, 3),
                'y': 0.5,
                'maxWidthPct': round(min(0.6, gw * 0.9), 3),
            }
        # else: no clear open side → leave default (bottom)
    return framing_data


def _cut_command(input_video, start, end, out_path, audio_filter=None):
    """ffmpeg command that cuts [start, end] seconds, re-encoded for frame precision."""
    return [
        'ffmpeg', '-y',
        '-ss', str(start),
        '-to', str(end),
        '-i', input_video,
        # Force even width/height — yuv420p (video_codec_args) needs it,
        # and source videos (local uploads, some downloads) can be odd-sized.
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        # Dense keyframes (every 0.5s @30fps) so the web editor's
        # seeks decode fast — long GOPs cause a multi-second black
        # flash on layout switch in the live preview.
        *video_codec_args('intermediate', keyframe_interval=15),
        *(['-af', audio_filter] if audio_filter else []),
        '-c:a', 'aac',
        out_path,
    ]


def assemble_trailer(input_video, output_dir, video_title, transcript, duration, fps, aspect_ratio, pace='standard', smart_placement=False):
    """Build a Diary-of-a-CEO-style cold-open trailer (Option B: concat-then-frame-once).

    File naming uses the existing {video_title}_clip_1 convention so app.py's
    _attach_editor_urls resolves source_url/framing_url/video_url unchanged.
    """
    base = video_title

    # 2. Select + order moments (raises ClipAnalysisError -> caller sys.exit(2))
    report_stage("analyze", "start")
    trailer = get_trailer_moments(transcript, duration, pace=pace)
    moments_ordered = trailer['moments_ordered']
    report_stage("analyze", "done")
    print(f"🎞️  Trailer: {len(moments_ordered)} ordered moments.")

    # 3. Cut each moment (playback order) as a re-encoded segment. The cuts are
    #    independent ffmpeg subprocesses, so run them in parallel (~3-5x on the
    #    cut phase); frame counts are then measured serially in playback order
    #    because the concat offset math depends on that ordering.
    def _cut_segment(k, moment):
        start = float(moment['start'])
        end = float(moment['end'])
        seg_path = os.path.join(output_dir, f"trailer_seg_{k}.mp4")
        # 12ms audio fade in/out on every segment declicks the hard concat joints
        # (exact-timestamp cuts otherwise pop and sound like clipped words). Kept
        # tiny + per-segment so frame counts/durations are unchanged — the concat
        # offset math depends on them. Video stays a hard cut (the DOAC feel).
        seg_dur = max(end - start, 0.05)
        fade_out_st = max(0.0, seg_dur - 0.012)
        afade = f"afade=t=in:st=0:d=0.012,afade=t=out:st={fade_out_st:.3f}:d=0.012"
        run_logged_command(
            _cut_command(input_video, start, end, seg_path, audio_filter=afade),
            f"Cutting trailer segment {k}",
            seg_path,
            check=True,
            failure_stage='extract',
            failure_code='ffmpeg_cut_error',
        )
        return seg_path

    report_stage("extract", "start")
    with ThreadPoolExecutor(max_workers=4) as pool:
        # list() preserves playback order regardless of completion order.
        seg_paths = list(pool.map(lambda km: _cut_segment(*km), enumerate(moments_ordered)))

    seg_frames = []
    for k, (seg_path, moment) in enumerate(zip(seg_paths, moments_ordered)):
        start = float(moment['start'])
        end = float(moment['end'])
        # Record EXACT frame count via cv2 — do NOT compute (end-start)*fps
        # because ffmpeg -ss/-to are not frame-exact. If cv2 can't open the seg
        # (codec/corrupt cut), fall back to the duration*fps estimate so a 0/neg
        # count can't corrupt the offset math; fail loudly if even that is empty.
        seg_cap = cv2.VideoCapture(seg_path)
        f_k = int(seg_cap.get(cv2.CAP_PROP_FRAME_COUNT)) if seg_cap.isOpened() else 0
        seg_cap.release()
        if f_k <= 0:
            f_k = int(round((end - start) * fps))
            print(f"   ⚠️  Segment {k}: cv2 frame count unavailable; estimated {f_k} from duration.")
        if f_k <= 0:
            raise PipelineFailure(
                'extract',
                'ffmpeg_cut_error',
                f"Trailer segment {k} produced no frames ({start:.3f}s-{end:.3f}s).",
                provider='ffmpeg',
                model='ffmpeg',
            )
        print(f"   📐 Segment {k}: {f_k} frames ({start:.3f}s-{end:.3f}s)")
        seg_frames.append(f_k)

    # 4. Concat (lossless stream copy; re-encode fallback). The trailer source
    #    is the editor source AND the bake input — name it with the _clip_1
    #    convention so app.py resolves its URL.
    trailer_source = os.path.join(output_dir, f"{base}_clip_1_source.mp4")
    concat_txt = os.path.join(output_dir, "trailer_concat.txt")
    write_concat_list(concat_txt, seg_paths)
    concat_result = run_logged_command(
        concat_command(concat_txt, trailer_source), "Concatenating trailer segments", trailer_source)
    if (concat_result.returncode != 0 or not os.path.exists(trailer_source)
            or os.path.getsize(trailer_source) == 0):
        print("   ⚠️  Concat -c copy failed; re-encoding with libx264.")
        run_logged_command(
            concat_command(concat_txt, trailer_source, reencode=True),
            "Re-encoding trailer concat",
            trailer_source,
            check=True,
            failure_stage='extract',
            failure_code='ffmpeg_concat_error',
        )
    report_stage("extract", "done")

    # 5. Concat offsets in FRAMES (authoritative coordinate space).
    offsets_frames = [0] * len(seg_frames)
    for k in range(1, len(seg_frames)):
        offsets_frames[k] = offsets_frames[k - 1] + seg_frames[k - 1]
    total_frames = sum(seg_frames)
    total_sec = total_frames / fps if fps > 0 else 0.0
    print(f"   🧮 Offsets(frames)={offsets_frames}, total={total_frames} frames ({total_sec:.2f}s)")

    # 6. Frame the concatenated source ONCE. offset=0 => native concat-frame
    #    coords; source.file=basename(trailer_source); durationFrames=sum(F_k).
    final_output = os.path.join(output_dir, f"{base}_clip_1.mp4")
    framing_path = os.path.join(output_dir, f"{base}_clip_1.framing.json")
    try:
        process_video_to_vertical(
            trailer_source, final_output,
            framing_output_path=framing_path,
            aspect_ratio=aspect_ratio,
        )
    except PipelineFailure:
        raise
    except Exception as e:
        raise PipelineFailure(
            'reframe',
            'reframe_error',
            f"Trailer reframe failed: {e}",
            provider='opencv',
            model='opencv',
        ) from e

    # 7-8. Read back the framing.json process_video_to_vertical wrote, retime
    #    captions using the EXACT source fps it recorded (the value the editor's
    #    remapCaptions uses for ms->frame), then inject the DOAC subtitles. Using
    #    framing.source.fps — not the original-video fps — keeps caption frame
    #    math from drifting if the concat re-encode changed the effective fps.
    with open(framing_path) as f:
        framing_data = json.load(f)
    caption_fps = (framing_data.get('source') or {}).get('fps') or fps
    captions = retime_captions(transcript, moments_ordered, offsets_frames, seg_frames, caption_fps)
    print(f"   📝 Retimed {len(captions)} caption words into trailer time (fps={caption_fps}).")
    framing_data['subtitles'] = {
        'captions': captions,
        'position': 'bottom',
        'style': DOAC_STYLE,
    }
    # Transitions: HARD cuts between montage moments (the rapid DOAC feel; the
    # animated captions mask them), and a single fade-to-black at the very end —
    # the "cut to black" that signals the intro is over (DOAC outro convention).
    # No fade-in: open immediately on the most arresting line.
    framing_data['transitions'] = {
        'fadeIn': False,
        'fadeOut': True,
        'cutCrossfade': False,
    }
    # Smart placement (opt-in): position captions per segment to avoid the
    # speaker's face. No-op on portrait output (speaker is centered → bottom).
    if smart_placement:
        compute_smart_placements(framing_data)
        n_placed = sum(1 for s in framing_data.get('segments', []) if s.get('captionPlacement'))
        print(f"   🧠 Smart placement: positioned captions on {n_placed} segment(s).")
    with open(framing_path, 'w') as f:
        json.dump(framing_data, f)
    print(f"   🎯 Injected DOAC subtitles + transitions into {framing_path}")

    # 9. Write the single-element metadata file. app.py's run_job turns shorts[0]
    #    into result.clips[0] via _attach_editor_urls — no result-assembly change.
    metadata = {
        'shorts': [{
            'start': 0,
            'end': total_sec,
            'video_title_for_youtube_short': video_title,
            'viral_hook_text': '',
            'video_description_for_tiktok': '',
            'video_description_for_instagram': '',
        }],
        'transcript': transcript,
        'cost_analysis': trailer.get('cost_analysis'),
    }
    metadata_file = os.path.join(output_dir, f"{base}_metadata.json")
    with open(metadata_file, 'w') as f:
        json.dump(metadata, f, indent=2)
    print(f"   💾 Saved trailer metadata to {metadata_file}")

    # Cleanup intermediate segments + concat list (source/final/framing remain).
    for seg_path in seg_paths:
        if os.path.exists(seg_path):
            os.remove(seg_path)
    if os.path.exists(concat_txt):
        os.remove(concat_txt)

    print(f"   ✅ Trailer ready: {final_output}")
    return metadata

RESUME_FILE = "resume.json"
RESUME_TRANSCRIPT_FILE = "resume_transcript.json"


def write_resume_checkpoint(output_dir, **fields):
    """Record what a failed job can reuse on Retry (see app.py retry_job).

    resume.json lists the source video already on disk and, once
    transcription finishes, the saved transcript. Best-effort: a checkpoint
    that cannot be written only means Retry starts further back.
    """
    if not output_dir:
        return
    path = os.path.join(output_dir, RESUME_FILE)
    try:
        data = {}
        if os.path.isfile(path):
            with open(path) as f:
                data = json.load(f)
        data.update(fields)
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(data, f)
        os.replace(tmp, path)
    except (OSError, ValueError) as e:
        print(f"⚠️  Could not write resume checkpoint: {e}")


def clear_resume_checkpoint(output_dir):
    """A finished job needs no checkpoint; the transcript lives in metadata."""
    for name in (RESUME_FILE, RESUME_TRANSCRIPT_FILE):
        try:
            os.remove(os.path.join(output_dir, name))
        except OSError:
            pass


# Clips translated at the same time (--translate-clips).
TRANSLATE_WORKERS = 3


def translate_ai_or_exit():
    """The AI settings for translating. Exits the job when they are not usable."""
    try:
        ai = llm.settings_from_env()
    except ValueError as e:
        report_failure('translate', 'provider_invalid_response', VIRAL_ANALYSIS_PROVIDER, VIRAL_ANALYSIS_MODEL)
        print(f"❌ {e}")
        sys.exit(2)
    if not llm.has_credentials(ai):
        report_failure('translate', 'provider_missing_credentials', ai.provider, ai.model)
        print(f"❌ No API key for {ai.label}. Add it in Settings.")
        sys.exit(2)
    return ai


def translate_chosen_clips(clips_data, transcript, args):
    """Translate each chosen clip's speech (--translate-clips) into
    shorts[i]['translation'] = {target_language, cues}. Exits the job on failure."""
    import translate as translate_mod
    report_stage("translate", "start")
    ai = translate_ai_or_exit()
    shorts = clips_data['shorts']
    local = threading.local()  # one AI client per thread
    stop = threading.Event()  # a clip failed for good: make no more AI calls
    busy = threading.Event()  # rate limited despite waiting: start no more clips in parallel
    failures = []  # (clip index, error), first failure first

    def log(message):
        # One write per line, so lines from different threads never mix.
        print(f"{message}\n", end="", flush=True)

    def translate_one(i):
        """Clip i's subtitles. Raises on failure, after telling the others."""
        try:
            if not hasattr(local, 'client'):
                local.client = llm.make_client(ai)
            return translate_mod.translate_clip(
                transcript, float(shorts[i]['start']), float(shorts[i]['end']), local.client, ai.model,
                source=args.source_language, target=args.target_language,
                notes=args.translate_notes,
                log=lambda m: log(f"   Clip {i+1}: {m.strip()}"), stop=stop,
            )
        except translate_mod.Stopped:
            raise
        except Exception as e:
            if classify_provider_error(e) in ('provider_rate_limited', 'provider_busy'):
                busy.set()
            else:
                failures.append((i, e))
                stop.set()
            raise

    def translate_parallel(i):
        if stop.is_set() or busy.is_set():
            raise translate_mod.Stopped("Not started")
        return translate_one(i)

    log(f"🌐 Translating {len(shorts)} clip(s) into {args.target_language} with {ai.label} ({ai.model})...")
    with ThreadPoolExecutor(max_workers=TRANSLATE_WORKERS) as pool:
        futures = [pool.submit(translate_parallel, i) for i in range(len(shorts))]
    for i, future in enumerate(futures):
        if failures:
            break
        try:
            # Clips the rate limit stopped are done here, one at a time.
            cues = translate_one(i) if future.exception() else future.result()
        except Exception as e:
            failures.append((i, e))
            break
        shorts[i]['translation'] = {'target_language': args.target_language, 'cues': cues}
        log(f"   ✅ Clip {i+1}: {len(cues)} subtitle(s)")
    if failures:
        i, e = failures[0]
        report_failure('translate', classify_provider_error(e), ai.provider, ai.model)
        log(f"❌ Translating clip {i+1} failed: {e}")
        sys.exit(2)
    clips_data['translate_clips'] = {
        'target_language': args.target_language,
        'source_language': args.source_language,
        'notes': args.translate_notes,
    }
    report_stage("translate", "done")


def inject_translated_subtitles(framing_path, cues):
    """Write a translated clip's subtitles into its framing.json, so the card
    preview, the editor and the export all show the translation."""
    import translate as translate_mod
    with open(framing_path) as f:
        framing_data = json.load(f)
    if framing_data.get('captionsInitialized') or framing_data.get('editedAt'):
        return  # already added, or the user has edited this clip
    framing_data['subtitles'] = {
        'captions': translate_mod.cue_caption_words(cues),
        'position': 'bottom',
        'style': dict(SUBTITLE_STYLE),
    }
    framing_data['captionsInitialized'] = True
    tmp = framing_path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(framing_data, f)
    os.replace(tmp, framing_path)


def flush_to_disk(path):
    """Wait until a file is really on the disk, so a power cut can't empty it."""
    with open(path, 'rb+') as f:
        os.fsync(f.fileno())


def fail_analysis(error, label):
    """Report that the AI step failed, and exit the job."""
    if isinstance(error, ClipAnalysisError):
        code, provider, model = error.code, error.provider, error.model
    else:
        code, provider, model = classify_provider_error(error), VIRAL_ANALYSIS_PROVIDER, VIRAL_ANALYSIS_MODEL
    report_failure('analyze', code, provider, model)
    print(f"❌ {label} failed: {error}")
    print("🛑 Stopping job. Not converting the whole video as a fallback.")
    sys.exit(2)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description="AutoCrop-Vertical with Viral Clip Detection.")
    
    input_group = parser.add_mutually_exclusive_group(required=True)
    input_group.add_argument('-i', '--input', type=str, help="Path to the input video file.")
    input_group.add_argument('-u', '--url', type=str, help="YouTube URL to download and process.")
    
    parser.add_argument('-o', '--output', type=str, help="Output directory for the generated clip artifacts (mp4 + source + framing/metadata json). Don't-clip mode also writes editable clip artifacts here, not a single file.")
    parser.add_argument('--skip-analysis', action='store_true', help="Skip AI viral detection; process the whole video (or --trim range) as one clip.")
    parser.add_argument('--whisper-model', choices=sorted(WHISPER_MODELS | {'large-v3'}), default='base', help="Faster-Whisper model to use for transcription.")
    parser.add_argument('--min-clip-length', type=int, default=15, help="Minimum clip length in seconds (AI mode).")
    parser.add_argument('--max-clip-length', type=int, default=60, help="Maximum clip length in seconds (AI mode).")
    parser.add_argument('--moment-prompt', type=str, default="", help="Free-text instruction: what moments the AI should prioritise.")
    parser.add_argument('--trim-start', type=float, default=None, help="Don't-clip mode: start of the range to process (seconds).")
    parser.add_argument('--trim-end', type=float, default=None, help="Don't-clip mode: end of the range to process (seconds).")
    parser.add_argument('--aspect-ratio', choices=sorted(ASPECT_PRESETS), default='9:16', help="Output aspect ratio.")
    parser.add_argument('--mode', choices=['normal', 'trailer', 'translate'], default='normal', help="Processing mode: 'normal' viral clips, 'trailer' (Diary-of-a-CEO cold-open), or 'translate' (whole video, translated TV-style subtitles; no clipping).")
    parser.add_argument('--source-language', type=str, default='auto', help="Translate mode: the spoken language ('auto' to detect).")
    parser.add_argument('--target-language', type=str, default='English', help="Translate mode: the language to translate the subtitles into.")
    parser.add_argument('--translate-notes', type=str, default='', help="Translate mode: extra instructions or a glossary for the translator.")
    parser.add_argument('--translate-clips', action='store_true', help="Normal mode: find moments on the original speech, then show each clip's captions translated into --target-language as subtitles.")
    parser.add_argument('--trailer-pace', choices=sorted(TRAILER_PACE_PRESETS), default='standard', help="Trailer length/cut-density preset (trailer mode): punchy ~35s, standard ~60s, extended ~90s.")
    parser.add_argument('--smart-placement', action='store_true', help="Trailer mode: auto-position captions to avoid the speaker's face (DOAC smart placement; effective on wide/square output).")

    parser.add_argument('--transcript-file', type=str, default=None, help="More-clips mode: load the transcript from this JSON file instead of transcribing (requires -i). Skips download + transcription; re-runs viral detection on a completed job's saved transcript.")
    parser.add_argument('--exclude-ranges', type=str, default=None, help="More-clips mode: path to a JSON file holding [[start,end],...] ranges already turned into clips. New moments must not overlap these.")
    parser.add_argument('--video-title', type=str, default=None, help="Retry mode: name to give the clips instead of deriving it from the -i file name.")
    parser.add_argument('--finish-clips', type=str, default=None, help="Retry mode: the failed job's metadata file. Its clip choices are used as they are, and only the clips in --clip-numbers are made.")
    parser.add_argument('--clip-numbers', type=str, default='', help="Retry mode: the clips still to make, counted from 1, comma separated.")
    parser.add_argument('--claim-folder', action='store_true', help="App mode: stop at once when another run is still working in the output folder.")
    parser.add_argument('--input-owned', action='store_true', help="Retry mode: the -i video belongs to this job (an earlier download), so move it into place on success instead of copying.")

    parser.add_argument('--analyze-start', type=int, default=None, help="Analysis-only mode: first frame of the window to reframe (requires -i, --analyze-end, --analysis-out).")
    parser.add_argument('--analyze-end', type=int, default=None, help="Analysis-only mode: end frame (exclusive) of the window.")
    parser.add_argument('--analysis-out', type=str, default=None, help="Analysis-only mode: write framing decisions (segments + faceTracks) for the window to this JSON file and exit.")

    parser.add_argument('--complete-transcript', type=str, default=None, help="Transcript-only mode: add the rest of the video to the partial transcript in this JSON file and exit (requires -i).")

    parser.add_argument('--finish-plan', type=str, default=None, help="Only make the finished video of a clip that has none yet, from this plan (requires -i, the clip's editor source, and --finish-out).")
    parser.add_argument('--finish-out', type=str, default=None, help="Where --finish-plan writes the finished video.")
    args = parser.parse_args()
    if args.finish_plan:
        if not args.input or not args.finish_out:
            parser.error("--finish-plan requires -i/--input and --finish-out")
        finish_clip(args.input, args.finish_plan, args.finish_out)
        sys.exit(0)

    if args.complete_transcript is not None:
        if not args.input:
            parser.error("--complete-transcript requires -i/--input")
        with open(args.complete_transcript) as f:
            saved_transcript = json.load(f)
        saved_transcript = complete_transcript(args.input, saved_transcript)
        with open(args.complete_transcript, 'w') as f:
            json.dump(saved_transcript, f)
        sys.exit(0)

    if args.analysis_out is not None:
        if not args.input or args.analyze_start is None or args.analyze_end is None:
            parser.error("--analysis-out requires -i/--input, --analyze-start and --analyze-end")
        analyze_framing_range(args.input, args.analyze_start, args.analyze_end, args.aspect_ratio, args.analysis_out)
        sys.exit(0)

    script_start_time = time.time()
    translate_clips = args.translate_clips and args.mode == 'normal'
    if args.mode == 'translate':
        # Lets the dashboard show the translate checklist (no clip steps).
        print("📍 OPENSHORTS_MODE:translate", flush=True)
    
    output_dir = args.output or os.path.dirname(args.input or '') or '.'
    os.makedirs(output_dir, exist_ok=True)
    if args.claim_folder:
        # Held until this process ends, so two runs never write to one project
        # (see app.py _still_running, whose own look takes a split second).
        for _ in range(10):
            folder_claim = lock_folder(output_dir)
            if folder_claim is not None:
                break
            time.sleep(0.2)
        else:
            print("❌ This project is still being worked on by an earlier run. Try again in a few minutes.")
            sys.exit(2)

    # 1. Get Input Video
    report_stage("download", "start")
    if args.url:
        try:
            input_video, video_title = download_youtube_video(args.url, output_dir)
        except Exception as error:
            report_failure(
                'download',
                _download_failure_code(error),
                'yt-dlp',
                'youtube',
            )
            raise
    else:
        input_video = args.input
        # Sanitize the basename: an uploaded file (or its YouTube-derived name)
        # may contain URL/filesystem-hostile chars like '?' '&' spaces. All clip
        # artifacts are named from video_title and served over /videos/..., so an
        # unsanitized '?' would truncate the path and 404. The YouTube branch
        # already sanitizes (download_youtube_video); mirror it here.
        video_title = sanitize_filename(args.video_title or os.path.splitext(os.path.basename(input_video))[0])
    if args.finish_clips:
        video_title = os.path.basename(args.finish_clips).removesuffix('_metadata.json')

    if not os.path.exists(input_video):
        print(f"❌ Input file not found: {input_video}")
        report_failure('download', 'input_missing', 'filesystem', 'input')
        exit(1)
    report_stage("download", "done")
    # Owned = the source lives in the job folder (a download, or a retried
    # job's kept copy), so finishing moves it rather than copying it.
    source_owned = bool(args.url) or args.input_owned
    if not args.transcript_file:
        write_resume_checkpoint(
            output_dir,
            input_video=os.path.abspath(input_video),
            video_title=video_title,
            input_owned=source_owned,
        )

    # Get duration (guard against a corrupt/unreadable video reporting fps 0)
    cap = cv2.VideoCapture(input_video)
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    duration = frame_count / fps if fps > 0 else 0.0
    cap.release()

    # 2. Transcribe (captions need word-level timestamps in BOTH modes).
    #    "More clips" mode instead reuses a completed job's SAVED transcript:
    #    it re-runs viral detection on the same original.mp4, so transcribing
    #    again would be wasted work. Loading it here also proves download +
    #    transcription were skipped for this mode.
    saved_clips = None
    if args.finish_clips:
        with open(args.finish_clips) as f:
            saved_clips = json.load(f)
        transcript = saved_clips['transcript']
        report_stage("transcribe", "start")
        print("📄 Reusing the saved transcript and clip choices.")
        report_stage("transcribe", "done")
    elif args.transcript_file:
        with open(args.transcript_file) as f:
            transcript = json.load(f)
        report_stage("transcribe", "start")
        print(f"📄 Reusing saved transcript from {args.transcript_file} (skipped transcription).")
        report_stage("transcribe", "done")
    else:
        if args.mode == 'translate' or translate_clips or not args.skip_analysis:
            check_ai_first('translate' if args.mode == 'translate' else 'analyze')
        report_stage("transcribe", "start")
        transcribe_start = time.monotonic()
        transcription_provider, transcription_model = transcription_diagnostic_context(args.whisper_model)
        print(f"🔊 Transcribing audio ({transcription_model}) with {transcription_provider}...")
        try:
            part = partial_speech_range(args, duration)
            if part:
                print(f"✂️  Only the trimmed part is needed: transcribing {part[0]:.0f}s-{part[1]:.0f}s of {duration:.0f}s.")
                try:
                    transcript = transcribe_part(input_video, args.whisper_model, *part, duration)
                except Exception as exc:
                    if hasattr(exc, 'failure_code'):
                        raise  # no speech model: the whole video would fail the same way
                    print(f"⚠️  Could not transcribe only the trimmed part ({exc}); transcribing the whole video.")
                    part = None
            if not part:
                # Clips only need exact word times where a clip is, so those are
                # worked out after the AI has chosen (refine_chosen_clips).
                transcript = transcribe_video(
                    input_video, args.whisper_model,
                    exact_times=args.mode != 'normal' or args.skip_analysis
                    or os.getenv('OPENSHORTS_ALL_WORD_TIMES') == '1')
        except Exception as exc:
            report_failure(
                'transcribe',
                _transcription_failure_code(exc),
                transcription_provider,
                transcription_model,
            )
            raise
        print(f"🔊 Transcription done: {len(transcript.get('segments', []))} segment(s), "
              f"lang={transcript.get('language', 'unknown')}, "
              f"elapsed={time.monotonic() - transcribe_start:.2f}s.")
        report_stage("transcribe", "done")
        try:
            transcript_path = os.path.join(output_dir, RESUME_TRANSCRIPT_FILE)
            with open(transcript_path + ".tmp", "w") as f:
                json.dump(transcript, f)
            os.replace(transcript_path + ".tmp", transcript_path)
            write_resume_checkpoint(output_dir, transcript=RESUME_TRANSCRIPT_FILE)
        except OSError as e:
            print(f"⚠️  Could not save transcript for retry: {e}")

    # Translate mode: the whole video, translated subtitles, no clipping.
    if args.mode == 'translate':
        import translate as translate_mod
        report_stage("translate", "start")
        ai = translate_ai_or_exit()
        print(f"🌐 Translating into {args.target_language} with {ai.label} ({ai.model})...")
        try:
            translate_mod.run(
                transcript, output_dir, video_title, duration,
                llm.make_client(ai), ai.model,
                source_language=args.source_language,
                target_language=args.target_language,
                notes=args.translate_notes,
            )
        except Exception as e:
            report_failure('translate', classify_provider_error(e), ai.provider, ai.model)
            print(f"❌ Translation failed: {e}")
            sys.exit(2)
        report_stage("translate", "done")
        report_stage("finalize", "start")
        # The editor plays and burns subtitles from original.mp4, so a
        # translation without it is not usable: fail with a clear reason and
        # keep the source + checkpoint so Retry can finish it.
        if not retain_or_cleanup_original(input_video, output_dir, source_owned, required=True):
            report_failure('finalize', 'unknown')
            print("❌ Could not keep the video next to the translation. Check free disk space and try again.")
            sys.exit(2)
        clear_resume_checkpoint(output_dir)
        print(f"\n⏱️  Total execution time: {time.time() - script_start_time:.2f}s")
        report_stage("finalize", "done")
        sys.exit(0)

    # Trailer mode: concat-then-frame-once cold-open. Skips the normal
    # viral-clip detection + per-clip loop entirely (no silent fallback).
    if args.mode == 'trailer':
        try:
            assemble_trailer(
                input_video, output_dir, video_title,
                transcript, duration, fps,
                aspect_ratio=args.aspect_ratio,
                pace=args.trailer_pace,
                smart_placement=args.smart_placement,
            )
        except PipelineFailure as e:
            report_failure(e.stage, e.code, e.provider, e.model)
            print(f"❌ Trailer assembly failed: {e}")
            sys.exit(2)
        except Exception as e:
            fail_analysis(e, "Trailer assembly")

        # Retain the full original (or clean it up) for the editor's Extend feature.
        report_stage("finalize", "start")
        retain_or_cleanup_original(input_video, output_dir, source_owned)
        clear_resume_checkpoint(output_dir)

        total_time = time.time() - script_start_time
        print(f"\n⏱️  Total execution time: {total_time:.2f}s")
        report_stage("finalize", "done")
        sys.exit(0)

    # 3. Pick moments: AI viral detection, or one synthetic moment ("Don't clip")
    # More-clips mode: load the already-used ranges so we can both steer Gemini
    # away from them AND hard-filter any overlaps it returns anyway.
    exclude_ranges = []
    if args.exclude_ranges:
        with open(args.exclude_ranges) as f:
            loaded = json.load(f)
        if not isinstance(loaded, list):
            parser.error("--exclude-ranges must contain a JSON list of [start, end] pairs")
        exclude_ranges = loaded
        print(f"🧭 More-clips mode: excluding {len(exclude_ranges)} already-used range(s).")

    if saved_clips:
        clips_data = saved_clips
    elif args.skip_analysis:
        seg_start, seg_end = trim_range(args, duration)
        print(f"⏩ Don't-clip mode: processing {seg_start:.1f}s–{seg_end:.1f}s as a single clip.")
        clips_data = {'shorts': [{
            'start': seg_start,
            'end': seg_end,
            'video_description_for_tiktok': '',
            'video_description_for_instagram': '',
            'video_title_for_youtube_short': video_title,
            'viral_hook_text': '',
        }]}
    else:
        # 4. Model analysis
        moment_prompt = ""
        if translate_clips:
            # The clips will be watched in the target language, so their
            # titles, hooks and descriptions should be too.
            moment_prompt = f"Write every title, hook text and description in {args.target_language}."
        try:
            report_stage("analyze", "start")
            clips_data = get_viral_clips(
                transcript, duration,
                min_clip_length=args.min_clip_length,
                max_clip_length=args.max_clip_length,
                moment_prompt=moment_prompt,
                debug_dir=output_dir,
                exclude_ranges=exclude_ranges,
                user_request=args.moment_prompt,
            )
        except Exception as e:
            fail_analysis(e, "Clip detection")

    if not clips_data or 'shorts' not in clips_data:
        print("❌ Model response did not include any shorts.")
        print("🛑 Stopping job. Not converting the whole video as a fallback.")
        report_failure(
            'analyze',
            'provider_invalid_response',
            VIRAL_ANALYSIS_PROVIDER,
            VIRAL_ANALYSIS_MODEL,
        )
        sys.exit(2)
    else:
        # More-clips mode: prompt-level exclusion isn't reliable, so drop any
        # returned moment overlapping an already-used range by >20% of its own
        # duration before we cut anything.
        if exclude_ranges:
            kept, dropped = filter_excluded_overlaps(clips_data['shorts'], exclude_ranges)
            if dropped:
                print(f"🚫 Dropped {dropped} new moment(s) overlapping already-used ranges by >20%.")
            clips_data['shorts'] = kept
            if not clips_data['shorts']:
                print("❌ No non-overlapping new moments remained after filtering.")
                print("🛑 Stopping job. Not converting the whole video as a fallback.")
                report_failure(
                    'analyze',
                    'provider_invalid_response',
                    VIRAL_ANALYSIS_PROVIDER,
                    VIRAL_ANALYSIS_MODEL,
                )
                sys.exit(2)

        print(f"🔥 Found {len(clips_data['shorts'])} viral clips!")
        if not args.skip_analysis:
            report_stage("analyze", "done")
        if not saved_clips:
            found = len(clips_data['shorts'])
            clips_data['shorts'] = clips_that_fit(clips_data['shorts'], shutil.disk_usage(output_dir).free)
            if len(clips_data['shorts']) < found:
                # The app shows this line above the clips (projectHistory.js clipsNotice).
                print(f"📦 Your disk is nearly full, so only the best {len(clips_data['shorts'])} of {found} clips "
                      "are made. Free up space, then click Generate more clips.")

        # Not on a retry: its saved clips were already moved to the exact times.
        if not saved_clips:
            refine_chosen_clips(input_video, transcript, clips_data['shorts'])
            if not args.skip_analysis:  # a part the user chose stays as chosen
                snap_clips_to_words(clips_data['shorts'], transcript, duration, args.max_clip_length)

        # Translated clips: translate each chosen moment now, before the slow
        # cutting and reframing, so a translation problem fails fast.
        if translate_clips and not saved_clips:
            translate_chosen_clips(clips_data, transcript, args)

        # Save metadata. A retry leaves the file alone: the app keeps it up to
        # date with what the user did to the finished clips.
        if not saved_clips:
            clips_data['transcript'] = transcript # Save full transcript for subtitles
            metadata_file = os.path.join(output_dir, f"{video_title}_metadata.json")
            with open(metadata_file + '.tmp', 'w') as f:
                json.dump(clips_data, f, indent=2)
            os.replace(metadata_file + '.tmp', metadata_file)
            print(f"   Saved metadata to {metadata_file}")

        # 5. Process each clip. Clips are fully independent (own cuts, own
        #    output files, thread-local detectors), so run a few in parallel.
        def add_translated_captions(clip, framing_path):
            cues = (clip.get('translation') or {}).get('cues')
            if translate_clips and cues and os.path.exists(framing_path):
                inject_translated_subtitles(framing_path, cues)

        def process_one_clip(i, clip):
            start = clip['start']
            end = clip['end']
            print(f"\n🎬 Processing Clip {i+1}: {start}s - {end}s")
            print(f"   Title: {clip.get('video_title_for_youtube_short', 'No Title')}")

            # Cut clip
            clip_filename = f"{video_title}_clip_{i+1}.mp4"
            # 16:9 source is KEPT with ±3s padding — the web editor re-frames
            # from it and can trim/extend within the padding (framing v2 EDL).
            # It is ALSO the bake input: process_video_to_vertical bakes just
            # the clip's frame window from it, so one re-encoded cut per clip.
            clip_source_path = os.path.join(output_dir, f"{video_title}_clip_{i+1}_source.mp4")
            clip_final_path = os.path.join(output_dir, clip_filename)
            clip_framing_path = os.path.join(output_dir, f"{video_title}_clip_{i+1}.framing.json")

            # How to make the finished video. It is made the first time it is asked
            # for (app.py _finish_clip_file): most clips are never downloaded or posted.
            # "Don't clip" makes one video, which can be very long: made right away.
            later = not args.skip_analysis
            clip_plan_path = os.path.join(output_dir, f"{video_title}_clip_{i+1}.finish.json")
            clip_cover_path = os.path.join(output_dir, f"{video_title}_clip_{i+1}.cover.jpg")

            clip_framing_draft = os.path.join(output_dir, f"{video_title}_clip_{i+1}_temp_framing.json")

            # A stopped run's half made cut goes first: its ffmpeg may still be
            # writing to that file.
            if os.path.exists(clip_source_path):
                os.remove(clip_source_path)

            # Padded cut: the editor's source (extend headroom on both sides)
            # and the bake input (re-encoding for frame precision)
            EXTEND_PAD_SECONDS = 3.0
            pad_start = max(0.0, start - EXTEND_PAD_SECONDS)
            pad_end = min(duration, end + EXTEND_PAD_SECONDS)
            padded_result = run_logged_command(
                _cut_command(input_video, pad_start, pad_end, clip_source_path),
                f"Preparing editor source for clip {i+1}", clip_source_path)

            # If the padded cut failed, retry with the exact [start, end] range
            # (no extend headroom, offset 0) so a valid _source.mp4 still
            # exists for both the bake and the framing coordinates.
            if padded_result.returncode != 0 or not os.path.exists(clip_source_path) or os.path.getsize(clip_source_path) == 0:
                print(f"   ⚠️  Padded source cut failed for clip {i+1}; retrying with the exact clip range.")
                exact_result = run_logged_command(
                    _cut_command(input_video, start, end, clip_source_path),
                    f"Cutting clip {i+1} (exact range)", clip_source_path)
                if exact_result.returncode != 0 or not os.path.exists(clip_source_path) or os.path.getsize(clip_source_path) == 0:
                    raise PipelineFailure(
                        'extract',
                        'ffmpeg_cut_error',
                        f"Could not cut a source for clip {i+1}.",
                        provider='ffmpeg',
                        model='ffmpeg',
                    )
                pad_start = start  # offset collapses to 0

            src_cap = cv2.VideoCapture(clip_source_path)
            if not src_cap.isOpened():
                raise PipelineFailure(
                    'extract',
                    'source_unreadable',
                    f"Source cut for clip {i+1} is unreadable.",
                    provider='opencv',
                    model='opencv',
                )
            padded_frames = int(src_cap.get(cv2.CAP_PROP_FRAME_COUNT))
            src_fps = src_cap.get(cv2.CAP_PROP_FPS) or 30.0
            src_cap.release()
            offset_frames = int(round((start - pad_start) * src_fps))
            clip_frames = int(round((end - start) * src_fps))
            bake_out = min(padded_frames, offset_frames + clip_frames)

            # Process vertical: bake only the clip's window of the padded
            # source. Frame numbering is absolute in the padded file, so the
            # framing.json comes out in padded-source coordinates directly.
            try:
                process_video_to_vertical(
                    clip_source_path, clip_final_path,
                    framing_output_path=clip_framing_draft,
                    aspect_ratio=args.aspect_ratio,
                    bake_in_frame=offset_frames,
                    bake_out_frame=bake_out,
                    analysis_only=later,
                    finish_plan_path=clip_plan_path if later else None,
                )
                if later:
                    with open(clip_plan_path) as f:
                        save_cover(clip_source_path, json.load(f), clip_cover_path)
            except PipelineFailure:
                raise
            except Exception as e:
                raise PipelineFailure(
                    'reframe',
                    'disk_full' if isinstance(e, OSError) and e.errno == errno.ENOSPC else 'reframe_error',
                    f"Reframe failed for clip {i+1}: {e}",
                    provider='opencv',
                    model='opencv',
                ) from e

            add_translated_captions(clip, clip_framing_draft)
            # Last and in one step: a clip with a framing file is finished.
            for path in (clip_source_path, clip_plan_path if later else clip_final_path, clip_framing_draft):
                flush_to_disk(path)
            os.replace(clip_framing_draft, clip_framing_path)
            print(f"   ✅ Clip {i+1} ready: {clip_source_path}")
            return True

        disk_full = threading.Event()

        def process_one_clip_safe(i, clip):
            if disk_full.is_set():
                return False
            # One clip crashing must not take down its siblings (serially it
            # aborted the rest of the job; in parallel we finish the survivors).
            try:
                return process_one_clip(i, clip)
            except PipelineFailure as e:
                if e.code == 'disk_full':
                    disk_full.set()
                report_failure(e.stage, e.code, e.provider, e.model)
                print(f"   ❌ Clip {i+1} failed: {e}")
                return False
            except Exception as e:
                if isinstance(e, OSError) and e.errno == errno.ENOSPC:
                    disk_full.set()
                report_failure('extract', 'disk_full' if disk_full.is_set() else 'clip_processing_error', 'python', 'pipeline')
                print(f"   ❌ Clip {i+1} failed: {e}")
                return False

        # Each worker drives its own ffmpeg decode/encode + detection pipeline,
        # so even a few workers can saturate (or swap) a laptop. Auto mode
        # (default) scales to the machine: serial when RAM is small or unknown,
        # parallel on big machines. OPENSHORTS_CLIP_WORKERS=N overrides.
        def available_ram_gib():
            # In a memory-capped container SC_PHYS_PAGES reports the whole host,
            # so read the cgroup limit first (v2, then v1) and only fall back to
            # physical RAM. Return None when it can't be determined.
            # ponytail: cgroup v1/v2 file reads cover Docker/K8s; no cgroup =
            # bare metal -> sysconf.
            for path in ('/sys/fs/cgroup/memory.max',                       # cgroup v2
                         '/sys/fs/cgroup/memory/memory.limit_in_bytes'):    # cgroup v1
                try:
                    with open(path) as f:
                        raw = f.read().strip()
                    if raw and raw != 'max':
                        limit = int(raw)
                        # v1 uses a huge sentinel (~PAGE_SIZE * INT_MAX) for "no limit"
                        if 0 < limit < (1 << 62):
                            return limit / (1024 ** 3)
                except (OSError, ValueError):
                    pass
            try:
                return os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES') / (1024 ** 3)
            except (AttributeError, ValueError, OSError):
                return None

        def usable_cpus():
            # sched_getaffinity respects a cpuset/container CPU pin; os.cpu_count
            # reports the whole host. Fall back to cpu_count off-Linux.
            try:
                return len(os.sched_getaffinity(0))
            except AttributeError:
                return os.cpu_count() or 4

        def auto_clip_workers():
            ram_gib = available_ram_gib()
            if ram_gib is None or ram_gib < 15:
                return 1  # small, capped, or unknown (e.g. native Windows) -> cautious
            return max(1, min(4, usable_cpus() // 4))
        try:
            clip_workers = int(os.environ.get('OPENSHORTS_CLIP_WORKERS', '0'))
        except ValueError:
            clip_workers = 0
        if clip_workers <= 0:
            clip_workers = auto_clip_workers()
        shorts = clips_data['shorts']
        to_make = list(enumerate(shorts))
        if saved_clips:
            numbers = {int(n) for n in args.clip_numbers.split(',') if n}
            to_make = [(i, c) for i, c in to_make if i + 1 in numbers]
            print(f"♻️  Making {len(to_make)} of {len(shorts)} clip(s); the others are finished.")
        report_stage("extract", "start")
        if clip_workers > 1 and len(to_make) > 1:
            print(f"\n⚡ Processing {len(to_make)} clips with {clip_workers} parallel workers...")
            with ThreadPoolExecutor(max_workers=clip_workers) as pool:
                results = list(pool.map(lambda ic: process_one_clip_safe(*ic), to_make))
        else:
            results = [process_one_clip_safe(i, c) for i, c in to_make]
        if disk_full.is_set():
            report_failure('extract', 'disk_full')
            sys.exit(2)
        ok = sum(results)
        report_stage("extract", "done")
        print(f"\n📊 Clips ready: {ok}/{len(to_make)}")
        if ok < len(to_make):
            # app.py maps shorts[i] -> clip_{i+1}.mp4 by POSITION, so we can't
            # prune failed entries from the metadata without re-pointing the
            # survivors at the wrong files. Fail the job (the serial loop's
            # behavior too — a clip crash killed it); siblings still finished
            # above, so the logs show exactly which clip broke and why.
            print(f"❌ {len(to_make) - ok} clip(s) failed; failing the job so no broken clip links are served.")
            sys.exit(2)
        if translate_clips:
            # Only does something for clips that an older version of the app
            # finished: it added the captions after the last clip.
            for i, clip in enumerate(shorts):
                add_translated_captions(clip, os.path.join(output_dir, f"{video_title}_clip_{i+1}.framing.json"))
            print(f"🌐 Translated captions added to {len(shorts)} clip(s).")

    report_stage("finalize", "start")
    # Retain the full original (or clean it up) for the editor's Extend feature.
    retain_or_cleanup_original(input_video, output_dir, source_owned)
    clear_resume_checkpoint(output_dir)

    total_time = time.time() - script_start_time
    print(f"\n⏱️  Total execution time: {total_time:.2f}s")
    report_stage("finalize", "done")
