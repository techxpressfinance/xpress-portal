// The client's copy of a quote can show repayments as a range (exact ± $X a
// month, the desk's "Repayment display range"). Everything that follows from
// the repayment — weekly, interest rate, total interest — is worked out at both
// ends too: an exact figure beside a range would give the exact repayment away.
// The client's own requests get the ranges from the server, without the exact
// figures (_client_ranges in backend/app/services/quote_display.py — keep the two
// in step); this is for what staff preview, download and send.
import type { FigureRange as Range, QuoteOption, QuoteRanges } from '../types';

export type { FigureRange as Range, QuoteRanges } from '../types';

const NO_RANGES: QuoteRanges = { monthly: null, weekly: null, total_interest: null, rate: null };

const fmt2 = (n: number) => Math.round(n * 100) / 100;

/** The ±$ to show, or null for exact figures (blank and 0 both mean exact). */
export const rangeDeltaOf = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Payment in advance on `principal` at a monthly rate, leaving `balloon` owing. */
function paymentAt(monthlyRate: number, months: number, principal: number, balloon: number): number {
  if (monthlyRate === 0) return (principal - balloon) / months;
  const growth = Math.pow(1 + monthlyRate, months);
  return (monthlyRate * (principal * growth - balloon)) / ((growth - 1) * (1 + monthlyRate));
}

/** The monthly rate a payment works out to, never below 0%. */
function rateAt(payment: number, months: number, principal: number, balloon: number): number {
  if (payment <= paymentAt(0, months, principal, balloon)) return 0;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (paymentAt(mid, months, principal, balloon) < payment) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function quoteRanges(
  opt: QuoteOption,
  delta: number | null,
  /** The exact rate shown for the option (percent); null when there isn't one. */
  exactRate: number | null,
  { brokerageFinanced, balloonGstPercent }: {
    brokerageFinanced: boolean;
    /** GST carried in the stored balloon (leases only), which the rate excludes. */
    balloonGstPercent: number;
  },
): QuoteRanges {
  const exact = opt.repayment_monthly;
  if (delta == null || exact == null) return NO_RANGES;

  const months = opt.loan_term_months ?? 0;
  const monthly = { lo: fmt2(Math.max(0, exact - delta)), hi: fmt2(exact + delta) };
  const weekly = { lo: fmt2(monthly.lo * 12 / 52), hi: fmt2(monthly.hi * 12 / 52) };

  const total_interest = opt.total_interest != null && months > 0
    ? {
        lo: fmt2(Math.max(0, opt.total_interest - (exact - monthly.lo) * months)),
        hi: fmt2(opt.total_interest + (monthly.hi - exact) * months),
      }
    : null;

  // The rate is on the rental alone, before account fee, stamp duty and GST.
  // Take the rental the exact rate implies, and move it in proportion.
  let rate: Range | null = null;
  const principal = (opt.loan_amount ?? 0) - (brokerageFinanced ? (opt.brokerage ?? 0) : 0);
  const balloon = (opt.balloon_residual ?? 0) / (1 + balloonGstPercent / 100);
  const charged = exact - (opt.monthly_account_fee ?? 0);
  if (exactRate != null && months > 0 && principal > 0 && charged > 0) {
    const rental = paymentAt(exactRate / 1200, months, principal, balloon);
    const share = rental / charged;
    const at = (repayment: number) =>
      fmt2(rateAt(rental + (repayment - exact) * share, months, principal, balloon) * 1200);
    rate = { lo: at(monthly.lo), hi: at(monthly.hi) };
  }

  return { monthly, weekly, total_interest, rate };
}
