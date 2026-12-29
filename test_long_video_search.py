"""A long video is searched part by part, so it gets clips from start to end."""
import json
import re
import threading
from types import SimpleNamespace

import pytest

import main

MINUTE = 60
DURATION = 94 * MINUTE
WORDS = [{"word": f"w{i}", "start": i * 0.5, "end": i * 0.5 + 0.4} for i in range(DURATION * 2)]
TRANSCRIPT = {"text": " ".join(w["word"] for w in WORDS), "segments": [{"words": WORDS}]}


def clip(start, score=50, length=30):
    return {"start": start, "end": start + length, "virality_score": score}


@pytest.fixture
def ask(monkeypatch):
    """ask(answer, ...) runs the search; answer(first word's time, prompt) is the AI's reply."""
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    lock = threading.Lock()

    def run(answer, duration=DURATION, transcript=TRANSCRIPT, **options):
        prompts = []

        def generate_content(model, contents, config=None):
            with lock:
                prompts.append(contents)
            words = json.JSONDecoder().raw_decode(contents.split("are seconds):\n", 1)[1])[0]
            reply = answer(words[0][1], contents)
            usage = SimpleNamespace(prompt_token_count=100, candidates_token_count=10)
            return SimpleNamespace(text=json.dumps(reply), usage_metadata=usage)

        client = SimpleNamespace(models=SimpleNamespace(generate_content=generate_content))
        monkeypatch.setattr(main.llm, "make_client", lambda _ai: client)
        return main.get_viral_clips(transcript, duration, max_retries=1, **options), prompts
    return run


def asked_for(prompt):
    return int(re.search(r"about (\d+) of the best", prompt).group(1))


def test_long_video_gets_clips_from_every_part_best_first(ask):
    def answer(first, prompt):
        return {"shorts": [clip(first + 10 + i * 110, score=(i * 37 + int(first)) % 100)
                           for i in range(asked_for(prompt))]}
    result, prompts = ask(answer)
    shorts = result["shorts"]
    assert len(prompts) == 5 and len(shorts) == 45
    assert {int(c["start"] // (DURATION / 5)) for c in shorts} == set(range(5))
    scores = [c["virality_score"] for c in shorts]
    assert scores == sorted(scores, reverse=True)
    assert result["cost_analysis"]["input_tokens"] == 500


def test_a_moment_found_in_two_parts_is_kept_once_with_the_better_score(ask):
    edge = DURATION / 5
    def answer(first, prompt):
        if first < 1:
            return [clip(edge + 5, 60)]
        return [clip(edge + 7, 80)] if first < edge + 1 else {"shorts": []}
    shorts = ask(answer)[0]["shorts"]
    assert [c["virality_score"] for c in shorts] == [80]


def test_a_failed_part_keeps_the_others_and_all_failed_is_an_error(ask):
    def one_fails(first, prompt):
        if first < 1:
            raise RuntimeError("401 no")
        return [clip(first + 10)]
    assert len(ask(one_fails)[0]["shorts"]) == 4

    def all_fail(first, prompt):
        raise RuntimeError("401 no")
    with pytest.raises(main.ClipAnalysisError):
        ask(all_fail)
    with pytest.raises(main.ClipAnalysisError):
        ask(lambda first, prompt: {"shorts": []})


def test_times_counted_from_the_part_instead_of_the_video_are_refused(ask):
    result, _ = ask(lambda first, prompt: [clip(10)] if first > 1 else [clip(100)])
    assert [c["start"] for c in result["shorts"]] == [100]


def test_short_videos_and_user_requests_are_one_question(ask):
    short = {"text": "a", "segments": [{"words": WORDS[:20 * MINUTE * 2]}]}
    _, prompts = ask(lambda first, prompt: [clip(5)], duration=20 * MINUTE, transcript=short)
    assert len(prompts) == 1 and "the 3–15 MOST VIRAL moments" in prompts[0]
    _, prompts = ask(lambda first, prompt: [clip(5)], user_request="only the part about voting")
    assert len(prompts) == 1 and "only the part about voting" in prompts[0]


def test_more_clips_asks_less_where_clips_exist(ask):
    used = [[i * 110.0, i * 110.0 + 30] for i in range(9)]
    _, prompts = ask(lambda first, prompt: [clip(first + 40)], exclude_ranges=used)
    prompts.sort(key=lambda p: "MUST NOT be reused" not in p)
    assert [asked_for(p) for p in prompts] == [3, 9, 9, 9, 9]
    assert "MUST NOT be reused" not in prompts[1]


def test_a_repeat_of_an_existing_clip_does_not_push_out_a_new_one(ask):
    def answer(first, prompt):
        return [clip(100, 90, 60), clip(140, 50, 40)] if first < 1 else []
    shorts = ask(answer, exclude_ranges=[[100, 130]])[0]["shorts"]
    assert [c["start"] for c in shorts] == [140]


def test_only_as_many_clips_as_the_disk_holds():
    shorts = [clip(i * 100, length=44) for i in range(40)]  # 125 MB each
    gib = 1024 ** 3
    assert len(main.clips_that_fit(shorts, 100 * gib)) == 40
    assert len(main.clips_that_fit(shorts, 5 * gib)) == 25
    assert len(main.clips_that_fit(shorts, 0)) == 8
    assert len(main.clips_that_fit(shorts[:3], 0)) == 3
