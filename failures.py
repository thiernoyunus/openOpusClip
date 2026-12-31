"""What went wrong, in words anyone understands.

The pipeline reports a failure as a short code (main.py report_failure, llm.py
classify_provider_error). This turns the code into the title and the text at the
top of the failure screen. The technical log stays as it is, below it.
"""

import re

import llm

# How people know each AI. Anything else is "Your AI model".
_AI_NAMES = {
    "gemini": "Google's AI", "openrouter": "OpenRouter", "anthropic": "Claude",
    "chatgpt": "ChatGPT", "openai": "OpenAI", "deepseek": "DeepSeek", "xai": "Grok",
    "mimo": "MiMo",
}

_FILE_TROUBLE = ("The app had trouble with the video file",
                 "Try again. If it stops at the same place again, the video file may be damaged.")

# code: (title, text). {ai} is the AI's name and {model} the model's.
_MESSAGES = {
    # The AI
    "provider_busy": ("{ai} is too busy right now",
                      "Too many people are using it at the moment. Wait a few minutes and try again, "
                      "or choose another AI model."),
    "provider_rate_limited": ("{ai} needs a short break",
                              "The app sent it more requests than your account allows in a short time. "
                              "Wait a few minutes and try again, or choose another AI model."),
    "provider_usage_limit": ("You have reached your limit for {ai}",
                             "Your account has nothing left to use for now. Wait until the limit resets, "
                             "or choose another AI model."),
    "provider_no_credits": ("Your {ai} account is out of credits",
                            "Add credits on the website where you got your key, or choose another AI model."),
    "provider_bad_key": ("{ai} did not accept your key",
                         "The key may be mistyped, expired, or not allowed to use this model. "
                         "Check it in Settings, then try again."),
    "provider_missing_credentials": ("{ai} is not set up yet",
                                     "Add your key in Settings, then try again."),
    "provider_model_missing": ("The AI model {model} is not available",
                               "It may have been renamed or removed, or your account cannot use it. "
                               "Choose another AI model, then try again."),
    "provider_too_long": ("This video is too long for {model}",
                          "The AI model cannot read that much text at once. Choose one that can handle "
                          "longer texts, then try again."),
    "provider_timeout": ("{ai} took too long to answer",
                         "Try again in a few minutes, or choose another AI model."),
    "provider_offline": ("The app could not reach {ai}",
                         "Check your internet connection, then try again."),
    "provider_error": ("{ai} is having problems",
                       "The problem is on their side, not yours. Try again in a few minutes, "
                       "or choose another AI model."),
    "provider_invalid_json": ("{ai} gave an answer the app could not use",
                              "This is often a one-time mistake, so try again. If it keeps happening, "
                              "choose another AI model."),
    "provider_request_error": ("{ai} could not do this",
                               "It returned an error that the app does not recognise. Try again, "
                               "or choose another AI model."),
    # Getting the video
    "download_error": ("The video could not be downloaded",
                       "Check that the link opens in your browser, then try again. You can also download "
                       "the video yourself and upload the file."),
    "download_offline": ("The connection was lost while downloading the video",
                         "Check your internet connection, then try again."),
    "download_blocked": ("YouTube is refusing downloads for now",
                         "Too many downloads came from your internet connection. Wait an hour or so and try "
                         "again, or upload the video file instead."),
    "video_unavailable": ("This video cannot be downloaded",
                          "It may be private, removed, for members only, or blocked in your country. "
                          "Check the link, or upload the video file instead."),
    "youtube_auth_required": ("YouTube wants you to sign in",
                              "This video needs a signed-in YouTube viewer. Your sign-in stays on this computer."),
    "input_missing": ("The video file is gone",
                      "It was moved or deleted. Start again with the original video."),
    # Editing styles
    "no_speaker": ("No one was found facing the camera",
                   "Editing styles work on a video of one person talking to the camera. "
                   "Use a video where their face is clear most of the time."),
    "video_too_long": ("This video is too long for an editing style",
                       "Editing styles take videos of up to 20 minutes. Use a shorter video, or make clips "
                       "of this one first."),
    # Turning speech into text
    "transcription_error": ("The speech could not be turned into text",
                            "Try again. If it keeps happening, start again with another transcription choice."),
    "no_speech": ("No speech was found in this video",
                  "The app works from what people say. Check that the video has sound and that someone speaks in it."),
    "soniox_bad_key": ("Soniox did not accept your key",
                       "Check your Soniox key in Settings, then try again."),
    "soniox_no_credits": ("Your Soniox account is out of credits",
                          "Add credits on the Soniox website, or start again with another transcription choice."),
    "transcription_offline": ("The app could not reach Soniox",
                              "Check your internet connection, then try again."),
    "model_download_error": ("The speech model could not be downloaded",
                             "The app downloads it once, to turn speech into text. Check your internet "
                             "connection, then try again."),
    # This computer
    "disk_full": ("Not enough disk space", "Free up space on this computer, then try again."),
    "out_of_memory": ("The app was stopped, probably because memory ran out",
                      "Close other apps that are open, then try again."),
    "app_closed": ("The app was closed before this was finished", "Try again to go on."),
    # Making the videos
    **dict.fromkeys(("source_unreadable", "reframe_error", "clip_processing_error", "ffmpeg_cut_error",
                     "ffmpeg_reframe_error", "ffmpeg_concat_error", "ffmpeg_merge_error"), _FILE_TROUBLE),
}
_MESSAGES["provider_invalid_response"] = _MESSAGES["provider_invalid_json"]
_UNKNOWN = ("This stopped, and the app does not know why",
            "Try again. If it happens again, copy the technical details below and send them to us.")

# Fixed in Settings: a key that is missing or wrong.
_KEY_CODES = frozenset({"provider_bad_key", "provider_missing_credentials", "soniox_bad_key"})


def _message(code, provider=None, model=None):
    title, text = _MESSAGES.get(code, _UNKNOWN)
    if provider == "chatgpt" and code in ("provider_bad_key", "provider_missing_credentials"):
        title, text = "ChatGPT needs you to sign in again", "Sign in with ChatGPT in Settings, then try again."
    if provider == "custom" and code == "provider_offline":
        text = ("If the AI runs on this computer, check that its app is open. If not, check your internet "
                "connection. Then try again.")
    ai = _AI_NAMES.get(provider, "Your AI model")
    title = title.format(ai=ai, model=model or "you chose")
    # "Your Google's AI account", "Your Your AI model account"
    title = title.replace("Your Google's AI account", "Your Google AI account")
    title = title.replace("Your Your AI model account", "Your AI account")
    if title.startswith("You have"):
        title = title.replace("Your AI", "your AI")
    return title, text.format(ai=ai, model=model)


def _disk_message(logs):
    """The log's own disk line, which says how much space is needed."""
    for line in reversed(logs or []):
        found = re.match(r"💾\s*((?:Not enough free disk space|OpenShorts ran out of disk space).*)", str(line))
        if found:
            return found[1]
    return None


def explain_job(job):
    """{title, text, ai, key, ready} for a failed job. ai: the AI step failed, so
    another AI model may work. key: a key in Settings needs attention. ready: how
    many finished clips there are to watch."""
    code = job.get("failure_code")
    provider, model = job.get("failure_provider"), job.get("failure_model")
    if code == "process_exit" and job.get("failure_exit_code") in (-9, 137):
        code = "out_of_memory"  # the system killed it
    title, text = _message(code, provider, model)
    if code == "disk_full":
        text = _disk_message(job.get("logs")) or text
    elif code == "provider_invalid_response" and job.get("failure_stage") == "analyze":
        title, text = ("No clips were found in this video",
                       "The AI found no good moments, or gave an answer the app could not use. "
                       "Try again, or choose another AI model.")
    clips = [c for c in (job.get("result") or {}).get("clips") or [] if not c.get("deleted")]
    ready = sum(1 for c in clips if not c.get("pending"))
    if ready and ready < len(clips):
        left = len(clips) - ready
        text = f"The other {left} could not be finished. {title}. {text}" if left > 1 \
            else f"One clip could not be finished. {title}. {text}"
        title = f"{ready} of {len(clips)} clips are ready"
    return {"title": title, "text": text, "ai": (code or "").startswith("provider_"),
            "key": code in _KEY_CODES, "ready": ready}


def reason(code, provider=None):
    """Only the title, for a line that already says what failed. None if unknown."""
    return _message(code, provider)[0] if code in _MESSAGES else None


def explain_ai_error(error, ai):
    """One or two sentences for an AI request that a person is waiting for."""
    return ". ".join(_message(llm.classify_provider_error(error), ai.provider, ai.model))
