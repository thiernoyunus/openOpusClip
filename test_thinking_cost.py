from types import SimpleNamespace

import pytest

import llm
from gemini_models import get_gemini_pricing


def test_gemini_thinking_is_priced_as_output():
    usage = SimpleNamespace(prompt_token_count=1000, candidates_token_count=200, thoughts_token_count=800)
    in_rate, out_rate = get_gemini_pricing("gemini-3.6-flash")
    in_cost, out_cost, total, _ = llm.estimate_cost("gemini-3.6-flash", usage)
    assert llm.output_tokens(usage) == 1000
    assert out_cost == pytest.approx(1000 / 1e6 * out_rate)
    assert total == pytest.approx(in_cost + out_cost)


@pytest.mark.parametrize("usage, expected", [
    (SimpleNamespace(candidates_token_count=200, thoughts_token_count=None), 200),
    (SimpleNamespace(candidates_token_count=None, thoughts_token_count=50), 50),
    (llm._Usage("openai", 10, 20), 20),  # other providers have no separate count
])
def test_output_tokens_without_a_separate_count(usage, expected):
    assert llm.output_tokens(usage) == expected


def test_a_gemini_model_without_a_known_price_has_no_estimate():
    usage = SimpleNamespace(prompt_token_count=1000, candidates_token_count=200, thoughts_token_count=0)
    assert llm.estimate_cost("gemini-3.1-pro-preview", usage) == (None, None, None, "unknown")
