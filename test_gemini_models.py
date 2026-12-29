"""Small self-check for the shared Gemini model defaults and rates."""

from datetime import date

from gemini_models import DEFAULT_GEMINI_MODEL, GEMINI_MODELS, get_gemini_pricing


def test_default_is_supported():
    """The default model remains present in the supported model list."""
    assert DEFAULT_GEMINI_MODEL in GEMINI_MODELS


def test_introductory_pricing_changes_on_boundary():
    """Gemini 3.6 pricing changes exactly on January 1, 2027."""
    for model in ("gemini-3.6-flash", "gemini-3.7-flash"):
        assert get_gemini_pricing(model, date(2026, 12, 31)) == (0.75, 3.75)
        assert get_gemini_pricing(model, date(2027, 1, 1)) == (1.50, 7.50)
