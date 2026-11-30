// Lenders want three years of history — addresses (and, for people,
// employment) — or everything since the start if that is more recent. A
// history short of that can be closed off with a note saying why. Months are
// "YYYY-MM" strings throughout; they compare correctly as strings.

export const HISTORY_YEARS = 3;

export interface Period {
  from_month: string | null;
  to_month: string | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function currentMonth(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

/** Whole months from `a` to `b` (positive when b is later). */
export function monthsBetween(a: string, b: string): number {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return (by - ay) * 12 + (bm - am);
}

/** "2025-06" → "Jun 2025". */
export function formatMonth(month: string | null | undefined): string {
  if (!month) return '';
  const [y, m] = month.split('-').map(Number);
  return MONTHS[m - 1] ? `${MONTHS[m - 1]} ${y}` : month;
}

/** "1 yr 5 mo", "2 yrs", "8 mo". */
export function formatSpan(months: number): string {
  if (months <= 0) return 'under a month';
  const y = Math.floor(months / 12);
  const r = months % 12;
  return [y ? `${y} yr${y === 1 ? '' : 's'}` : '', r ? `${r} mo` : ''].filter(Boolean).join(' ');
}

/** "Jun 2024 – now (1 yr 5 mo)". */
export function describePeriod(p: Period, now = currentMonth()): string {
  if (!p.from_month) return p.to_month ? `Until ${formatMonth(p.to_month)} · start not recorded` : 'Start not recorded';
  const end = p.to_month ?? now;
  const span = formatSpan(monthsBetween(p.from_month, end) + 1);
  return `${formatMonth(p.from_month)} – ${p.to_month ? formatMonth(p.to_month) : 'now'} (${span})`;
}

/**
 * How far back the history must reach: three years ago, or the start date
 * (e.g. when the ABN became active) when that is more recent.
 */
export function requiredFrom(startedOn?: string | null, now = currentMonth()): { month: string; limitedByStart: boolean } {
  const threeYearsAgo = addMonths(now, -HISTORY_YEARS * 12 + 1);
  const start = startedOn ? startedOn.slice(0, 7) : null;
  if (start && /^\d{4}-\d{2}$/.test(start) && start > threeYearsAgo) return { month: start, limitedByStart: true };
  return { month: threeYearsAgo, limitedByStart: false };
}

/**
 * The month the history covers back to without a gap, starting from the
 * current period. Null when there is no current period with a start month.
 */
export function coveredFrom(periods: Period[], now = currentMonth()): string | null {
  const dated = periods.filter((p): p is Period & { from_month: string } => !!p.from_month);
  if (!dated.some((p) => !p.to_month)) return null;
  let covered = addMonths(now, 1); // nothing covered yet
  for (let changed = true; changed;) {
    changed = false;
    for (const p of dated) {
      const end = p.to_month ?? now;
      // Touches or overlaps what is covered so far, and reaches further back.
      if (end >= addMonths(covered, -1) && p.from_month < covered) {
        covered = p.from_month;
        changed = true;
      }
    }
  }
  return covered > now ? null : covered;
}

export interface HistoryStatus {
  required: string;
  limitedByStart: boolean;
  covered: string | null;
  /** Reaches back far enough on its own. */
  complete: boolean;
  /** Short, but a note explains why — treated as done. */
  closedByNote: boolean;
  /** Months still missing (0 when complete). */
  missingMonths: number;
}

export function historyStatus(periods: Period[], startedOn: string | null | undefined, note: string | null | undefined, now = currentMonth()): HistoryStatus {
  const { month: required, limitedByStart } = requiredFrom(startedOn, now);
  const covered = coveredFrom(periods, now);
  const complete = !!covered && covered <= required;
  const missingMonths = complete ? 0 : monthsBetween(required, covered ?? addMonths(now, 1));
  return { required, limitedByStart, covered, complete, closedByNote: !complete && !!(note || '').trim(), missingMonths };
}
