"""Shared Gemini model choices for the UI and backend request boundary."""

from datetime import date


DEFAULT_GEMINI_MODEL = "gemini-3.6-flash"
GEMINI_MODELS = (
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
)

# Standard paid-tier USD rates per 1M tokens. Each entry is an effective-date
# schedule of (input price, output price); Free Tier requests can still cost $0.
GEMINI_PRICING = {
    "gemini-3.7-flash": (
        (date.min, (0.75, 3.75)),
        (date(2027, 1, 1), (1.50, 7.50)),
    ),
    "gemini-3.6-flash": (
        (date.min, (0.75, 3.75)),
        (date(2027, 1, 1), (1.50, 7.50)),
    ),
    "gemini-3.5-flash": ((date.min, (1.50, 9.00)),),
    "gemini-3.5-flash-lite": ((date.min, (0.30, 2.50)),),
    "gemini-3.1-flash-lite": ((date.min, (0.25, 1.50)),),
}


def get_gemini_pricing(model_name, as_of=None):
    """Return the effective paid-tier input/output rates for a model and date,
    or None for a model without a known price."""
    pricing_date = as_of or date.today()
    schedule = GEMINI_PRICING.get(model_name)
    if schedule is None:
        return None
    for effective_date, rates in reversed(schedule):
        if pricing_date >= effective_date:
            return rates
    return schedule[0][1]
