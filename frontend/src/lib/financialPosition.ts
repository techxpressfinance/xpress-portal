// Statement of financial position — what the person owns and owes.
// Backend mirror: services/contact_profile.py (assets_liabilities + Excel export).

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

/** What they owe, in the statement's order: mortgages, vehicle and asset
 *  finance, cards, personal loans, then business and other debts. A loan held
 *  on a property or vehicle shows here by itself. */
export function oweLines(fp: FinancialPosition): OweLine[] {
  const rank = (i: FinancialItem) => ({ property: 0, vehicle: 1, asset_loan: 1, credit_card: 2, personal_loan: 3 } as Partial<Record<FinancialItemKind, number>>)[i.kind] ?? 4;
  return [...fp.items]
    .filter((i) => (OWE_KINDS.includes(i.kind) && countedDebt(i) != null) || ((i.kind === 'property' || i.kind === 'vehicle') && carriesDebt(i)))
    .sort((a, b) => rank(a) - rank(b) || Number(a.usage === 'investment') - Number(b.usage === 'investment'))
    .map((i) => {
      if (i.kind !== 'property' && i.kind !== 'vehicle') return { key: i.id, item: i, label: KINDS[i.kind].label, secured: false };
      const label = i.kind === 'vehicle' ? 'Car loan' : i.usage === 'investment' ? 'Mortgage — investment property' : 'Home mortgage';
      return { key: `${i.id}:loan`, item: i, label, secured: true };
    });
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

/* ── Statement of assets & liabilities ─────────────────────────────────────
   The lender's two-column layout: assets on the left, liabilities on the
   right, a total under each and the net position as the closing line. Every
   heading prints even when nothing sits under it ("Nil"), as on the paper
   form, so a lender can see nothing was left out. Backend mirror:
   assets_liabilities() in services/contact_profile.py (the Excel export). */

export interface SheetLine {
  key: string;
  label: string;
  detail: string;
  amount: number | null;
}

export interface SheetGroup {
  title: string;
  lines: SheetLine[];
}

export interface AssetsLiabilities {
  assets: SheetGroup[];
  liabilities: SheetGroup[];
  totals: { assets: number; liabilities: number; net: number };
}

const join = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ');

function ownershipText(item: FinancialItem): string | null {
  return [item.ownership ? OWNERSHIP_LABELS[item.ownership] : null, item.owners].filter(Boolean).join(': ') || null;
}

/** Lender, repayment, rate, term and balloon of a loan, as one line. */
export function loanSummary(item: FinancialItem, withLender = true): string {
  return join(
    withLender && item.lender,
    item.repayment != null && `${money(item.repayment)}/mth`,
    item.interest_rate != null && `${item.interest_rate}% p.a.`,
    item.term_years != null && `${item.term_years} yr term`,
    item.start_month && `since ${item.start_month.slice(5, 7)}/${item.start_month.slice(0, 4)}`,
    !!item.balloon && `balloon ${money(item.balloon)}`,
  );
}

const byHomeFirst = (a: FinancialItem, b: FinancialItem) =>
  Number(a.usage === 'investment') - Number(b.usage === 'investment');

function assetLine(item: FinancialItem): SheetLine {
  const rent = rentalMonthly(item);
  const base = { key: item.id, amount: assetValue(item) };
  switch (item.kind) {
    case 'cash':
      return { ...base, label: item.lender || 'Bank account', detail: join(item.details, item.notes) };
    case 'property':
      return {
        ...base,
        label: item.details || itemTitle(item),
        detail: join(item.details && itemTitle(item), ownershipText(item), rent != null && `rent ${money(rent)}/mth`, item.notes),
      };
    case 'vehicle':
      return { ...base, label: item.details || 'Motor vehicle', detail: join(ownershipText(item), item.notes) };
    case 'home_contents':
      return { ...base, label: 'Home contents', detail: join('est. insured value', item.lender, item.notes) };
    case 'super':
      return { ...base, label: item.lender || 'Superannuation', detail: join(item.notes) };
    case 'asset_loan':
      return { ...base, label: item.details || 'Financed asset', detail: join(`under finance${item.lender ? ` with ${item.lender}` : ''}`, item.notes) };
    default: // shares, other_asset
      return { ...base, label: item.details || KINDS[item.kind].label, detail: join(item.lender, item.notes) };
  }
}

function liabilityLine(item: FinancialItem): SheetLine {
  const base = { key: `${item.id}:debt`, amount: countedDebt(item) };
  switch (item.kind) {
    case 'property': {
      const ratio = lvr(item);
      return {
        ...base,
        label: item.lender || 'Mortgage',
        detail: join(`secured on ${item.details || itemTitle(item).toLowerCase()}`, loanSummary(item, false), ratio != null && `LVR ${ratio}%`),
      };
    }
    case 'vehicle':
      return { ...base, label: item.lender || 'Car loan', detail: join(`secured on ${item.details || 'the vehicle'}`, loanSummary(item, false)) };
    case 'credit_card':
      return {
        ...base,
        label: item.lender || 'Credit card',
        detail: join('counted at its limit', item.debt != null && `${money(item.debt)} owing`, item.repayment != null && `${money(item.repayment)}/mth`, item.notes),
      };
    default: // personal_loan, asset_loan, business_loan
      return { ...base, label: item.lender || KINDS[item.kind].label, detail: join(item.details, loanSummary(item, false), item.notes) };
  }
}

const ASSET_GROUPS: [string, (i: FinancialItem) => boolean][] = [
  ['Cash at bank', (i) => i.kind === 'cash'],
  ['Real estate', (i) => i.kind === 'property'],
  ['Motor vehicles', (i) => i.kind === 'vehicle'],
  ['Furniture & fittings', (i) => i.kind === 'home_contents'],
  ['Shares & investments', (i) => i.kind === 'shares'],
  ['Superannuation', (i) => i.kind === 'super'],
  ['Other assets', (i) => i.kind === 'other_asset' || (i.kind === 'asset_loan' && i.value != null)],
];

const LIABILITY_GROUPS: [string, (i: FinancialItem) => boolean][] = [
  ['Mortgages', (i) => i.kind === 'property'],
  ['Vehicle & equipment finance', (i) => i.kind === 'vehicle' || i.kind === 'asset_loan'],
  ['Credit cards', (i) => i.kind === 'credit_card'],
  ['Personal loans', (i) => i.kind === 'personal_loan'],
  ['Business loans & other liabilities', (i) => i.kind === 'business_loan'],
];

export function assetsLiabilities(fp: FinancialPosition): AssetsLiabilities {
  const items = [...fp.items].sort(byHomeFirst);
  const assets = ASSET_GROUPS.map(([title, match]) => ({
    title,
    lines: items.filter((i) => match(i) && assetValue(i) != null).map(assetLine),
  }));
  const liabilities = LIABILITY_GROUPS.map(([title, match]) => ({
    title,
    lines: items.filter((i) => match(i) && countedDebt(i) != null).map(liabilityLine),
  }));
  const t = totals(fp);
  return { assets, liabilities, totals: { assets: t.assets, liabilities: t.debts, net: t.net } };
}

/** Monthly figures printed beside the statement — never part of the net
 *  position, which is balances only. */
export interface MonthlySummary {
  repayments: number;
  rental: number;
  living: number | null;
  rent: number | null;
}

export function monthlySummary(
  fp: FinancialPosition,
  extra?: { expenses?: Record<string, number> | null; rentAmount?: number | null; rentFrequency?: PayFrequency | null },
): MonthlySummary {
  const t = totals(fp);
  const living = extra?.expenses ? Object.values(extra.expenses).reduce((n, v) => n + (v || 0), 0) : 0;
  return {
    repayments: t.repayments,
    rental: t.rental,
    living: living > 0 ? living : null,
    rent: monthly(extra?.rentAmount, extra?.rentFrequency),
  };
}
