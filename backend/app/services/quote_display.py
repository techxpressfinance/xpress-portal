"""What a client may be shown of a quote sheet.

A sheet's input_parameters holds the desk's whole working — lender rate,
brokerage, lender correction — next to the choices about how the client's copy
looks. Clients need the second and never the first, so this is an allow-list:
an input added later stays internal until it is named here.
"""
from __future__ import annotations

import json
import math
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from app.models.quote_sheet import QuoteSheet
from app.services.quote_serializers import serialize_quote_sheet

# Keep in step with parseInputParams in frontend QuoteSheetComparison.tsx.
CLIENT_PARAMS = (
    "terms_in_months",
    "asset_description", "asset_type", "facility_type", "payment_type", "gst_percent",
    # The client pays these, and is told which are charged up front.
    "establishment_fee", "ppsr_fee", "origination_fee", "vir_fee", "fees_financed", "fee_financed",
    # Whether, never how much — the interest rate range is worked out from it.
    "brokerage_financed",
    "selected_terms", "show_interest_rate", "show_total_interest", "show_weekly", "repayment_range",
    "show_preferred_option", "preferred_term", "preferred_balloon", "preferred_balloon_index",
)


def parse_params(raw: str | None) -> dict[str, Any]:
    try:
        params = json.loads(raw) if raw else {}
    except (TypeError, ValueError):
        return {}
    return params if isinstance(params, dict) else {}


def client_input_parameters(raw: str | None) -> str | None:
    params = parse_params(raw)
    shown = {k: params[k] for k in CLIENT_PARAMS if k in params}
    # The lender is named only when the desk switched it on.
    if params.get("show_lender"):
        shown["show_lender"] = True
        shown["quote_lender_name"] = params.get("quote_lender_name")
    return json.dumps(shown) if shown else None


def serialize_quote_sheet_for_client(sheet: QuoteSheet) -> dict:
    result = serialize_quote_sheet(sheet)
    result["broker_notes"] = None
    result["input_parameters"] = client_input_parameters(sheet.input_parameters)
    return result


def repayment_range(params: dict[str, Any]) -> float | None:
    """The ±$ to show, or None for exact figures (blank and 0 both mean exact)."""
    try:
        value = float(params.get("repayment_range") or 0)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) and value > 0 else None


def _cents(value: float) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def client_repayments(monthly: float, weekly: float, delta: float | None) -> dict[str, tuple[float, float]]:
    """(low, high) for each repayment; both ends match when the figure is exact.

    Mirrors quoteRanges in frontend/src/lib/quoteRange.ts, so the email and the
    quote sheet give the client the same figures."""
    if delta is None or not monthly:
        return {"monthly": (monthly, monthly), "weekly": (weekly, weekly)}
    low, high = _cents(max(0.0, monthly - delta)), _cents(monthly + delta)
    return {"monthly": (low, high), "weekly": (_cents(low * 12 / 52), _cents(high * 12 / 52))}
