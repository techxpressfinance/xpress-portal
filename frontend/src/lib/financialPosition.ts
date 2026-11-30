// Statement of financial position — the lender's form, row for row.
// Backend mirror: services/contact_profile.py (statement + Excel export).

import type { FinancialItem, FinancialItemKind, FinancialPosition, Ownership, PayFrequency } from '../types';

export const PER_MONTH: Record<PayFrequency, number> = { weekly: 52 / 12, fortnightly: 26 / 12, monthly: 1 };
export const FREQUENCY_LABELS: Record<PayFrequency, string> = { weekly: 'per week', fortnightly: 'per fortnight', monthly: 'per month' };

export const OWNERSHIP_LABELS: Record<Ownership, string> = {
  sole: 'Sole name',
  joint_partner: 'Joint with spouse / partner',
  joint_other: 'Joint (other)',
  company: 'Company',
  trust: 'Trust',
  other: 'Other',
};

/** What each row is, and which fields the editor offers for it. */
export interface KindSpec {
  label: string;
  /** Short label for the add chips. */
  add: string;
  group: 'cash' | 'property' | 'vehicles' | 'other_assets' | 'cards' | 'loans';
  value?: string;          // label of the asset value field, when it has one
  details?: string;        // label of the details field, when it has one
  lender: string;          // label of the institution field
  loan: 'none' | 'optional' | 'always';
  balloon?: boolean;
  card?: boolean;
  ownership?: boolean;
}

export const KINDS: Record<FinancialItemKind, KindSpec> = {
  cash: { label: 'Cash and bank', add: 'Cash / bank', group: 'cash', value: 'Balance', lender: 'Bank', loan: 'none' },
  property: { label: 'Property', add: 'Property', group: 'property', value: 'Property value', details: 'Property address', lender: 'Lender', loan: 'optional', ownership: true },
  credit_card: { label: 'Credit card', add: 'Credit card', group: 'cards', lender: 'Bank', loan: 'always', card: true },
  home_contents: { label: 'Home contents', add: 'Home contents', group: 'other_assets', value: 'Est. insured value', lender: 'Insurer', loan: 'none' },
  vehicle: { label: 'Motor vehicle', add: 'Motor vehicle', group: 'vehicles', value: 'Est. value', details: 'Make and model', lender: 'Lender', loan: 'optional', balloon: true, ownership: true },
  super: { label: 'Superannuation', add: 'Super', group: 'other_assets', value: 'Balance', lender: 'Fund', loan: 'none' },
  shares: { label: 'Shares / term deposits', add: 'Shares / term deposit', group: 'other_assets', value: 'Value', details: 'Holdings', lender: 'Held with', loan: 'none' },
  other_asset: { label: 'Other asset', add: 'Other asset', group: 'other_assets', value: 'Value', details: 'What it is', lender: 'Held with', loan: 'none' },
  personal_loan: { label: 'Personal loan', add: 'Personal loan', group: 'loans', details: 'Purpose', lender: 'Lender', loan: 'always' },
  asset_loan: { label: 'Secured car / asset / machinery loan', add: 'Asset loan', group: 'loans', value: 'Asset value', details: 'Make and model of the asset', lender: 'Lender', loan: 'always', balloon: true },
  business_loan: { label: 'Business loan / other liability', add: 'Business loan / other', group: 'loans', details: 'Details (commercial property, unsecured loan…)', lender: 'Lender', loan: 'always' },
};

export const GROUPS: { key: KindSpec['group']; title: string }[] = [
  { key: 'cash', title: 'Cash and bank' },
  { key: 'property', title: 'Property' },
  { key: 'vehicles', title: 'Motor vehicles' },
  { key: 'other_assets', title: 'Other assets' },
  { key: 'cards', title: 'Credit cards' },
  { key: 'loans', title: 'Loans and other liabilities' },
];

/** Order of the add chips — the form's own order, with the home first. */
export const ADD_ORDER: FinancialItemKind[] = [
  'cash', 'property', 'credit_card', 'home_contents', 'vehicle', 'super', 'shares', 'other_asset', 'personal_loan', 'asset_loan', 'business_loan',
];

export function monthly(amount: number | null | undefined, frequency: PayFrequency | null | undefined): number | null {
  if (amount == null) return null;
  return Math.round(amount * PER_MONTH[frequency || 'monthly'] * 100) / 100;
}

export function carriesDebt(item: FinancialItem): boolean {
  const spec = KINDS[item.kind];
  if (spec.loan === 'always') return item.kind !== 'asset_loan' || item.has_loan !== false;
  return spec.loan === 'optional' && !!item.has_loan;
}

/** The debt the statement counts — a credit card at its limit, as lenders assess it. */
export function countedDebt(item: FinancialItem): number | null {
  if (!carriesDebt(item)) return null;
  return (item.kind === 'credit_card' ? item.limit : item.debt) ?? null;
}

export function assetValue(item: FinancialItem): number | null {
  return KINDS[item.kind].value ? item.value ?? null : null;
}

/** Loan to value ratio, as a percentage — properties only. */
export function lvr(item: FinancialItem): number | null {
  if (item.kind !== 'property' || !item.value || !carriesDebt(item) || item.debt == null) return null;
  return Math.round((item.debt / item.value) * 1000) / 10;
}

export function rentalMonthly(item: FinancialItem): number | null {
  return item.kind === 'property' && item.usage === 'investment' ? monthly(item.rental_income, item.rental_frequency) : null;
}

export function itemTitle(item: FinancialItem): string {
  if (item.kind === 'property') return item.usage === 'investment' ? 'Investment property' : 'Home';
  return KINDS[item.kind].label;
}

export function totals(fp: FinancialPosition) {
  const sum = (f: (i: FinancialItem) => number | null) => fp.items.reduce((n, i) => n + (f(i) ?? 0), 0);
  const assets = sum(assetValue);
  const debts = sum(countedDebt);
  return {
    assets,
    debts,
    net: assets - debts,
    repayments: sum((i) => (carriesDebt(i) ? i.repayment ?? null : null)),
    rental: sum(rentalMonthly),
  };
}

const FORM_ORDER: [FinancialItemKind, string | null][] = [
  ['cash', null], ['property', 'owner_occupied'], ['property', 'investment'], ['credit_card', null],
  ['home_contents', null], ['vehicle', null], ['super', null], ['shares', null], ['other_asset', null],
  ['personal_loan', null], ['asset_loan', null], ['business_loan', null],
];

/** Items in the lender form's order, numbered where there are several of a kind. */
export function formRows(fp: FinancialPosition): { item: FinancialItem; label: string }[] {
  const out: { item: FinancialItem; label: string }[] = [];
  for (const [kind, usage] of FORM_ORDER) {
    const matching = fp.items.filter((i) => i.kind === kind && (!usage || (i.usage || 'owner_occupied') === usage));
    matching.forEach((item, n) => out.push({ item, label: itemTitle(item) + (matching.length > 1 ? ` ${n + 1}` : '') }));
  }
  return out;
}

export const money = (n: number | null | undefined): string =>
  n == null ? '—' : `$${Math.round(n).toLocaleString('en-AU')}`;

export const newItemId = (): string =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`).slice(0, 40);

/* ── What they own / what they owe ─────────────────────────────────────────
   A loan on a property or vehicle is entered once, on the asset, and shown
   under "owe" as well — the lender's form has a "Home value" row and a "Home
   mortgage" row, and Sidd's point was that a mortgage typed into Assets left
   Liabilities looking empty. */

/** Kinds that only ever hold an asset or only ever a debt. */
export const OWN_KINDS: FinancialItemKind[] = ['cash', 'property', 'vehicle', 'home_contents', 'super', 'shares', 'other_asset'];
export const OWE_KINDS: FinancialItemKind[] = ['credit_card', 'personal_loan', 'asset_loan', 'business_loan'];

export interface OweLine {
  key: string;
  item: FinancialItem;
  label: string;
  /** True for a loan entered on a property or vehicle. */
  secured: boolean;
}

/** What they owe: their debts, then the loans held on their assets. */
export function oweLines(fp: FinancialPosition): OweLine[] {
  const lines: OweLine[] = fp.items
    .filter((i) => OWE_KINDS.includes(i.kind) && countedDebt(i) != null)
    .map((i) => ({ key: i.id, item: i, label: KINDS[i.kind].label, secured: false }));
  for (const i of fp.items) {
    if ((i.kind === 'property' || i.kind === 'vehicle') && carriesDebt(i)) {
      const label = i.kind === 'vehicle' ? 'Car loan' : i.usage === 'investment' ? 'Mortgage — investment property' : 'Home mortgage';
      lines.push({ key: `${i.id}:loan`, item: i, label, secured: true });
    }
  }
  return lines;
}

/** What they own (an asset-finance loan's asset counts — it's on the form). */
export function ownItems(fp: FinancialPosition): FinancialItem[] {
  return fp.items.filter((i) => OWN_KINDS.includes(i.kind) || (i.kind === 'asset_loan' && i.value != null));
}

const lenderKey = (s: string | null | undefined) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * A standalone loan that looks like the loan already recorded on a property
 * or vehicle (same lender, balance within $500 or 1%) — the classic double
 * entry of a car loan typed both on the car and again as a personal loan.
 */
export function possibleDuplicate(item: FinancialItem, items: FinancialItem[]): FinancialItem | null {
  if (!['personal_loan', 'asset_loan', 'business_loan'].includes(item.kind) || !lenderKey(item.lender) || item.debt == null) return null;
  return items.find((o) => o.id !== item.id
    && (o.kind === 'vehicle' || o.kind === 'property') && carriesDebt(o)
    && lenderKey(o.lender) === lenderKey(item.lender)
    && o.debt != null && Math.abs(o.debt - item.debt!) <= Math.max(500, o.debt * 0.01)) ?? null;
}

export interface StatementRow {
  key: string;
  item: FinancialItem;
  label: string;
  value: number | null;
  debt: number | null;
  lvr: number | null;
  loan: boolean;
}

/** Rows as the lender's form prints them — a secured loan on its own row
 *  straight after its asset. Mirrors statement() in the backend. */
export function statementRows(fp: FinancialPosition): StatementRow[] {
  const out: StatementRow[] = [];
  for (const { item, label } of formRows(fp)) {
    const owes = carriesDebt(item);
    const split = owes && (item.kind === 'property' || item.kind === 'vehicle');
    out.push({ key: item.id, item, label, value: assetValue(item), debt: split ? null : countedDebt(item), lvr: split ? null : lvr(item), loan: !split && owes });
    if (split) {
      const n = label.match(/ (\d+)$/)?.[1];
      const loanLabel = item.kind === 'vehicle' ? `Car loan${n ? ` ${n}` : ''}`
        : item.usage === 'investment' ? `Mortgage — investment property${n ? ` ${n}` : ''}` : `Home mortgage${n ? ` ${n}` : ''}`;
      out.push({ key: `${item.id}:loan`, item, label: loanLabel, value: null, debt: countedDebt(item), lvr: lvr(item), loan: true });
    }
  }
  return out;
}
