"""Checks for the AI caption and b-roll suggestions (editor.py), without a real AI."""
from types import SimpleNamespace
from unittest.mock import patch

import pytest

import editor
import llm

WORDS = [{"text": "city", "startMs": 100}, {"text": "life", "startMs": 900}]


def _editor(reply):
    def generate_content(**kwargs):
        if isinstance(reply, Exception):
            raise reply
        return SimpleNamespace(text=reply)

    client = SimpleNamespace(models=SimpleNamespace(generate_content=generate_content))
    with patch.object(llm, "make_client", lambda ai: client):
        return editor.VideoEditor(ai=llm.LLMSettings(model="m"))


@pytest.mark.parametrize("reply, message", [
    (RuntimeError("401 bad key"), "401 bad key"),
    ("not json", "couldn't be read"),
])
def test_a_failed_ai_call_is_an_error_not_an_empty_result(reply, message):
    with pytest.raises(RuntimeError, match=message):
        _editor(reply).get_caption_enhancements(["hi"])
    with pytest.raises(RuntimeError, match=message):
        _editor(reply).get_broll_suggestions(WORDS)


def test_replies_wrapped_in_fences_or_an_object_are_read():
    assert _editor('```json\n{"emojis": [{"index": 0, "emoji": "🔥"}], "highlights": [0, 9]}\n```')\
        .get_caption_enhancements(["hi"]) == {"emojis": {"0": "🔥"}, "highlights": [0]}
    # OpenAI-style JSON mode can only return an object around the list.
    assert _editor('{"suggestions": [{"keyword": "skyline", "startMs": 850, "durationMs": 9000}]}')\
        .get_broll_suggestions(WORDS) == [{"keyword": "skyline", "startMs": 900, "durationMs": 5000}]
    assert _editor("{}").get_broll_suggestions(WORDS) == []
