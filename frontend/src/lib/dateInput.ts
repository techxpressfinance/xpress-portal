/**
 * Reading dates people type or paste. Dates are Australian: day before month,
 * never US order. Values travel as ISO strings — `yyyy-MM-dd` for a date,
 * `yyyy-MM` for a month — and are shown as `DD/MM/YYYY` / `MM/YYYY`.
 *
 * Accepted (case-insensitive, surrounding text like weekdays and ordinals ignored):
 *   21/12/2026 · 21-12-2026 · 21.12.2026 · 21 12 2026 · 21/12/26
 *   2026-12-21 · 2026/12/21 · 2026-12-21T09:30:00Z (an ISO timestamp)
 *   21 Dec 2026 · 21 December 2026 · Mon, 21st Dec 2026 · 21-Dec-26
 *   Dec 21, 2026 · December 21 2026
 *   21122026 (DDMMYYYY) · 20261221 (YYYYMMDD)
 */

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** "Dec", "dec.", "December", "Sept" → 12 / 9; anything shorter than three letters is no month. */
function monthFromName(word: string): number | null {
  const w = word.toLowerCase().replace(/\.$/, '');
  if (w.length < 3) return null;
  const i = MONTH_NAMES.findIndex((name) => name.startsWith(w));
  return i === -1 ? null : i + 1;
}

/** Two-digit years: up to five years ahead is this century, the rest the last. */
function fullYear(y: string): number {
  if (y.length === 4) return Number(y);
  const yy = Number(y);
  const pivot = (new Date().getFullYear() + 5) % 100;
  return yy <= pivot ? 2000 + yy : 1900 + yy;
}

const pad = (n: number) => String(n).padStart(2, '0');

function isoDate(year: number, month: number, day: number): string | null {
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null; // 31/02 etc.
  return `${year}-${pad(month)}-${pad(day)}`;
}

function clean(text: string): string {
  return text
    .trim()
    .replace(/^[("'\s]+|[)"'.,;\s]+$/g, '')
    // Weekday names ("Mon,", "Monday") and ordinal suffixes ("21st").
    .replace(/\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(day|sday|nesday|rsday|urday)?\b,?/gi, ' ')
    .replace(/(\d)(st|nd|rd|th)\b/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The ISO date (`yyyy-MM-dd`) a typed or pasted text names, or null. */
export function parseDateText(text: string): string | null {
  if (!text) return null;
  const s = clean(text);
  if (!s) return null;
  let m: RegExpMatchArray | null;

  // ISO, alone or as the start of a timestamp.
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/))) {
    return isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  // Day first: 21/12/2026, 21-12-26, 21.12.2026, 21 12 2026
  if ((m = s.match(/^(\d{1,2})\s*[-/.\s]\s*(\d{1,2})\s*[-/.\s]\s*(\d{4}|\d{2})$/))) {
    return isoDate(fullYear(m[3]), Number(m[2]), Number(m[1]));
  }
  // Eight digits: DDMMYYYY, else YYYYMMDD.
  if ((m = s.match(/^(\d{8})$/))) {
    const t = m[1];
    return isoDate(Number(t.slice(4)), Number(t.slice(2, 4)), Number(t.slice(0, 2)))
      ?? isoDate(Number(t.slice(0, 4)), Number(t.slice(4, 6)), Number(t.slice(6)));
  }
  // 21 Dec 2026, 21-Dec-26, 21 December, 2026
  if ((m = s.match(/^(\d{1,2})[\s\-/.]*([a-z]+)\.?[\s\-/.,]*(\d{4}|\d{2})$/i))) {
    const month = monthFromName(m[2]);
    return month ? isoDate(fullYear(m[3]), month, Number(m[1])) : null;
  }
  // Dec 21, 2026 / December 21 2026
  if ((m = s.match(/^([a-z]+)\.?\s*(\d{1,2}),?\s*(\d{4})$/i))) {
    const month = monthFromName(m[1]);
    return month ? isoDate(Number(m[3]), month, Number(m[2])) : null;
  }
  return null;
}

/** The ISO month (`yyyy-MM`) a typed or pasted text names, or null. A full
 *  date counts as its month. */
export function parseMonthText(text: string): string | null {
  if (!text) return null;
  const s = clean(text);
  if (!s) return null;
  let m: RegExpMatchArray | null;
  const ok = (year: number, month: number) =>
    year >= 1000 && year <= 9999 && month >= 1 && month <= 12 ? `${year}-${pad(month)}` : null;

  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})$/))) return ok(Number(m[1]), Number(m[2]));
  if ((m = s.match(/^(\d{1,2})\s*[-/.\s]\s*(\d{4}|\d{2})$/))) return ok(fullYear(m[2]), Number(m[1]));
  if ((m = s.match(/^([a-z]+)\.?[\s\-/.,']*(\d{4}|\d{2})$/i))) {
    const month = monthFromName(m[1]);
    return month ? ok(fullYear(m[2]), month) : null;
  }
  const date = parseDateText(s);
  return date ? date.slice(0, 7) : null;
}

/** `yyyy-MM-dd` → `DD/MM/YYYY` (blank for anything else). */
export function displayDate(iso: string | null | undefined): string {
  const m = (iso ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

/** `yyyy-MM` → `MM/YYYY` (blank for anything else). */
export function displayMonth(iso: string | null | undefined): string {
  const m = (iso ?? '').match(/^(\d{4})-(\d{2})/);
  return m ? `${m[2]}/${m[1]}` : '';
}

/**
 * Typing help: add the slash after a two-digit day and month (21 → 21/,
 * 21/12 → 21/12/), and swallow a slash typed straight after one we added.
 * Only while adding text, so deleting is never fought. One-digit days and
 * months type as normal: 1/3/2026.
 */
export function autoSlash(next: string, prev: string, kind: 'date' | 'month'): string {
  if (next.length <= prev.length) return next;
  if (next.endsWith('//')) return next.slice(0, -1);
  const done = kind === 'date' ? /^(\d{2}|\d{1,2}\/\d{2})$/ : /^\d{2}$/;
  return done.test(next) ? `${next}/` : next;
}
