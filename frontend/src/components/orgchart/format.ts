import type { ExposureBucket, ExposureGroup, ExposureLoan } from '../../types';

export function recordHref(type: 'contact' | 'organization' | null, id: string | null): string | null {
  if (!type || !id) return null;
  return type === 'organization' ? `/admin/companies/${id}` : `/admin/contacts/${id}`;
}

export const money = (n: number | null | undefined) =>
  n == null ? '—' : n.toLocaleString('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 });

export const BUCKET_LABEL: Record<ExposureBucket, string> = { active: 'Active', pipeline: 'In progress', closed: 'Closed' };

export interface ExposureFilter {
  buckets: ExposureBucket[];
  /** Also loans they're only a director / co-applicant on (not guaranteeing). */
  includeParty: boolean;
}

export const DEFAULT_FILTER: ExposureFilter = { buckets: ['active', 'pipeline'], includeParty: false };

export const loanShown = (loan: ExposureLoan, f: ExposureFilter) =>
  f.buckets.includes(loan.bucket) && (loan.guaranteed || f.includeParty);

/** Active guaranteed amount — the figure the totals add up. */
export const activeGuaranteed = (loans: ExposureLoan[]) =>
  loans.reduce((sum, l) => sum + (l.guaranteed && l.bucket === 'active' ? l.amount ?? 0 : 0), 0);

export const filterGroups = (groups: ExposureGroup[], f: ExposureFilter) =>
  groups.map((g) => ({ ...g, loans: g.loans.filter((l) => loanShown(l, f)) }));
