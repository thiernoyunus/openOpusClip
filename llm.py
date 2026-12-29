"""Pick which AI provider answers the text prompts (clip finding, trailer, captions).

Gemini keeps its native SDK. Every other provider goes through a tiny client that
mimics the one Gemini call the pipeline uses — client.models.generate_content(
model=, contents=, config=) returning .text and .usage_metadata — so the callers
don't change. Almost every provider speaks OpenAI's chat format; Claude gets its
own adapter because Anthropic's OpenAI-compatible endpoint ignores JSON mode, and
"ChatGPT (your plan)" uses Sign in with ChatGPT (chatgpt_auth.py) instead of a key.

Model lists come live from each provider, so new models show up without an app
update. RECOMMENDED only orders/stars the list; a stale entry is harmless.
"""

import errno
import json
import os
import re
from dataclasses import dataclass

import httpx

import chatgpt_auth
from gemini_models import DEFAULT_GEMINI_MODEL, GEMINI_MODELS, get_gemini_pricing

# kind: which wire format to speak. base_url: None = the user types it (Custom).
PROVIDERS = {
    "gemini": {"label": "Google Gemini", "kind": "gemini", "base_url": None},
    "openrouter": {"label": "OpenRouter (every model, one key)", "kind": "openai",
                   "base_url": "https://openrouter.ai/api/v1"},
    "anthropic": {"label": "Anthropic (Claude)", "kind": "anthropic",
                  "base_url": "https://api.anthropic.com/v1"},
    "chatgpt": {"label": "ChatGPT (your plan)", "kind": "chatgpt",
                "base_url": "https://api.openai.com/v1"},
    "openai": {"label": "OpenAI", "kind": "openai", "base_url": "https://api.openai.com/v1"},
    "deepseek": {"label": "DeepSeek", "kind": "openai", "base_url": "https://api.deepseek.com/v1"},
    "xai": {"label": "xAI (Grok)", "kind": "openai", "base_url": "https://api.x.ai/v1"},
    "mimo": {"label": "Xiaomi MiMo", "kind": "openai", "base_url": "https://api.xiaomimimo.com/v1"},
    # Named by the user; speaks whichever API format they picked.
    "custom": {"label": "Custom", "kind": "openai", "base_url": None},
}

# API formats a custom provider can speak (the wire format, not the vendor).
API_FORMATS = {"openai": "Chat completions", "anthropic": "Anthropic messages",
               "responses": "Responses"}

RECOMMENDED = {
    "gemini": ["gemini-3.1-pro-preview", *GEMINI_MODELS],
    "openrouter": [
        "anthropic/claude-sonnet-5",
        "anthropic/claude-opus-5.5",
        "google/gemini-3.1-pro-preview",
        "google/gemini-3.8-flash",
        "openai/gpt-6-sol",
        "deepseek/deepseek-v4-pro",
        "x-ai/grok-4.7",
        "xiaomi/mimo-v2.6-pro",
        "moonshotai/kimi-k3",
    ],
    "anthropic": ["claude-sonnet-5", "claude-opus-5-5", "claude-haiku-4-5"],
}

# Model ids are passed straight to the provider; this only keeps junk out of
# headers/env/logs (e.g. "anthropic/claude-sonnet-5", "qwen3:8b", "gpt-6@2026").
_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$")

# Anything a text-only pipeline can't use: images, audio, embeddings, moderation.
_NON_TEXT_RE = re.compile(
    r"embed|whisper|tts|dall-e|image|imagen|veo|moderation|audio|realtime|"
    r"transcribe|sora|davinci|babbage|search|computer-use|live|aqa|robotics|"
    r":batch$", re.IGNORECASE)

_GEMINI_SKIP_RE = re.compile(r"image|tts|audio|live|embed|robotics|computer-use|nano|banana|lyria",
                             re.IGNORECASE)

TIMEOUT = httpx.Timeout(600.0, connect=30.0)


@dataclass
class LLMSettings:
    provider: str = "gemini"
    api_key: str = ""
    model: str = DEFAULT_GEMINI_MODEL
    base_url: str = ""
    api_format: str = ""
    name: str = ""

    @property
    def label(self):
        return self.name or PROVIDERS[self.provider]["label"]

    @property
    def kind(self):
        return self.api_format or PROVIDERS[self.provider]["kind"]


def clean_model_id(model, provider="gemini"):
    """Return a usable model id or raise ValueError."""
    model = str(model or "").strip()
    if not model:
        return DEFAULT_GEMINI_MODEL if provider == "gemini" else ""
    if not _MODEL_ID_RE.match(model):
        raise ValueError(f"'{model[:60]}' doesn't look like a model name.")
    return model


def build_settings(provider=None, api_key=None, model=None, base_url=None,
                   gemini_key=None, gemini_model=None, require_model=True,
                   api_format=None, name=None):
    """Validate one provider choice. Missing provider = today's Gemini behaviour."""
    provider = (provider or "gemini").strip().lower()
    if provider not in PROVIDERS:
        raise ValueError(f"Unknown AI provider '{provider}'.")
    if provider == "gemini":
        api_key = api_key or gemini_key
        model = model or gemini_model
    # Built-in providers always use their own address. Taking one from the
    # request would let a caller send the saved key / ChatGPT token elsewhere.
    fixed_url = PROVIDERS[provider]["base_url"]
    base_url = fixed_url or (base_url or "").strip()
    if PROVIDERS[provider]["base_url"] is None and provider != "gemini":
        if not re.match(r"^https?://", base_url):
            raise ValueError("Custom provider needs a Base URL starting with http:// or https://.")
    model = clean_model_id(model, provider)
    if not model and require_model:
        raise ValueError("Pick a model for the AI provider.")
    api_format = (api_format or "").strip().lower() if provider == "custom" else ""
    if api_format and api_format not in API_FORMATS:
        raise ValueError(f"Unknown API format '{api_format}'.")
    name = re.sub(r"[^\w .()+-]", "", str(name or ""))[:40].strip() if provider == "custom" else ""
    return LLMSettings(provider, (api_key or "").strip(), model, base_url.rstrip("/"),
                       api_format, name)


def settings_from_headers(headers, require_model=True):
    """Read the X-AI-* headers the dashboard sends (falls back to X-Gemini-*)."""
    return build_settings(
        require_model=require_model,
        provider=headers.get("X-AI-Provider"),
        api_key=headers.get("X-AI-Key"),
        model=headers.get("X-AI-Model"),
        base_url=headers.get("X-AI-Base-Url"),
        api_format=headers.get("X-AI-Format"),
        name=headers.get("X-AI-Name"),
        gemini_key=headers.get("X-Gemini-Key"),
        gemini_model=headers.get("X-Gemini-Model"),
    )


def has_credentials(settings):
    """ChatGPT signs in instead of a key; local servers behind Custom need none."""
    return settings.provider in ("chatgpt", "custom") or bool(settings.api_key)


def settings_to_env(settings, env):
    """Hand the choice to a main.py subprocess. GEMINI_* stays for Gemini-only steps."""
    env["LLM_PROVIDER"] = settings.provider
    env["LLM_API_KEY"] = settings.api_key
    env["LLM_MODEL"] = settings.model
    env["LLM_BASE_URL"] = settings.base_url
    env["LLM_API_FORMAT"] = settings.api_format
    env["LLM_NAME"] = settings.name
    if settings.provider == "gemini":
        env["GEMINI_API_KEY"] = settings.api_key
        env["GEMINI_MODEL"] = settings.model
    return env


def settings_from_env():
    """main.py side. A plain CLI run with only GEMINI_* set behaves as before."""
    return build_settings(
        provider=os.environ.get("LLM_PROVIDER"),
        api_key=os.environ.get("LLM_API_KEY"),
        model=os.environ.get("LLM_MODEL"),
        base_url=os.environ.get("LLM_BASE_URL"),
        api_format=os.environ.get("LLM_API_FORMAT"),
        name=os.environ.get("LLM_NAME"),
        gemini_key=os.environ.get("GEMINI_API_KEY"),
        gemini_model=os.environ.get("GEMINI_MODEL"),
    )


def _gemini_client(api_key):
    # Google's library takes about a second to load, so only load it once a
    # Gemini call is really coming, not at every start.
    from google import genai
    client = genai.Client(api_key=api_key)
    # Google's client closes its connection as soon as nothing refers to it, even
    # while client.models is still in use: make_client(ai).models.generate_content()
    # would fail with "the client has been closed". So .models keeps it alive.
    client.models.owner = client
    return client


def make_client(settings):
    """A client with Gemini's .models.generate_content() shape."""
    kind = settings.kind
    if kind == "gemini":
        return _gemini_client(settings.api_key)
    return _CompatClient(kind, settings)


def output_tokens(usage):
    """Tokens billed at the output rate. Gemini reports the model's hidden
    "thinking" separately from the visible answer, but bills both as output."""
    return (usage.candidates_token_count or 0) + (getattr(usage, "thoughts_token_count", None) or 0)


def estimate_cost(model, usage):
    """(input_cost, output_cost, total_cost, basis) in USD; None where unknown.

    Gemini uses the built-in price table. OpenRouter reports the real charge per
    call. Other providers don't return prices, so only tokens are shown."""
    reported = getattr(usage, "cost_usd", None)
    if reported is not None:
        return None, None, float(reported), "provider_reported"
    if getattr(usage, "provider", "gemini") != "gemini":
        return None, None, None, "unknown"
    rates = get_gemini_pricing(model)
    if rates is None:
        return None, None, None, "unknown"
    in_rate, out_rate = rates
    input_cost = usage.prompt_token_count / 1_000_000 * in_rate
    output_cost = output_tokens(usage) / 1_000_000 * out_rate
    return input_cost, output_cost, input_cost + output_cost, "paid_standard"


# --- non-Gemini client --------------------------------------------------------

class _Usage:
    def __init__(self, provider, prompt_tokens, output_tokens, cost_usd=None):
        self.provider = provider
        self.prompt_token_count = int(prompt_tokens or 0)
        self.candidates_token_count = int(output_tokens or 0)
        self.cost_usd = cost_usd


class _Response:
    def __init__(self, text, usage):
        self.text = _clean_json_text(text)
        self.usage_metadata = usage


class _Models:
    def __init__(self, owner):
        self._owner = owner

    def generate_content(self, model, contents, config=None):
        prompt = contents if isinstance(contents, str) else "\n\n".join(
            c for c in contents if isinstance(c, str))
        wants_json = getattr(config, "response_mime_type", None) == "application/json"
        return self._owner.generate(model, prompt, wants_json)


class _CompatClient:
    def __init__(self, kind, settings):
        self.kind = kind
        self.settings = settings
        self.models = _Models(self)

    def generate(self, model, prompt, wants_json):
        if self.kind == "anthropic":
            return self._anthropic(model, prompt, wants_json)
        if self.kind == "chatgpt":
            return self._chatgpt(model, prompt, wants_json)
        if self.kind == "responses":
            return self._responses(model, prompt, wants_json)
        return self._openai(model, prompt, wants_json)

    def _openai(self, model, prompt, wants_json):
        body = {"model": model, "messages": [{"role": "user", "content": prompt}]}
        if wants_json:
            body["response_format"] = {"type": "json_object"}
        url = f"{self.settings.base_url}/chat/completions"
        # Local servers (Ollama, LM Studio) take no key; an empty Bearer is invalid.
        headers = {"Authorization": f"Bearer {self.settings.api_key}"} if self.settings.api_key else {}
        resp = httpx.post(url, json=body, headers=headers, timeout=TIMEOUT)
        if resp.status_code == 400 and wants_json and "response_format" in resp.text:
            # Some models reject JSON mode; the prompts already ask for JSON.
            body.pop("response_format")
            resp = httpx.post(url, json=body, headers=headers, timeout=TIMEOUT)
        data = _json_or_raise(resp, self.settings)
        choice = (data.get("choices") or [{}])[0]
        text = (choice.get("message") or {}).get("content") or ""
        usage = data.get("usage") or {}
        return _Response(text, _Usage(
            self.settings.provider, usage.get("prompt_tokens"),
            usage.get("completion_tokens"), usage.get("cost")))

    def _anthropic(self, model, prompt, wants_json):
        body = {"model": model, "max_tokens": 16000,
                "messages": [{"role": "user", "content": prompt}]}
        if wants_json:
            body["system"] = "Reply with only the JSON the user asks for. No prose, no code fences."
        resp = httpx.post(
            f"{self.settings.base_url}/messages", json=body, timeout=TIMEOUT,
            headers=_anthropic_headers(self.settings))
        data = _json_or_raise(resp, self.settings)
        text = "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
        usage = data.get("usage") or {}
        prompt_tokens = sum(usage.get(k) or 0 for k in (
            "input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
        return _Response(text, _Usage(self.settings.provider, prompt_tokens, usage.get("output_tokens")))


    def _responses(self, model, prompt, wants_json):
        body = {"model": model, "input": prompt}
        if wants_json:
            body["instructions"] = "Reply with only the JSON the user asks for. No prose, no code fences."
        headers = {"Authorization": f"Bearer {self.settings.api_key}"} if self.settings.api_key else {}
        resp = httpx.post(f"{self.settings.base_url}/responses", json=body, headers=headers, timeout=TIMEOUT)
        data = _json_or_raise(resp, self.settings)
        usage = data.get("usage") or {}
        return _Response(data.get("output_text") or _responses_text(data), _Usage(
            self.settings.provider, usage.get("input_tokens"), usage.get("output_tokens")))

    def _chatgpt(self, model, prompt, wants_json):
        # The ChatGPT plan route only takes streamed, unstored Responses calls and
        # rejects temperature, max_output_tokens and system-role messages.
        body = {
            "model": model, "store": False, "stream": True,
            "instructions": ("Reply with only the JSON the user asks for. No prose, no code fences."
                             if wants_json else "Follow the user's instructions exactly."),
            "input": [{"role": "user", "content": [{"type": "input_text", "text": prompt}]}],
        }
        for attempt in (0, 1):
            token = chatgpt_auth.access_token(force_refresh=attempt == 1)
            try:
                return _chatgpt_stream(f"{self.settings.base_url}/responses", body, token, self.settings)
            except _Unauthorized:
                if attempt:
                    raise RuntimeError("401 ChatGPT didn't accept the sign-in. Sign in again under Settings > AI Model.")


class _Unauthorized(Exception):
    pass


# What each plan error means for the person. Codes from OpenAI's errors page.
_PLAN_ERRORS = {
    "subscription_sharing_usage_limit_exceeded":
        "You've hit your ChatGPT plan's usage limit. Check Settings > Usage in ChatGPT, "
        "or pick another AI provider for now.",
    "subscription_sharing_user_not_eligible":
        "This ChatGPT account can't use its plan in other apps (needs an eligible plan, "
        "or a workspace admin turned it off).",
    "subscription_sharing_usage_unavailable": "503 ChatGPT plan usage is temporarily unavailable.",
    "subscription_sharing_user_unavailable": "503 ChatGPT is temporarily unavailable.",
}


def _plan_error(err, fallback_status):
    err = err or {}
    code = err.get("code") or ""
    if code in _PLAN_ERRORS:
        return RuntimeError(_PLAN_ERRORS[code])
    return RuntimeError(f"{fallback_status} ChatGPT error: {code or ''} {err.get('message') or ''}".strip())


def _chatgpt_stream(url, body, token, settings):
    """POST a streamed Responses call; return a _Response once response.completed arrives."""
    headers = {"Authorization": f"Bearer {token}", "Accept": "text/event-stream"}
    parts = []
    with httpx.stream("POST", url, json=body, headers=headers, timeout=TIMEOUT) as resp:
        if resp.status_code == 401:
            raise _Unauthorized()
        if resp.status_code >= 400:
            resp.read()
            try:
                err = resp.json().get("error")
            except ValueError:
                err = {"message": resp.text[:300]}
            raise _plan_error(err, resp.status_code)
        for line in resp.iter_lines():
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if not payload or payload == "[DONE]":
                continue
            try:
                event = json.loads(payload)
            except ValueError:
                continue
            kind = event.get("type")
            if kind == "response.output_text.delta":
                parts.append(event.get("delta") or "")
            elif kind == "response.completed":
                final = event.get("response") or {}
                text = "".join(parts) or _responses_text(final)
                usage = final.get("usage") or {}
                return _Response(text, _Usage(settings.provider, usage.get("input_tokens"),
                                              usage.get("output_tokens")))
            elif kind in ("response.failed", "error"):
                raise _plan_error((event.get("response") or {}).get("error") or event.get("error")
                                  or event, 502)
            elif kind == "response.incomplete":
                reason = ((event.get("response") or {}).get("incomplete_details") or {}).get("reason")
                raise RuntimeError(f"502 ChatGPT stopped early ({reason or 'incomplete'}).")
    raise RuntimeError("503 ChatGPT connection ended before the answer finished.")


def _responses_text(response):
    return "".join(c.get("text", "") for item in response.get("output") or []
                   for c in item.get("content") or [] if c.get("type") == "output_text")


def _anthropic_headers(settings):
    # Anthropic-format gateways (Z.ai, MiniMax, Kimi...) take x-api-key; some
    # only read a Bearer token, so send both.
    # An empty Bearer is invalid, so a local server without a key gets neither.
    headers = {"anthropic-version": "2023-06-01"}
    if settings.api_key:
        headers.update({"x-api-key": settings.api_key, "Authorization": f"Bearer {settings.api_key}"})
    return headers


def _json_or_raise(resp, settings):
    # The status code leads the message so the retry/classify markers below
    # ("429", "503", ...) work the same as for Gemini errors.
    if resp.status_code >= 400:
        raise RuntimeError(f"{resp.status_code} {settings.label} error: {resp.text[:500]}")
    return resp.json()


_NO_CREDITS_RE = re.compile(r"insufficient.?(quota|balance|credit|funds)|credit balance is too low|"
                            r"credits are depleted", re.IGNORECASE)
_DAILY_LIMIT_RE = re.compile(r"per.?day", re.IGNORECASE)


def is_retryable_provider_error(error):
    error_text = str(error).lower()
    retryable_markers = [
        "503",
        "529",
        "overloaded",
        "unavailable",
        "high demand",
        "429",
        "resource_exhausted",
        "rate limit",
        "temporarily",
        "timeout",
        "timed out",
    ]
    return any(marker in error_text for marker in retryable_markers)


def is_temporary_error(error):
    """Errors worth another try: a busy provider, a server error on its side,
    or a dropped connection."""
    return (is_retryable_provider_error(error)
            or isinstance(error, httpx.TransportError)
            or re.match(r"5\d\d\b", str(error)) is not None)


def is_permanent_error(error):
    """Errors that waiting will not fix: a wrong key or model, no credits left,
    or a used-up daily limit. Unsure counts as no."""
    if isinstance(error, chatgpt_auth.NotSignedIn):
        return True
    text = str(error)
    if text in _PLAN_ERRORS.values():  # ChatGPT: plan limit reached, or no right to use it
        return not text.startswith("503")
    if _NO_CREDITS_RE.search(text) or _DAILY_LIMIT_RE.search(text):
        return True
    return re.match(r"(400|401|402|403|404)\b", text) is not None


def is_local(settings):
    """A model running on this computer (Ollama, LM Studio)."""
    return re.search(r"//(localhost|127\.|0\.0\.0\.0|\[::1\]|host\.docker\.internal)",
                     getattr(settings, "base_url", None) or "") is not None


def classify_provider_error(error):
    """Map provider exceptions to stable, provider-neutral failure labels.
    failures.py has the words for each."""
    if getattr(error, "failure_code", None):
        return error.failure_code
    if isinstance(error, OSError) and error.errno == errno.ENOSPC:
        return "disk_full"
    if isinstance(error, httpx.TransportError) and not isinstance(error, httpx.ReadTimeout):
        return "provider_offline"
    if isinstance(error, chatgpt_auth.NotSignedIn):
        return "provider_bad_key"
    if str(error) == _PLAN_ERRORS["subscription_sharing_usage_limit_exceeded"]:
        return "provider_usage_limit"
    if str(error) == _PLAN_ERRORS["subscription_sharing_user_not_eligible"]:
        return "provider_bad_key"
    error_text = str(error).lower()
    # Errors start with the HTTP status (Gemini's too, see _json_or_raise).
    status = re.match(r"(\d{3})\b", error_text)
    status = int(status[1]) if status else None
    if "is not running at" in error_text:  # main.py check_ai_first
        return "provider_offline"
    if status == 402 or _NO_CREDITS_RE.search(error_text):
        return "provider_no_credits"
    if status in (401, 403) or re.search(r"api.key.(not valid|invalid|expired)|invalid.api.key", error_text):
        return "provider_bad_key"
    if status in (400, 413) and re.search(r"context.(length|window)|too long|too many tokens|token count|"
                                          r"maximum.{0,40}tokens", error_text):
        return "provider_too_long"
    if status == 404:
        return "provider_model_missing"
    if status in (400, 413, 422):
        return "provider_request_error"
    if _DAILY_LIMIT_RE.search(error_text) and "429" in error_text:
        return "provider_usage_limit"
    if any(marker in error_text for marker in ("429", "rate limit", "resource_exhausted")):
        return 'provider_rate_limited'
    if any(marker in error_text for marker in ("timeout", "timed out")):
        return 'provider_timeout'
    if status in (503, 529) or any(marker in error_text for marker in ("overloaded", "unavailable", "high demand")):
        return 'provider_busy'
    if status and status >= 500:
        return 'provider_error'
    return 'provider_request_error'


def get_gemini_retry_delay(error, fallback_seconds):
    """Use Gemini's suggested retry delay when the API includes one."""
    error_text = str(error)
    patterns = [
        r"'retryDelay':\s*'(\d+(?:\.\d+)?)s'",
        r'"retryDelay":\s*"(\d+(?:\.\d+)?)s"',
        r"retry in (\d+(?:\.\d+)?)s",
    ]
    for pattern in patterns:
        match = re.search(pattern, error_text, re.IGNORECASE)
        if match:
            return min(120, max(1, int(float(match.group(1))) + 1))
    return fallback_seconds


def _clean_json_text(text):
    """Drop <think> blocks and prose around the JSON some models add."""
    text = re.sub(r"<think>.*?</think>", "", text or "", flags=re.DOTALL).strip()
    if text[:1] in "{[":
        return text
    starts = [i for i in (text.find("{"), text.find("[")) if i >= 0]
    end = max(text.rfind("}"), text.rfind("]"))
    if starts and end > min(starts):
        return text[min(starts):end + 1]
    return text


# --- live model lists ---------------------------------------------------------

def list_models(settings):
    """[{id, label, recommended, free}] the key can use, recommended first."""
    kind = settings.kind
    if kind == "gemini":
        client = _gemini_client(settings.api_key)
        found = []
        for m in client.models.list():
            actions = getattr(m, "supported_actions", None) or []
            if actions and "generateContent" not in actions:
                continue
            model_id = m.name.removeprefix("models/")
            # Only Gemini text models: no Gemma, Lyria (music), Nano Banana /
            # Imagen (images), Veo, or the TTS / native-audio / live variants.
            if not model_id.startswith("gemini-") or _GEMINI_SKIP_RE.search(model_id):
                continue
            # Google's free tier covers Flash / Flash-Lite, not Pro. The API
            # doesn't say so per model, hence the name check.
            found.append((model_id, getattr(m, "display_name", None), "flash" in model_id))
    elif kind == "chatgpt":
        resp = httpx.get(f"{settings.base_url}/models", timeout=30, headers={
            "Authorization": f"Bearer {chatgpt_auth.access_token()}"})
        # OpenAI says: show visibility == "list" entries, in the server's order.
        found = [(m["slug"], m.get("display_name"), False)
                 for m in _json_or_raise(resp, settings).get("models", [])
                 if m.get("slug") and m.get("visibility") == "list"]
    elif kind == "anthropic":
        resp = httpx.get(f"{settings.base_url}/models", params={"limit": 1000}, timeout=30,
                         headers=_anthropic_headers(settings))
        found = [(m["id"], m.get("display_name"), False)
                 for m in _json_or_raise(resp, settings).get("data", [])]
    else:
        headers = {"Authorization": f"Bearer {settings.api_key}"} if settings.api_key else {}
        resp = httpx.get(f"{settings.base_url}/models", headers=headers, timeout=30)
        found = []
        for m in _json_or_raise(resp, settings).get("data", []):
            outputs = (m.get("architecture") or {}).get("output_modalities")
            if outputs and outputs != ["text"]:
                continue  # OpenRouter says exactly what each model outputs
            price = m.get("pricing") or {}
            free = bool(price) and all(_is_zero(price.get(k)) for k in ("prompt", "completion"))
            found.append((m["id"], m.get("name"), free))

    recommended = RECOMMENDED.get(settings.provider, [])
    models, seen = [], set()
    for model_id, label, free in found:
        if model_id in seen or _NON_TEXT_RE.search(model_id):
            continue
        seen.add(model_id)
        models.append({"id": model_id, "label": label or model_id,
                       "recommended": model_id in recommended, "free": free})
    if kind == "chatgpt":
        return models  # already in OpenAI's order
    rank = {m: i for i, m in enumerate(recommended)}
    models.sort(key=lambda m: (rank.get(m["id"], len(rank)), m["id"]))
    return models


def _is_zero(value):
    try:
        return float(value) == 0
    except (TypeError, ValueError):
        return False
