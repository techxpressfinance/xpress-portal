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
    "show_preferred_option", "preferred_term", "preferred_balloon", "preferred_balloon_index", "preferred_lender",
)

# What a client may see of each further lender on a comparison — the same fees
# as the first lender's, above. Its rate, brokerage and correction stay internal.
CLIENT_LENDER_PARAMS = (
    "establishment_fee", "ppsr_fee", "origination_fee", "vir_fee", "fees_financed", "fee_financed",
    "brokerage_financed",
)


def parse_params(raw: str | None) -> dict[str, Any]:
    try:
        params = json.loads(raw) if raw else {}
    except (TypeError, ValueError):
        return {}
    return params if isinstance(params, dict) else {}


def _extra_lenders(params: dict[str, Any]) -> list[dict[str, Any]]:
    extra = params.get("extra_lenders")
    return [e if isinstance(e, dict) else {} for e in extra] if isinstance(extra, list) else []


def client_lender_labels(params: dict[str, Any]) -> list[str]:
    """What the client is told each lender on the sheet is called, by position:
    its name when the desk shows lenders and has picked one, else "Lender 2".

    Mirrors lenderLabel in frontend/src/lib/quoteLenders.ts."""
    shown = bool(params.get("show_lender"))
    return [
        (shown and str(lender.get("quote_lender_name") or "").strip()) or f"Lender {i}"
        for i, lender in enumerate([params, *_extra_lenders(params)], start=1)
    ]


def client_input_parameters(raw: str | None) -> str | None:
    params = parse_params(raw)
    shown = {k: params[k] for k in CLIENT_PARAMS if k in params}
    # The lender is named only when the desk switched it on.
    if params.get("show_lender"):
        shown["show_lender"] = True
        shown["quote_lender_name"] = params.get("quote_lender_name")
    extras = _extra_lenders(params)
    if extras:
        keys = (*CLIENT_LENDER_PARAMS, *(("quote_lender_name",) if params.get("show_lender") else ()))
        shown["extra_lenders"] = [{k: e[k] for k in keys if k in e} for e in extras]
    return json.dumps(shown) if shown else None


# The desk's working on each option. total_fees is here because it counts brokerage.
_INTERNAL_OPTION_FIELDS = ("interest_rate", "comparison_rate", "brokerage", "total_fees")


# Any of these beside a range would give the exact repayment away.
_EXACT_FIELDS = (
    "repayment_monthly", "repayment_fortnightly", "repayment_weekly", "total_repayments", "total_interest", "client_interest_rate",
)


def _payment_at(rate: float, months: int, principal: float, balloon: float) -> float:
    """Payment in advance on `principal` at a monthly rate, leaving `balloon` owing."""
    if rate == 0:
        return (principal - balloon) / months
    growth = (1 + rate) ** months
    return (rate * (principal * growth - balloon)) / ((growth - 1) * (1 + rate))


def _rate_at(payment: float, months: int, principal: float, balloon: float) -> float:
    """The monthly rate a payment works out to, never below 0%."""
    if payment <= _payment_at(0, months, principal, balloon):
        return 0.0
    lo, hi = 0.0, 1.0
    for _ in range(60):
        mid = (lo + hi) / 2
        if _payment_at(mid, months, principal, balloon) < payment:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2


def _client_ranges(option: dict[str, Any], params: dict[str, Any], delta: float) -> dict[str, Any]:
    """The low and high of every figure that follows from the repayment, for an
    option already through `_client_option` (its loan amount has no brokerage).

    Mirrors quoteRanges in frontend/src/lib/quoteRange.ts, which staff previews
    and PDFs use. What the desk hides from the client isn't sent at all."""
    exact, months = option["repayment_monthly"], option["loan_term_months"] or 0
    if exact is None:
        return dict.fromkeys(("monthly", "weekly", "total_interest", "rate"))
    low, high = _cents(max(0.0, exact - delta)), _cents(exact + delta)
    ranges: dict[str, Any] = {
        "monthly": (low, high), "weekly": (_cents(low * 12 / 52), _cents(high * 12 / 52)), "total_interest": None, "rate": None,
    }

    interest = option["total_interest"]
    if interest is not None and months > 0 and params.get("show_total_interest") is not False:
        ranges["total_interest"] = (_cents(max(0.0, interest - (exact - low) * months)), _cents(interest + (high - exact) * months))

    # The rate is on the rental alone, before account fee, stamp duty and GST:
    # take the rental the exact rate implies, and move it in proportion.
    principal, residual = option["loan_amount"] or 0, option["balloon_residual"] or 0
    charged = exact - (option["monthly_account_fee"] or 0)
    if params.get("show_interest_rate") and months > 0 and principal > 0 and charged > 0:
        rate = option["client_interest_rate"]
        if rate is None and (params.get("payment_type") or "advance") == "advance":
            rate = _cents(_rate_at(charged, months, principal, residual) * 1200)  # sheets from before it was stored
        if rate is not None:
            gst = 0.0  # only a lease's balloon carries it
            if params.get("facility_type") == "lease":
                entered = params.get("gst_percent")
                try:
                    gst = 10.0 if entered is None else float(entered or 0)
                except (TypeError, ValueError):
                    gst = 10.0
            balloon = residual / (1 + gst / 100)
            rental = _payment_at(rate / 1200, months, principal, balloon)
            ranges["rate"] = tuple(
                _cents(_rate_at(rental + (end - exact) * rental / charged, months, principal, balloon) * 1200) for end in (low, high)
            )
    return {k: {"lo": v[0], "hi": v[1]} if v else None for k, v in ranges.items()}


def _client_option(option: dict[str, Any], lenders: list[dict[str, Any]]) -> dict[str, Any]:
    """An option without the lender's rate or our brokerage.

    The loan amount goes out less any brokerage financed into it: the interest
    rate and its range are worked out from that figure, and the full one beside
    the amount financed would give the brokerage away."""
    index = option["lender_index"]
    lender = lenders[index] if index < len(lenders) else lenders[0]
    shown = {**option, **dict.fromkeys(_INTERNAL_OPTION_FIELDS)}
    if option["loan_amount"] is not None and option["brokerage"] and lender.get("brokerage_financed") is not False:
        shown["loan_amount"] = _cents(option["loan_amount"] - option["brokerage"])
    delta = repayment_range(lenders[0])  # a display choice, so the sheet's
    if delta is not None:
        shown["ranges"] = _client_ranges(shown, lenders[0], delta)
        shown.update(dict.fromkeys(_EXACT_FIELDS))
    return shown


def serialize_quote_sheet_for_client(sheet: QuoteSheet) -> dict:
    result = serialize_quote_sheet(sheet)
    params = parse_params(sheet.input_parameters)
    lenders = [params, *_extra_lenders(params)]
    result["broker_notes"] = None
    result["input_parameters"] = client_input_parameters(sheet.input_parameters)
    result["options"] = [_client_option(o, lenders) for o in result["options"]]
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
