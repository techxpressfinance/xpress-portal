import { useState, useEffect, useMemo, type ReactNode, type SetStateAction } from 'react';
import { useAutosave } from '../lib/useAutosave';
import { Button, Card } from './ui';
import SheetEditorHeader from './SheetEditorHeader';
import QuoteSheetComparison from './QuoteSheetComparison';
import type { Lender, QuoteLenderInputs, QuoteOption, QuoteSheet, QuoteSheetType, QuoteInputParameters } from '../types';
import LenderCombobox from './LenderCombobox';
import api from '../api/client';
import { feeTotals, isBrokerageFinanced } from '../lib/feeOptions';
import FeeOptionToggles, { BrokerageFinancedToggle, FeesFinancedSummary } from './FeeOptionToggles';
import { useToast } from './Toast';
import { downloadQuoteSheetPdf } from '../lib/pdfExport';
import { getErrorMessage } from '../lib/utils';
import {
  MAX_QUOTE_LENDERS,
  addLender,
  lenderCount,
  lenderInputs,
  lenderLabel,
  removeLender,
  withLenderInputs,
} from '../lib/quoteLenders';
import {
  MAX_TERM_MONTHS,
  MIN_TERM_MONTHS,
  STANDARD_TERM_MONTHS,
  migrateQuoteParams,
  sortTerms,
  standardResidualPercent,
  termLabel,
  termLabelShort,
} from '../lib/quoteTerms';

// The off-screen node html2pdf captures. Distinct from the `quote-sheet-pdf-<id>`
// ids the list views use, so an editor preview can never collide with one of those.
const PDF_PREVIEW_ID = 'quote-sheet-pdf-editor-preview';

const DEFAULT_BALLOON_PERCENTAGES: Record<string, number> = Object.fromEntries(
  STANDARD_TERM_MONTHS.map(m => [String(m), 0]),
);

// All terms (in months) this sheet quotes: the standard set plus any custom
// terms the broker added (e.g. 18 months).
function termsOf(inputs: QuoteInputParameters): number[] {
  const custom = (inputs.custom_term_months ?? []).filter(m => !STANDARD_TERM_MONTHS.includes(m));
  return sortTerms([...STANDARD_TERM_MONTHS, ...new Set(custom)]);
}

type BalloonEntry = { percent: number; amount: number | null };

// Every balloon a term quotes: the first lives in the per-term maps (as it
// always has), any others in `extra_balloons`.
function balloonsOf(inputs: QuoteInputParameters, months: number): BalloonEntry[] {
  const key = String(months);
  return [
    { percent: inputs.balloon_percentages[key] ?? 0, amount: inputs.balloon_amounts?.[key] ?? null },
    ...(inputs.extra_balloons?.[key] ?? []),
  ];
}

// How many extra balloon rows the sheet carries (beyond the first).
function extraBalloonRows(inputs: QuoteInputParameters): number {
  return Math.max(0, ...Object.values(inputs.extra_balloons ?? {}).map(list => list.length));
}

const DEFAULT_INPUTS: QuoteInputParameters = {
  facility_type: 'chattel',
  payment_type: 'advance',
  asset_price: 0,
  asset_description: 'Motor Vehicle',
  deposit_percent: 0,
  deposit_amount: null,
  establishment_fee: 0,
  ppsr_fee: 0,
  origination_fee: 0,
  vir_fee: 0,
  brokerage_percent: 0,
  brokerage_amount: null,
  gst_on_brokerage: false,
  balloon_on_total_price: true,
  interest_rate: 0,
  gst_percent: 10,
  balloon_percentages: { ...DEFAULT_BALLOON_PERCENTAGES },
  balloon_amounts: {},
  monthly_account_fee: 0,
  non_taxable_charges: 0,
  luxury_car_tax: 0,
  fees_financed: true,
  custom_term_months: [],
  selected_terms: [...STANDARD_TERM_MONTHS],
  show_interest_rate: false,
  show_total_interest: true,
  show_weekly: true,
  show_preferred_option: false,
  preferred_term: 60,
  preferred_balloon: false,
  terms_in_months: true,
};

// ── PMT — Excel-compatible (supports type=0 arrears & type=1 advance) ─
function pmt(rate: number, nper: number, pv: number, fv = 0, type: 0 | 1 = 0): number {
  if (rate === 0) return -(pv + fv) / nper;
  const pvif = Math.pow(1 + rate, nper);
  let payment = -(rate * (pv * pvif + fv)) / (pvif - 1);
  if (type === 1) payment /= (1 + rate);
  return payment;
}

const fmt2 = (n: number) => Math.round(n * 100) / 100;

// ── Money formatting helpers (thousands separators in text inputs) ───
const formatMoney = (v: number | string | null): string => {
  if (v === '' || v == null) return '';
  const n = typeof v === 'number' ? v : parseFloat(v);
  return isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '';
};
// Insert thousands separators into a raw "digits[.digits]" string, keeping a
// trailing decimal point the user may still be mid-typing (e.g. "1234.").
const commaize = (raw: string): string => {
  const [intPart, ...rest] = raw.split('.');
  const withCommas = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return rest.length ? `${withCommas}.${rest.join('')}` : withCommas;
};
const moneyToNum = (s: string): number | null => {
  if (s === '') return null;
  const n = parseFloat(s.replace(/,/g, ''));
  return isFinite(n) ? n : null;
};

// ── RATE — Excel-compatible Newton-Raphson solver ────────────────────
// Excel B46: RATE(nper, pmt, pv, fv, type, guess) * 12
function rateNR(nper: number, pmt: number, pv: number, fv = 0, type: 0 | 1 = 0, guess = 0.01): number {
  let r = guess;
  for (let i = 0; i < 300; i++) {
    const f = Math.pow(1 + r, nper);
    const df = nper * Math.pow(1 + r, nper - 1);
    const yr = type === 0
      ? pv * f + pmt * (f - 1) / r + fv
      : pv * f + pmt * (1 + r) * (f - 1) / r + fv;
    const yr_d = type === 0
      ? pv * df + pmt * (r * df - (f - 1)) / (r * r)
      : pv * df + pmt * ((1 + r) * (r * df - (f - 1)) / (r * r) + (f - 1) / r);
    const rNew = r - yr / yr_d;
    if (Math.abs(rNew - r) < 1e-10) return rNew;
    r = rNew;
  }
  return r;
}

// ── ITC Benefit (lease only, from Excel formula page B1-B3) ──────────
function calcItcBenefit(inputs: QuoteInputParameters): number {
  if (inputs.facility_type !== 'lease') return 0;
  const purchasePrice = inputs.asset_price;
  const desc = inputs.asset_description.toLowerCase();
  const nonTax = inputs.non_taxable_charges;
  const lct = inputs.luxury_car_tax;
  const LCT_CAP = 5182.64; // ATO luxury car limit

  if (desc.includes('car')) {
    const raw = (purchasePrice - nonTax - lct) / 11;
    return raw > LCT_CAP ? LCT_CAP : raw;
  } else if (desc.includes('vehicle')) {
    return (purchasePrice - nonTax - lct) / 11;
  }
  // Equipment / other
  return purchasePrice / 11;
}

// ── Stamp duty rate (from Excel formula page B22) ────────────────────
function stampDutyRate(inputs: QuoteInputParameters): number {
  if (inputs.facility_type === 'chattel') return 0;
  if (inputs.facility_type === 'hp') return 0.0075 * 1.1; // 0.75% × GST
  return 0.0075; // lease: 0.75% (no GST multiplier)
}

// ── Derive all calculated values from inputs ─────────────────────────
function computeFromInputs(inputs: QuoteInputParameters) {
  const deposit = inputs.deposit_amount != null ? inputs.deposit_amount : inputs.asset_price * (inputs.deposit_percent / 100);
  const amountBorrowed = inputs.asset_price - deposit;
  // Each fee is financed in or paid up front on its own (lib/feeOptions.ts).
  const fees = feeTotals(inputs);
  const totalFees = fees.total;
  const netAmount = amountBorrowed + fees.financed;

  // Brokerage: dollar override or calculate from %
  const brokerageBase = inputs.brokerage_amount != null ? inputs.brokerage_amount : amountBorrowed * (inputs.brokerage_percent / 100);
  const brokerageWithGst = brokerageBase * (1 + inputs.gst_percent / 100);
  const brokerage = inputs.gst_on_brokerage ? brokerageWithGst : brokerageBase;

  // ITC benefit (lease only) — deducted from purchase price
  const itcBenefit = calcItcBenefit(inputs);

  // Amount financed: Excel C28 = C24 + C25 + C27
  // C24 = purchasePrice(with fees) - ITC - deposit, C25 = brokerage, C27 = admin fee (0 when fees already in C11)
  const subTotal = netAmount - itcBenefit;
  const brokerageFinanced = isBrokerageFinanced(inputs);
  const amountFinanced = subTotal + (brokerageFinanced ? brokerage : 0);

  // Balloon base: total price or amount financed
  const balloonBase = inputs.balloon_on_total_price ? inputs.asset_price : amountFinanced;

  return {
    deposit, amountBorrowed, netAmount, brokerage, brokerageBase, brokerageFinanced, amountFinanced, balloonBase,
    totalFees, financedFees: fees.financed, upfrontFees: fees.upfront, itcBenefit, subTotal,
  };
}

type Scenario = {
  termMonths: number;
  hasBalloon: boolean;
  /** Position among the term's balloon scenarios (0 = first); -1 without one. */
  balloonIndex: number;
  balloon: number;          // net balloon
  balloonGst: number;       // GST on balloon (lease only)
  balloonTotal: number;     // net + GST
  balloonPercent: number;
  netRental: number;        // base PMT payment
  stampDuty: number;        // HP/Lease
  gst: number;              // GST on rental (Lease only)
  monthlyRepayment: number; // net + stamp + GST + account fee
  weeklyRepayment: number;
  fortnightlyRepayment: number;
  /** The monthly repayment the formula gives, before any lender correction. */
  calculatedMonthly: number;
  totalInterest: number;
  totalAnnual: number;
  totalOverTerm: number;
  clientInterest: number | null; // All Up Interest Rate (advance only)
};

function generateScenarios(inputs: QuoteInputParameters): Scenario[] {
  const { amountFinanced, amountBorrowed, balloonBase, subTotal: financedSubTotal } = computeFromInputs(inputs);
  const rate = inputs.interest_rate / 100;
  const monthlyRate = rate / 12;
  const isAdvance = inputs.payment_type === 'advance';
  const sdRate = stampDutyRate(inputs);
  const isLease = inputs.facility_type === 'lease';
  const gstRate = isLease ? inputs.gst_percent / 100 : 0;
  const correction = inputs.lender_correction ?? 0;

  // Rental → stamp duty (HP/Lease — Excel B41) → GST (Lease only — Excel B43)
  // → plus the monthly account fee.
  const monthlyFromRental = (netRental: number) => {
    const stampDuty = fmt2(netRental * sdRate);
    const rentalSubTotal = netRental + stampDuty;
    const gst = fmt2(rentalSubTotal * gstRate);
    return { stampDuty, gst, monthly: fmt2(fmt2(rentalSubTotal + gst) + inputs.monthly_account_fee) };
  };

  const scenarios: Scenario[] = [];

  for (const months of termsOf(inputs)) {
    // `entry` null = the no-balloon variant.
    const buildScenario = (entry: BalloonEntry | null, balloonIndex: number): Scenario | null => {
      // Balloon: dollar override or calculate from %
      const balloonNet = entry == null
        ? 0
        : entry.amount != null ? entry.amount : fmt2(balloonBase * (entry.percent / 100));
      if (entry != null && balloonNet <= 0) return null;
      const balloon = balloonNet;
      const bGst = isLease ? fmt2(balloonNet * (inputs.gst_percent / 100)) : 0;
      const bTotal = fmt2(balloonNet + bGst);
      const pct = entry?.percent ?? 0;
      const useBalloon = entry != null;

      // PMT calculation — matches Excel formula page B36/B37
      let netRental: number;
      if (isAdvance) {
        // Excel B36: PMT(rate/12, months, -amountFinanced, balloon, 1)
        netRental = -pmt(monthlyRate, months, amountFinanced, -balloon, 1);
      } else {
        // Excel B37: PMT(POWER(1+rate/12, 1)-1, months-1, -amountFinanced*(1+rate/12), balloon, 1)
        const periodRate = Math.pow(1 + monthlyRate, 1) - 1; // same as monthlyRate for monthly
        netRental = -pmt(periodRate, months - 1, amountFinanced * (1 + monthlyRate), -balloon, 1);
      }
      netRental = fmt2(netRental);
      const calculatedMonthly = monthlyFromRental(netRental).monthly;

      // The lender's system can land a few dollars either side of the formula.
      // The correction moves the repayment itself; the rental behind it is
      // worked back (as lender pricing does for a typed repayment) so the
      // breakdown, interest and all-up rate all describe the corrected figure.
      const corrected = correction !== 0 ? Math.max(0, fmt2(calculatedMonthly + correction)) : null;
      if (corrected != null) {
        netRental = Math.max(0, fmt2((corrected - inputs.monthly_account_fee) / (1 + gstRate) / (1 + sdRate)));
      }

      // Client Interest (All Up Interest Rate) — Excel B46
      // RATE(nper, netRental, -financedSubTotal, balloon, 1) * 12
      // Advance only; arrears is "Unable to calculate" in source sheet
      const clientInterest = isAdvance && financedSubTotal > 0 && netRental > 0
        ? rateNR(months, netRental, -financedSubTotal, balloon, 1) * 12
        : null;

      const { stampDuty: sd, gst: rentalGst, monthly: builtUp } = monthlyFromRental(netRental);
      const monthlyRepayment = corrected ?? builtUp;

      const weeklyRepayment = fmt2(monthlyRepayment * 12 / 52);
      const fortnightlyRepayment = fmt2(monthlyRepayment * 12 / 26);
      const totalAnnual = fmt2(monthlyRepayment * 12);
      const totalOverTerm = fmt2(monthlyRepayment * months + balloon);
      const totalInterest = fmt2(totalOverTerm - amountBorrowed);

      return {
        termMonths: months,
        hasBalloon: useBalloon,
        balloonIndex,
        balloon,
        balloonGst: bGst,
        balloonTotal: bTotal,
        balloonPercent: pct,
        netRental,
        stampDuty: sd,
        gst: rentalGst,
        monthlyRepayment,
        weeklyRepayment,
        fortnightlyRepayment,
        calculatedMonthly,
        totalInterest,
        totalAnnual,
        totalOverTerm,
        clientInterest,
      };
    };

    // No balloon variant
    const noBalloon = buildScenario(null, -1);
    if (noBalloon) scenarios.push(noBalloon);

    // One variant per balloon entered for the term (only those with a balloon
    // % > 0 or a $ override set).
    let balloonIndex = 0;
    for (const entry of balloonsOf(inputs, months)) {
      const withBalloon = buildScenario(entry, balloonIndex);
      if (!withBalloon) continue;
      scenarios.push(withBalloon);
      balloonIndex += 1;
    }
  }

  return scenarios;
}

/** Every lender's scenarios, in the order the lenders sit on the sheet. */
type LenderScenarios = { index: number; inputs: QuoteInputParameters; scenarios: Scenario[] };

function scenariosByLender(sheet: QuoteInputParameters): LenderScenarios[] {
  return Array.from({ length: lenderCount(sheet) }, (_, index) => {
    const inputs = lenderInputs(sheet, index);
    return { index, inputs, scenarios: generateScenarios(inputs) };
  });
}

/** The whole sheet's QuoteOption payloads, one lender after another. */
const optionsFor = (lenders: LenderScenarios[]) =>
  lenders
    .flatMap(l => scenariosToOptions(l.inputs, l.scenarios).map(opt => ({ ...opt, lender_index: l.index })))
    .map((opt, i) => ({ ...opt, sort_order: i }));

// Convert one lender's scenarios to QuoteOption payloads for the API
function scenariosToOptions(inputs: QuoteInputParameters, scenarios: Scenario[]) {
  const { deposit, amountFinanced, brokerage } = computeFromInputs(inputs);

  return scenarios.map((s) => ({
    lender_name: `${termLabel(s.termMonths)}${s.hasBalloon ? ` (${s.balloonPercent}% Balloon)` : ''}`,
    lender_product: inputs.facility_type.toUpperCase(),
    is_recommended: false,
    purchase_price: inputs.asset_price,
    deposit: fmt2(deposit),
    loan_amount: fmt2(amountFinanced),
    loan_term_months: s.termMonths,
    balloon_residual: s.balloonTotal,
    interest_rate: inputs.interest_rate,
    comparison_rate: null,
    client_interest_rate: s.clientInterest != null ? fmt2(s.clientInterest * 100) : null,
    establishment_fee: inputs.establishment_fee,
    monthly_account_fee: inputs.monthly_account_fee || null,
    application_fee: inputs.ppsr_fee + inputs.origination_fee + inputs.vir_fee,
    brokerage: fmt2(brokerage),
    repayment_monthly: s.monthlyRepayment,
    repayment_fortnightly: s.fortnightlyRepayment,
    repayment_weekly: s.weeklyRepayment,
    total_repayments: s.totalOverTerm,
    total_interest: s.totalInterest,
    total_fees: fmt2(inputs.establishment_fee + inputs.ppsr_fee + inputs.origination_fee + inputs.vir_fee + brokerage),
    features: null,
    notes: null,
  }));
}

// ── Shared field components ──────────────────────────────────────────

const fieldBase = "w-full h-9 rounded-lg bg-secondary text-[13px] text-foreground transition-all duration-150 focus:outline-none focus:ring-2 focus:ring-primary/30 focus:bg-background border border-transparent";
const labelBase = "block text-[11px] font-semibold text-muted-foreground uppercase tracking-wider mb-1";

// Text input that displays dollar amounts with thousands separators while
// reporting a plain number (or null when cleared, if allowNull) to the parent.
// `signed` also takes a leading minus.
function MoneyInput({ value, onChange, placeholder, className, allowNull, signed, ariaLabel }: {
  value: number | string | null;
  onChange: (val: number | null) => void;
  placeholder?: string;
  className?: string;
  allowNull?: boolean;
  signed?: boolean;
  ariaLabel?: string;
}) {
  const [text, setText] = useState(() => formatMoney(value));
  // Resync from the parent only when the underlying number actually diverges,
  // so a trailing "." or in-progress decimal the user is typing isn't clobbered.
  useEffect(() => {
    const propNum = value === '' || value == null ? null : Number(value);
    if (moneyToNum(text) !== propNum) setText(formatMoney(value));
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input
      type="text"
      inputMode="decimal"
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={text}
      onChange={e => {
        const minus = signed && /^\s*[-−–]/.test(e.target.value) ? '-' : '';
        const cleaned = minus + e.target.value.replace(/[^\d.]/g, '');
        setText(commaize(cleaned));
        const n = moneyToNum(cleaned);
        onChange(n == null ? (allowNull ? null : 0) : signed ? n : Math.max(0, n));
      }}
      className={className}
    />
  );
}

function DollarInput({ label, value, onChange, placeholder }: {
  label: string;
  value: number | string;
  onChange: (val: number) => void;
  placeholder?: string;
}) {
  return (
    <div>
      <label className={labelBase}>{label}</label>
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[13px]">$</span>
        <MoneyInput
          value={value}
          onChange={v => onChange(v ?? 0)}
          placeholder={placeholder}
          className={`${fieldBase} pl-6 pr-3`}
        />
      </div>
    </div>
  );
}

function CalcField({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div>
      <label className={`${labelBase} flex items-center gap-1`}>
        {label}
        <span className="text-[9px] font-bold text-muted-foreground/50 tracking-wide">AUTO</span>
      </label>
      <div className={`h-9 flex items-center px-3 rounded-lg bg-muted/30 text-[13px] text-foreground font-semibold border border-dashed border-border/40 tabular-nums ${className ?? ''}`}>
        {value}
      </div>
    </div>
  );
}

function ToggleButton({ label, active, activeLabel, inactiveLabel, onClick }: {
  label: string;
  active: boolean;
  activeLabel: string;
  inactiveLabel: string;
  onClick: () => void;
}) {
  return (
    <div>
      <label className={labelBase}>{label}</label>
      <button
        type="button"
        onClick={onClick}
        className={`h-9 w-full px-3 rounded-lg text-[12px] font-semibold transition-colors border ${active
          ? 'bg-primary/10 text-primary border-primary/20'
          : 'bg-muted text-muted-foreground border-border/40'
        }`}
      >
        {active ? activeLabel : inactiveLabel}
      </button>
    </div>
  );
}

function SectionHeader({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 mb-4">
      <div className="w-0.5 h-4 bg-primary/60 rounded-full shrink-0" />
      <h3 className="text-[11px] font-bold text-foreground uppercase tracking-widest">{children}</h3>
      <div className="flex-1 h-px bg-border/50" />
    </div>
  );
}


interface QuoteSheetEditorProps {
  applicationId?: string;
  quoteSheet?: QuoteSheet;
  /** What the sheet is for. Lender Pricing reuses this editor's structure and
   *  maths — the field deltas the desk asked for are still to be specified. */
  sheetType?: QuoteSheetType;
  onSave: (sheet: QuoteSheet) => void;
  /** Fired after a silent autosave of an existing sheet; the editor stays open. */
  onAutosaved?: (sheet: QuoteSheet) => void;
  onCancel: () => void;
}

function parseInputParams(quoteSheet?: QuoteSheet): QuoteInputParameters {
  if (quoteSheet?.input_parameters) {
    try {
      // Sheets saved before custom terms keyed everything by years — migrate.
      const saved = migrateQuoteParams(JSON.parse(quoteSheet.input_parameters));
      return { ...DEFAULT_INPUTS, ...saved, gst_percent: 10 } as QuoteInputParameters;
    } catch { /* fall through */ }
  }
  return { ...DEFAULT_INPUTS, balloon_percentages: { ...DEFAULT_BALLOON_PERCENTAGES } };
}

export default function QuoteSheetEditor({ applicationId, quoteSheet, sheetType, onSave, onAutosaved, onCancel }: QuoteSheetEditorProps) {
  // An existing sheet keeps whatever it was created as.
  const effectiveSheetType: QuoteSheetType = quoteSheet?.sheet_type ?? sheetType ?? 'client_quote';
  const isLenderPricing = effectiveSheetType === 'lender_pricing';
  const { toast } = useToast();
  const [title, setTitle] = useState(quoteSheet?.title || '');
  const [brokerNotes, setBrokerNotes] = useState(quoteSheet?.broker_notes || '');
  const [sheetInputs, setSheetInputs] = useState<QuoteInputParameters>(() => parseInputParams(quoteSheet));
  // Fees, rate and balloons are edited one lender at a time: `inputs` is the
  // sheet as the chosen lender quotes it, and an edit goes back to that lender
  // or, for what the lenders share, to the sheet.
  const [chosenLender, setChosenLender] = useState(0);
  const lenders = lenderCount(sheetInputs);
  const comparing = lenders > 1;
  const activeLender = Math.min(chosenLender, lenders - 1);
  const inputs = useMemo(() => lenderInputs(sheetInputs, activeLender), [sheetInputs, activeLender]);
  const setInputs = (change: SetStateAction<QuoteInputParameters>) => {
    setSheetInputs(prev => {
      const view = lenderInputs(prev, activeLender);
      return withLenderInputs(prev, activeLender, typeof change === 'function' ? change(view) : change);
    });
  };
  const [saving, setSaving] = useState(false);
  const [customTermInput, setCustomTermInput] = useState('');
  // Balloons are typed as a % of the base or as dollars — one switch for the
  // whole table rather than two boxes per cell.
  const [balloonEntry, setBalloonEntry] = useState<'percent' | 'amount'>('percent');
  const [showAllBalloonTerms, setShowAllBalloonTerms] = useState(false);
  const [lenderBook, setLenderBook] = useState<Lender[] | null>(null);
  useEffect(() => {
    api.get<Lender[]>('/lenders').then(({ data }) => setLenderBook(data)).catch(() => setLenderBook([]));
  }, []);

  const updateInput = <K extends keyof QuoteInputParameters>(key: K, value: QuoteInputParameters[K]) => {
    setInputs(prev => ({ ...prev, [key]: value }));
  };

  // A sheet can quote more than one balloon per term (5yr at 30% and at 15%).
  // Each extra balloon is a row across the terms; a term left at 0 on a row
  // simply isn't quoted at that balloon. The first row stays in the per-term
  // maps; these edit the rows after it.
  const updateExtraBalloon = (term: string, extraIndex: number, change: (entry: BalloonEntry, base: number) => BalloonEntry) => {
    setInputs(prev => {
      const base = computeFromInputs(prev).balloonBase;
      const list = [...(prev.extra_balloons?.[term] ?? [])];
      while (list.length <= extraIndex) list.push({ percent: 0, amount: null });
      list[extraIndex] = change(list[extraIndex], base);
      return { ...prev, extra_balloons: { ...prev.extra_balloons, [term]: list } };
    });
  };

  const addBalloonRow = () => {
    setInputs(prev => {
      const rows = extraBalloonRows(prev) + 1;
      const extras: NonNullable<QuoteInputParameters['extra_balloons']> = {};
      for (const m of termsOf(prev)) {
        const list = [...(prev.extra_balloons?.[String(m)] ?? [])];
        while (list.length < rows) list.push({ percent: 0, amount: null });
        extras[String(m)] = list;
      }
      return { ...prev, extra_balloons: extras };
    });
  };

  const removeBalloonRow = (extraIndex: number) => {
    setInputs(prev => {
      const extras: NonNullable<QuoteInputParameters['extra_balloons']> = {};
      for (const [term, list] of Object.entries(prev.extra_balloons ?? {})) {
        const next = list.filter((_, i) => i !== extraIndex);
        if (next.length > 0) extras[term] = next;
      }
      // The preferred pick is by position, so it would silently slide onto a
      // different balloon — fall back to the term's first.
      const preferred = (prev.preferred_lender ?? 0) === activeLender;
      return { ...prev, extra_balloons: extras, ...(preferred ? { preferred_balloon_index: 0 } : {}) };
    });
  };

  // Editing % makes the percentage the source of truth — drop any $ override
  // so the balloon $ is re-derived live from the balloon base.
  const updateBalloonPct = (term: string, value: number, index = 0) => {
    if (index > 0) {
      updateExtraBalloon(term, index - 1, () => ({ percent: value, amount: null }));
      return;
    }
    setInputs(prev => {
      const amounts = { ...(prev.balloon_amounts ?? {}) };
      delete amounts[term];
      return {
        ...prev,
        balloon_percentages: { ...prev.balloon_percentages, [term]: value },
        balloon_amounts: amounts,
      };
    });
  };

  // Editing $ stores a per-term override and back-computes the % off the base,
  // mirroring the Deposit %/$ pair. Clearing the field reverts to %-driven.
  const updateBalloonAmount = (term: string, value: number | null, index = 0) => {
    if (index > 0) {
      updateExtraBalloon(term, index - 1, (entry, base) => ({
        percent: value != null && base > 0 ? fmt2((value / base) * 100) : entry.percent,
        amount: value,
      }));
      return;
    }
    setInputs(prev => {
      const base = computeFromInputs(prev).balloonBase;
      const amounts = { ...(prev.balloon_amounts ?? {}) };
      if (value == null) delete amounts[term]; else amounts[term] = value;
      const pct = value != null && base > 0
        ? fmt2((value / base) * 100)
        : prev.balloon_percentages[term] ?? 0;
      return {
        ...prev,
        balloon_amounts: amounts,
        balloon_percentages: { ...prev.balloon_percentages, [term]: pct },
      };
    });
  };

  // Fill in ATO minimum residual values and clear any $ overrides. Custom terms
  // get the value interpolated between the neighbouring whole years.
  const applyStandardResiduals = () => {
    setInputs(prev => ({
      ...prev,
      balloon_percentages: {
        ...prev.balloon_percentages,
        ...Object.fromEntries(termsOf(prev).map(m => [String(m), standardResidualPercent(m)])),
      },
      balloon_amounts: {},
    }));
  };

  const toggleTerm = (term: number) => {
    setInputs(prev => {
      const current = prev.selected_terms ?? termsOf(prev);
      const next = current.includes(term) ? current.filter(t => t !== term) : [...current, term];
      return { ...prev, selected_terms: next };
    });
  };

  // Custom terms are any month count outside the standard set (e.g. 18, 19) —
  // added terms are shown to the client by default.
  const addCustomTerm = (months: number) => {
    if (!Number.isInteger(months) || months < MIN_TERM_MONTHS || months > MAX_TERM_MONTHS) {
      toast(`Enter a term between ${MIN_TERM_MONTHS} and ${MAX_TERM_MONTHS} months`, 'error');
      return;
    }
    setInputs(prev => {
      if (termsOf(prev).includes(months)) {
        toast(`${termLabel(months)} term is already on this quote`, 'error');
        return prev;
      }
      const selected = prev.selected_terms ?? termsOf(prev);
      return {
        ...prev,
        custom_term_months: sortTerms([...(prev.custom_term_months ?? []), months]),
        balloon_percentages: { ...prev.balloon_percentages, [String(months)]: 0 },
        selected_terms: [...selected, months],
      };
    });
  };

  const removeCustomTerm = (months: number) => {
    // The term goes for every lender, along with each one's balloons for it.
    const withoutTerm = <L extends QuoteLenderInputs>(lender: L): L => {
      const drop = <V,>(map: Record<string, V> | undefined): Record<string, V> => {
        const rest = { ...map };
        delete rest[String(months)];
        return rest;
      };
      return {
        ...lender,
        balloon_percentages: drop(lender.balloon_percentages),
        balloon_amounts: drop(lender.balloon_amounts),
        extra_balloons: drop(lender.extra_balloons),
      };
    };
    setSheetInputs(prev => {
      return {
        ...withoutTerm(prev),
        ...(prev.extra_lenders ? { extra_lenders: prev.extra_lenders.map(withoutTerm) } : {}),
        custom_term_months: (prev.custom_term_months ?? []).filter(m => m !== months),
        selected_terms: (prev.selected_terms ?? termsOf(prev)).filter(t => t !== months),
        preferred_term: prev.preferred_term === months ? undefined : prev.preferred_term,
      };
    });
  };

  // Derived values
  const terms = useMemo(() => termsOf(inputs), [inputs]);
  const derived = useMemo(() => computeFromInputs(inputs), [inputs]);
  const byLender = useMemo(() => (sheetInputs.asset_price > 0 ? scenariosByLender(sheetInputs) : []), [sheetInputs]);

  // The live preview: term by term, so the lenders sit next to each other.
  const previewRows = terms.flatMap(t =>
    byLender.flatMap(l => l.scenarios.filter(s => s.termMonths === t).map(s => ({ lender: l.index, s }))));

  // What the preferred-option picker offers for the chosen term: no balloon,
  // then each balloon that term actually quotes. -1 = no balloon.
  const preferredTermMonths = inputs.preferred_term ?? (inputs.selected_terms ?? terms)[0];
  const preferredLender = Math.min(inputs.preferred_lender ?? 0, lenders - 1);
  const preferredBalloons = (byLender[preferredLender]?.scenarios ?? []).filter(s => s.termMonths === preferredTermMonths && s.hasBalloon);
  const preferredChoices: { index: number; label: string }[] = [
    { index: -1, label: 'No Balloon' },
    ...(preferredBalloons.length > 0
      ? preferredBalloons.map(s => ({ index: s.balloonIndex, label: `${s.balloonPercent}% Balloon` }))
      : [{ index: 0, label: 'With Balloon' }]),
  ];
  const preferredChoice = !(inputs.preferred_balloon ?? false)
    ? -1
    : Math.min(inputs.preferred_balloon_index ?? 0, Math.max(preferredBalloons.length - 1, 0));

  const balloonRows = 1 + extraBalloonRows(inputs);
  // The balloon table lists the terms on the client quote; the rest fold away.
  const clientTerms = inputs.selected_terms ?? terms;
  const hiddenTermCount = terms.filter(t => !clientTerms.includes(t)).length;
  const balloonTerms = showAllBalloonTerms || hiddenTermCount === terms.length ? terms : terms.filter(t => clientTerms.includes(t));

  const isStandalone = !applicationId;
  const baseUrl = isStandalone ? '/quote-sheets' : `/applications/${applicationId}/quote-sheets`;

  // The sheet as it stands in the editor, saved or not, so the PDF reflects what
  // is on screen rather than the last saved version. Options are generated the
  // same way `handleSave` generates them, just never sent anywhere.
  const previewSheet = useMemo<QuoteSheet | null>(() => {
    if (byLender.length === 0) return null;
    const now = new Date().toISOString();
    const id = quoteSheet?.id ?? 'preview';
    return {
      id,
      application_id: applicationId ?? null,
      version: quoteSheet?.version ?? 1,
      title: title.trim() || null,
      status: quoteSheet?.status ?? 'draft',
      sheet_type: effectiveSheetType,
      created_by_id: quoteSheet?.created_by_id ?? '',
      created_by_name: quoteSheet?.created_by_name ?? null,
      broker_notes: brokerNotes.trim() || null,
      input_parameters: JSON.stringify(sheetInputs),
      recipient_name: quoteSheet?.recipient_name ?? null,
      recipient_email: quoteSheet?.recipient_email ?? null,
      // Lender pricing fields — never set on a client quote, and this preview
      // only ever renders one.
      lender_id: null,
      lender_name: null,
      asset_price: null,
      deposit_amount: null,
      trade_in_amount: null,
      payout_amount: null,
      amount_borrowed: null,
      shortfall_accepted: null,
      shortfall_bypassed: false,
      shortfall_notes: null,
      sent_at: quoteSheet?.sent_at ?? null,
      options: optionsFor(byLender).map((opt, i) => ({
        ...opt,
        id: `preview-${i}`,
        quote_sheet_id: id,
      })) as QuoteOption[],
      created_at: quoteSheet?.created_at ?? now,
      updated_at: now,
    };
  }, [applicationId, brokerNotes, byLender, effectiveSheetType, quoteSheet, sheetInputs, title]);

  const [pdfClientFacing, setPdfClientFacing] = useState<boolean | null>(null);

  // Only the client PDF downloads — the internal sheet is view-only on screen.
  const handleDownloadPdf = async () => {
    const clientFacing = true;
    if (!previewSheet) {
      toast('Enter an asset price first — there is nothing to quote yet', 'error');
      return;
    }
    setPdfClientFacing(clientFacing);
    // Let React mount the off-screen render before html2pdf reads it — the same
    // wait the standalone Quotes list uses for the same component.
    await new Promise(r => setTimeout(r, 500));
    try {
      const suffix = 'client';
      const label = quoteSheet ? `v${quoteSheet.version}` : 'draft';
      // Top margin 0 so the dark hero bleeds to the page's top edge; 22mm bottom
      // reserves room for the navy footer band painted on every page.
      await downloadQuoteSheetPdf(PDF_PREVIEW_ID, `quote-${label}-${suffix}.pdf`, [0, 0, 22, 0], true);
    } catch (err) {
      console.error('Failed to generate PDF', err);
      toast('Failed to generate PDF', 'error');
    } finally {
      setPdfClientFacing(null);
    }
  };

  // Autosave: an existing sheet saves itself shortly after the last edit. A new
  // sheet still needs Create. Invalid states are skipped silently.
  const snapshot = JSON.stringify([title, brokerNotes, sheetInputs]);
  const [savedSnapshot, setSavedSnapshot] = useState(snapshot);
  const [failedSnapshot, setFailedSnapshot] = useState<string | null>(null);
  const [autoSaving, setAutoSaving] = useState(false);
  const [autoSavedAt, setAutoSavedAt] = useState<number | null>(null);
  const autoDirty = !!quoteSheet && snapshot !== savedSnapshot;
  const autoValid = inputs.asset_price > 0;

  const autosave = async () => {
    if (!quoteSheet || saving || autoSaving || !autoValid || failedSnapshot === snapshot) return;
    setAutoSaving(true);
    try {
      const { data } = await api.patch<QuoteSheet>(`${baseUrl}/${quoteSheet.id}`, {
        title: title.trim() || null,
        broker_notes: brokerNotes.trim() || null,
        input_parameters: JSON.stringify(sheetInputs),
        options: optionsFor(byLender),
      });
      onAutosaved?.(data);
      setSavedSnapshot(snapshot);
      setAutoSavedAt(Date.now());
    } catch {
      setFailedSnapshot(snapshot);
    } finally {
      setAutoSaving(false);
    }
  };
  useAutosave(autoDirty && !autoSaving && autoValid, snapshot, autosave);

  const handleSave = async () => {
    if (inputs.asset_price <= 0) {
      toast('Please enter a valid asset price', 'error');
      return;
    }

    setSaving(true);
    const inputParamsJson = JSON.stringify(sheetInputs);
    const options = optionsFor(byLender);

    try {
      if (quoteSheet) {
        // The options go with the sheet, replacing the ones it had.
        const { data } = await api.patch<QuoteSheet>(`${baseUrl}/${quoteSheet.id}`, {
          title: title.trim() || null,
          broker_notes: brokerNotes.trim() || null,
          input_parameters: inputParamsJson,
          options,
        });
        onSave(data);
        toast(isLenderPricing ? 'Lender pricing updated' : 'Quote sheet updated', 'success');
      } else {
        const payload = {
          title: title.trim() || null,
          sheet_type: effectiveSheetType,
          broker_notes: brokerNotes.trim() || null,
          input_parameters: inputParamsJson,
          options,
        };
        const { data } = await api.post(baseUrl, payload);
        onSave(data);
        toast(isLenderPricing ? 'Lender pricing created' : 'Quote sheet created', 'success');
      }
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to save quote sheet'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const fmtCurrency = (n: number) =>
    `$${n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const selectBase = `${fieldBase} px-3 appearance-none`;

  // Named here whether or not the client's copy names them.
  const deskLabel = (index: number) => lenderLabel(sheetInputs, index, true);
  const lenderSuffix = comparing ? ` — ${deskLabel(activeLender)}` : '';
  const unnamed = Array.from({ length: lenders }, (_, i) => i).filter(i => !lenderInputs(sheetInputs, i).quote_lender_name);

  return (
    <Card>
      <div className="space-y-6">
        <SheetEditorHeader type="client_quote" version={quoteSheet?.version} onBack={onCancel} />

        {/* Sheet meta */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className={labelBase}>Title</label>
            <input
              type="text"
              placeholder="e.g. Vehicle Finance Options"
              value={title}
              onChange={e => setTitle(e.target.value)}
              className={`${fieldBase} px-3`}
            />
          </div>
          <div>
            <label className={`${labelBase} flex gap-1.5 items-center`}>
              Broker Notes
              <span className="text-[9px] font-semibold text-muted-foreground/50 tracking-wide">INTERNAL — NOT SHOWN TO CLIENT</span>
            </label>
            <textarea
              className="w-full rounded-lg bg-secondary px-3 py-2 text-[13px] text-foreground transition-all duration-150 focus:outline-none focus:ring-2 focus:ring-primary/30 focus:bg-background placeholder:text-muted-foreground border border-transparent min-h-[36px] resize-none"
              placeholder="Internal notes..."
              value={brokerNotes}
              onChange={e => setBrokerNotes(e.target.value)}
              rows={1}
            />
          </div>
        </div>

        {/* ── SECTION 1: Loan Setup ─────────────────────────────── */}
        <section className="border border-border rounded-xl p-4">
          <SectionHeader>Loan Setup</SectionHeader>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div>
              <label className={labelBase}>Facility Type</label>
              <select
                value={inputs.facility_type}
                onChange={e => updateInput('facility_type', e.target.value as 'chattel' | 'hp' | 'lease')}
                className={selectBase}
              >
                <option value="chattel">Chattel Mortgage</option>
                <option value="hp">Hire Purchase</option>
                <option value="lease">Lease</option>
              </select>
            </div>
            <ToggleButton
              label="Payment Type"
              active={inputs.payment_type === 'advance'}
              activeLabel="Advance (Start)"
              inactiveLabel="Arrears (End)"
              onClick={() => updateInput('payment_type', inputs.payment_type === 'advance' ? 'arrears' : 'advance')}
            />
            <div className="md:col-span-2">
              <label className={labelBase}>Asset / Loan Description</label>
              <input
                type="text"
                placeholder="e.g. Motor Vehicle, Industrial Equipment, Boat"
                value={inputs.asset_description}
                onChange={e => updateInput('asset_description', e.target.value)}
                className={`${fieldBase} px-3`}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-3 pt-3 border-t border-border/40">
            <DollarInput
              label="Asset Price"
              value={inputs.asset_price || ''}
              onChange={v => updateInput('asset_price', v)}
            />
            <div>
              <label className={labelBase}>Deposit %</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[12px]">%</span>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  value={inputs.deposit_percent || ''}
                  onChange={e => {
                    const pct = Math.max(0, parseFloat(e.target.value)) || 0;
                    setInputs(prev => ({ ...prev, deposit_percent: pct, deposit_amount: prev.asset_price > 0 ? fmt2(prev.asset_price * (pct / 100)) : null }));
                  }}
                  className={`${fieldBase} pl-7 pr-3`}
                />
              </div>
            </div>
              <div>
                <label className={`${labelBase} flex gap-1`}>
                Deposit $
                <span className="text-[9px] font-semibold text-muted-foreground/50">OVERRIDE</span>
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[13px]">$</span>
                <MoneyInput
                  placeholder={fmtCurrency(inputs.asset_price * (inputs.deposit_percent / 100)).replace('$', '')}
                  value={inputs.deposit_amount ?? ''}
                  allowNull
                  onChange={amt =>
                    setInputs(prev => ({ ...prev, deposit_amount: amt, deposit_percent: amt != null && prev.asset_price > 0 ? fmt2((amt / prev.asset_price) * 100) : prev.deposit_percent }))
                  }
                  className={`${fieldBase} pl-6 pr-3`}
                />
              </div>
            </div>
            <CalcField label="Amount Borrowed" value={fmtCurrency(derived.amountBorrowed)} />
          </div>
        </section>

        {/* ── Lenders: one, or up to four compared on the same sheet ── */}
        {!isLenderPricing && (
          <section className="border border-border rounded-xl p-4">
            <SectionHeader>{comparing ? `Lenders (${lenders} of ${MAX_QUOTE_LENDERS})` : 'Lender'}</SectionHeader>
            <div className="flex flex-wrap items-center gap-2">
              {comparing && Array.from({ length: lenders }, (_, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => setChosenLender(i)}
                  aria-pressed={i === activeLender}
                  className={`h-8 px-3 rounded-lg text-[12px] font-semibold transition-colors border ${i === activeLender
                    ? 'bg-primary/10 text-primary border-primary/20'
                    : 'bg-muted text-muted-foreground border-border/40 hover:text-foreground'
                  }`}
                >
                  {deskLabel(i)}
                  <span className="ml-1.5 font-medium tabular-nums opacity-70">{fmt2(lenderInputs(sheetInputs, i).interest_rate)}%</span>
                </button>
              ))}
              {lenders < MAX_QUOTE_LENDERS && (
                <button
                  type="button"
                  onClick={() => { setSheetInputs(prev => addLender(prev, activeLender)); setChosenLender(lenders); }}
                  className="h-8 px-3 rounded-lg border border-dashed border-border text-[12px] font-semibold text-muted-foreground hover:text-primary hover:border-primary/40"
                >
                  + Add lender
                </button>
              )}
            </div>
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <div className="w-full max-w-sm">
                <label htmlFor="quote-lender" className={labelBase}>{comparing ? `Lender ${activeLender + 1}` : 'Lender name'}</label>
                <LenderCombobox
                  key={activeLender}
                  id="quote-lender"
                  lenders={lenderBook}
                  value={inputs.quote_lender_id ?? null}
                  orphanedName={inputs.quote_lender_id && lenderBook && !lenderBook.some(l => l.id === inputs.quote_lender_id) ? inputs.quote_lender_name : null}
                  onChange={(id) => {
                    const lender = lenderBook?.find(l => l.id === id);
                    setInputs(prev => ({ ...prev, quote_lender_id: id || null, quote_lender_name: lender?.name ?? null }));
                  }}
                  className={`${fieldBase} px-3`}
                />
              </div>
              {comparing && (
                <button
                  type="button"
                  onClick={() => { setSheetInputs(prev => removeLender(prev, activeLender)); setChosenLender(Math.max(0, activeLender - 1)); }}
                  className="h-9 px-2 text-[12px] font-semibold text-muted-foreground hover:text-destructive"
                >
                  Remove {deskLabel(activeLender)}
                </button>
              )}
            </div>
            <p className="text-[10px] text-muted-foreground mt-2">
              {comparing
                ? 'Fees, rate, brokerage and balloons below are for the selected lender. The asset, deposit and terms are shared by all of them.'
                : 'Add another lender to compare them on this quote. It starts as a copy of this one’s figures.'}
            </p>
          </section>
        )}

        {/* ── SECTION 2: Fees & Charges ────────────────────────── */}
        <section className="border border-border rounded-xl p-4">
          <SectionHeader>Fees &amp; Charges{lenderSuffix}</SectionHeader>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div>
              <DollarInput
                label="Establishment Fee"
                value={inputs.establishment_fee || ''}
                onChange={v => updateInput('establishment_fee', v)}
              />
              <FeeOptionToggles inputs={inputs} fee="establishment_fee" gstPercent={inputs.gst_percent} onChange={setInputs} />
            </div>
            <div>
              <DollarInput
                label="PPSR"
                value={inputs.ppsr_fee || ''}
                onChange={v => updateInput('ppsr_fee', v)}
              />
              <FeeOptionToggles inputs={inputs} fee="ppsr_fee" gstPercent={inputs.gst_percent} onChange={setInputs} />
            </div>
            <div>
              <DollarInput
                label="Origination Fee"
                value={inputs.origination_fee || ''}
                onChange={v => updateInput('origination_fee', v)}
              />
              <FeeOptionToggles inputs={inputs} fee="origination_fee" gstPercent={inputs.gst_percent} onChange={setInputs} />
            </div>
            <div>
              <DollarInput
                label="Vehicle Inspection (VIR)"
                value={inputs.vir_fee || ''}
                onChange={v => updateInput('vir_fee', v)}
              />
              <FeeOptionToggles inputs={inputs} fee="vir_fee" gstPercent={inputs.gst_percent} onChange={setInputs} />
            </div>
            <DollarInput
              label="Monthly Account Fee"
              value={inputs.monthly_account_fee || ''}
              onChange={v => updateInput('monthly_account_fee', v)}
            />
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-3 pt-3 border-t border-border/40">
            <FeesFinancedSummary inputs={inputs} onChange={setInputs} labelClassName={labelBase} selectClassName={selectBase} />
            <CalcField
              label="Total Fees"
              value={derived.upfrontFees > 0
                ? `${fmtCurrency(derived.totalFees)} (${fmtCurrency(derived.upfrontFees)} sep.)`
                : fmtCurrency(derived.totalFees)}
            />
            {derived.itcBenefit > 0 ? (
              <CalcField
                label="ITC Benefit"
                value={`-${fmtCurrency(derived.itcBenefit)}`}
                className="!text-green-700 !bg-green-500/10 !border-green-200"
              />
            ) : <div />}
            <CalcField label="Amount to be Financed" value={fmtCurrency(derived.amountFinanced)} />
          </div>

          {inputs.facility_type === 'lease' && (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-3 pt-3 border-t border-border/40">
              <DollarInput
                label="Non-Taxable On-Road Charges"
                value={inputs.non_taxable_charges || ''}
                onChange={v => updateInput('non_taxable_charges', v)}
              />
              <DollarInput
                label="Luxury Car Tax"
                value={inputs.luxury_car_tax || ''}
                onChange={v => updateInput('luxury_car_tax', v)}
              />
            </div>
          )}
        </section>

        {/* ── SECTION 3: Rate & Brokerage ──────────────────────── */}
          <section className="border border-border rounded-xl p-4">
            <SectionHeader>Rate &amp; Brokerage{lenderSuffix}</SectionHeader>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
              <div>
                <label className={labelBase}>Lender Interest Rate</label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[12px]">%</span>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    value={inputs.interest_rate || ''}
                    onChange={e => updateInput('interest_rate', Math.max(0, parseFloat(e.target.value)) || 0)}
                    className={`${fieldBase} pl-7 pr-3`}
                  />
                </div>
              </div>
              <div>
                <label className={labelBase}>Brokerage %</label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[12px]">%</span>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    value={inputs.brokerage_percent || ''}
                    onChange={e => {
                      const pct = Math.max(0, parseFloat(e.target.value)) || 0;
                      setInputs(prev => {
                        const base = computeFromInputs(prev).amountBorrowed;
                        return { ...prev, brokerage_percent: pct, brokerage_amount: base > 0 ? fmt2(base * (pct / 100)) : null };
                      });
                    }}
                    className={`${fieldBase} pl-7 pr-3`}
                  />
                </div>
              </div>
              <div>
                <label className={`${labelBase} flex gap-1`}>
                  Brokerage $
                  <span className="text-[9px] font-semibold text-muted-foreground/50">OVERRIDE</span>
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[13px]">$</span>
                  <MoneyInput
                    placeholder={fmtCurrency(derived.amountBorrowed * (inputs.brokerage_percent / 100)).replace('$', '')}
                    value={inputs.brokerage_amount ?? ''}
                    allowNull
                    onChange={amt =>
                      setInputs(prev => {
                        const base = computeFromInputs(prev).amountBorrowed;
                        return { ...prev, brokerage_amount: amt, brokerage_percent: amt != null && base > 0 ? fmt2((amt / base) * 100) : prev.brokerage_percent };
                      })
                    }
                    className={`${fieldBase} pl-6 pr-3`}
                  />
                </div>
              </div>
              <ToggleButton
                label="GST on Brokerage"
                active={inputs.gst_on_brokerage}
                activeLabel="With GST"
                inactiveLabel="Without GST"
                onClick={() => updateInput('gst_on_brokerage', !inputs.gst_on_brokerage)}
              />
              <CalcField label="Brokerage (incl. GST)" value={`${fmtCurrency(derived.brokerage)}${derived.brokerageFinanced ? '' : ' (sep.)'}`} />
              <BrokerageFinancedToggle inputs={inputs} onChange={setInputs} labelClassName={labelBase} />
              <div>
                <label className={labelBase}>Lender correction (± / month)</label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[12px] select-none">±$</span>
                  <MoneyInput
                    ariaLabel="Lender correction, plus or minus dollars a month"
                    placeholder="e.g. 2.50 or -2.50"
                    value={inputs.lender_correction ?? ''}
                    allowNull
                    signed
                    onChange={v => updateInput('lender_correction', v ?? undefined)}
                    className={`${fieldBase} pl-8 pr-3`}
                  />
                </div>
                <p className="text-[10px] text-muted-foreground mt-1">Added to every monthly repayment to match the lender&apos;s figure. Use a minus to reduce it.</p>
              </div>
            </div>
          </section>


        {/* ── SECTION 4: Balloon — terms down, balloon options across ── */}
        <section className="border border-border rounded-xl p-4">
          <SectionHeader>Balloon{lenderSuffix}</SectionHeader>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 mb-3 text-[12px]">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">Calculated on</span>
              <div className="inline-flex rounded-lg border border-border p-0.5" role="radiogroup" aria-label="Balloon calculated on">
                {([[true, 'Total price'], [false, 'Amount financed']] as const).map(([on, label]) => (
                  <button
                    key={label}
                    type="button"
                    role="radio"
                    aria-checked={inputs.balloon_on_total_price === on}
                    onClick={() => updateInput('balloon_on_total_price', on)}
                    className={`h-7 px-2.5 rounded-md font-semibold transition-colors ${inputs.balloon_on_total_price === on ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="tabular-nums text-muted-foreground">{fmtCurrency(derived.balloonBase)}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">Enter as</span>
              <div className="inline-flex rounded-lg border border-border p-0.5" role="radiogroup" aria-label="Enter balloons as">
                {(['percent', 'amount'] as const).map(mode => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={balloonEntry === mode}
                    onClick={() => setBalloonEntry(mode)}
                    className={`h-7 w-9 rounded-md font-semibold transition-colors ${balloonEntry === mode ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    {mode === 'percent' ? '%' : '$'}
                  </button>
                ))}
              </div>
            </div>
            <button type="button" onClick={applyStandardResiduals} className="ml-auto font-semibold text-primary hover:text-primary/80">
              Fill ATO residuals
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="text-[12px]">
              <thead>
                <tr className="text-left text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
                  <th className="pb-2 pr-3 w-20">Term</th>
                  {Array.from({ length: balloonRows }, (_, row) => (
                    <th key={row} className="pb-2 pr-3 min-w-[150px]">
                      <span className="inline-flex items-center gap-1.5">
                        {balloonRows > 1 ? `Option ${row + 1}` : 'Balloon'}
                        {row > 0 && (
                          <button
                            type="button"
                            onClick={() => removeBalloonRow(row - 1)}
                            title={`Remove balloon option ${row + 1}`}
                            aria-label={`Remove balloon option ${row + 1}`}
                            className="text-[14px] leading-none text-muted-foreground/70 hover:text-destructive"
                          >
                            ×
                          </button>
                        )}
                      </span>
                    </th>
                  ))}
                  <th className="pb-2 pl-2 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={addBalloonRow}
                      className="h-7 px-2.5 rounded-lg border border-dashed border-border text-[11px] font-semibold normal-case tracking-normal text-muted-foreground hover:text-primary hover:border-primary/40"
                    >
                      + Option
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                {balloonTerms.map(t => (
                  <tr key={t} className="border-t border-border/50">
                    <td className={`py-1.5 pr-3 font-semibold whitespace-nowrap ${clientTerms.includes(t) ? 'text-foreground' : 'text-muted-foreground'}`}>
                      {termLabelShort(t)}
                    </td>
                    {Array.from({ length: balloonRows }, (_, row) => {
                      const b = balloonsOf(inputs, t)[row] ?? { percent: 0, amount: null };
                      const amount = b.amount ?? fmt2(derived.balloonBase * (b.percent / 100));
                      const off = b.percent <= 0 && !(b.amount && b.amount > 0);
                      return (
                        <td key={row} className="py-1.5 pr-3">
                          <div className="flex items-center gap-2">
                            {balloonEntry === 'percent' ? (
                              <div className="relative w-20 shrink-0">
                                <input
                                  type="number"
                                  step="0.5"
                                  min="0"
                                  aria-label={`${termLabel(t)} balloon %${balloonRows > 1 ? `, option ${row + 1}` : ''}`}
                                  value={b.percent || ''}
                                  placeholder="0"
                                  onChange={e => updateBalloonPct(String(t), Math.max(0, parseFloat(e.target.value)) || 0, row)}
                                  className={`${fieldBase} h-8 px-2 pr-6 text-right`}
                                />
                                <span className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground text-[11px]">%</span>
                              </div>
                            ) : (
                              <div className="relative w-28 shrink-0">
                                <span className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground text-[11px]">$</span>
                                <MoneyInput
                                  aria-label={`${termLabel(t)} balloon amount${balloonRows > 1 ? `, option ${row + 1}` : ''}`}
                                  placeholder={amount > 0 ? formatMoney(Math.round(amount)) : '0'}
                                  value={b.amount ?? ''}
                                  allowNull
                                  onChange={amt => updateBalloonAmount(String(t), amt, row)}
                                  className={`${fieldBase} h-8 pl-5 pr-2 text-right`}
                                />
                              </div>
                            )}
                            <span className="tabular-nums text-[11px] text-muted-foreground whitespace-nowrap">
                              {off ? 'not quoted' : balloonEntry === 'percent'
                                ? <>{fmtCurrency(amount)}{b.amount != null && <span className="ml-1 font-semibold text-foreground/70" title="A fixed dollar balloon — typing a % replaces it">fixed $</span>}</>
                                : `${fmt2(b.percent)}%`}
                            </span>
                          </div>
                        </td>
                      );
                    })}
                    <td />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-muted-foreground">
            <span>A term left at 0 isn&rsquo;t quoted with that balloon.{balloonRows > 1 ? ' Each option is quoted alongside the others.' : ' Add an option to quote a second balloon (e.g. 30% and 15%).'}</span>
            {hiddenTermCount > 0 && (
              <button type="button" onClick={() => setShowAllBalloonTerms(v => !v)} className="font-semibold text-primary hover:text-primary/80">
                {showAllBalloonTerms ? 'Only terms on the client quote' : `Show ${hiddenTermCount} term${hiddenTermCount === 1 ? '' : 's'} not on the client quote`}
              </button>
            )}
          </div>
        </section>

        {/* ── Terms to Show Client ─────────────────────────────── */}
        <section className="border border-border rounded-xl p-4">
          <SectionHeader>Client Output Settings</SectionHeader>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div>
              <label className={`${labelBase} mb-2`}>Terms to include in client PDF</label>
              <div className="flex flex-wrap gap-2">
                {terms.map(t => {
                  const isSelected = (inputs.selected_terms ?? terms).includes(t);
                  const isCustom = !STANDARD_TERM_MONTHS.includes(t);
                  return (
                    <span
                      key={t}
                      className={`inline-flex items-center h-8 rounded-lg text-[12px] font-semibold transition-colors border ${isSelected
                        ? 'bg-primary/10 text-primary border-primary/20'
                        : 'bg-muted text-muted-foreground border-border/40 opacity-50'
                      }`}
                    >
                      <button type="button" onClick={() => toggleTerm(t)} className="h-full px-4">
                        {termLabel(t)}
                      </button>
                      {isCustom && (
                        <button
                          type="button"
                          onClick={() => removeCustomTerm(t)}
                          title={`Remove the ${termLabel(t).toLowerCase()} term`}
                          className="h-full pr-2.5 -ml-2 text-[14px] leading-none opacity-60 hover:opacity-100"
                        >
                          ×
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
              <p className="text-[10px] text-muted-foreground mt-2">Only selected terms appear in the client PDF.</p>

              {/* Custom term — any month count, e.g. 18 or 19 months */}
              <label className={`${labelBase} mt-4 mb-1.5`}>Add custom term</label>
              <div className="flex items-center gap-2">
                <div className="relative w-32">
                  <input
                    type="number"
                    min={MIN_TERM_MONTHS}
                    max={MAX_TERM_MONTHS}
                    step="1"
                    placeholder="e.g. 18"
                    value={customTermInput}
                    onChange={e => setCustomTermInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addCustomTerm(Number(customTermInput));
                        setCustomTermInput('');
                      }
                    }}
                    className={`${fieldBase} pl-3 pr-14`}
                  />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[11px] pointer-events-none">months</span>
                </div>
                <Button
                  variant="secondary"
                  onClick={() => { addCustomTerm(Number(customTermInput)); setCustomTermInput(''); }}
                  disabled={customTermInput.trim() === ''}
                >
                  Add term
                </Button>
              </div>
              <p className="text-[10px] text-muted-foreground mt-2">
                Quotes any term in whole months — repayments, balloon and interest are calculated on the exact month count.
              </p>
            </div>
            <div className="space-y-3">
              {/* Optional: name the lender on the client quote */}
              <div>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => updateInput('show_lender', !inputs.show_lender)}
                    aria-pressed={!!inputs.show_lender}
                    className={`h-8 px-3 rounded-lg text-[12px] font-semibold transition-colors border whitespace-nowrap ${inputs.show_lender
                      ? 'bg-primary/10 text-primary border-primary/20'
                      : 'bg-muted text-muted-foreground border-border/40'
                    }`}
                  >
                    {inputs.show_lender ? 'Lender: shown' : 'Lender: hidden'}
                  </button>
                  <span className="text-[10px] text-muted-foreground">
                    {comparing ? 'Name the lenders on the quote and its PDF. Hidden, they read “Lender 1”, “Lender 2”.' : 'Optional — name the lender on the quote and its PDF.'}
                  </span>
                </div>
                {inputs.show_lender && unnamed.length > 0 && (
                  <p className="text-[10px] text-muted-foreground mt-1">
                    {comparing
                      ? `No lender picked for ${unnamed.map(i => `Lender ${i + 1}`).join(', ')} — the client sees that label until one is chosen above.`
                      : 'Pick a lender above — nothing is shown until one is chosen.'}
                  </p>
                )}
              </div>
              <div>
                <label className={`${labelBase} mb-1.5`}>Repayment display range (±$)</label>
                <div className="flex items-center gap-3">
                  <div className="relative w-36">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-[12px] select-none">±$</span>
                    <MoneyInput
                      placeholder="e.g. 50"
                      value={inputs.repayment_range ?? ''}
                      allowNull
                      onChange={v => updateInput('repayment_range', v ?? undefined)}
                      className={`${fieldBase} pl-8 pr-3`}
                    />
                  </div>
                  <span className="text-[10px] text-muted-foreground">Shows the client a range instead of exact figures — repayments, interest rate and total interest. Leave blank or 0 for exact.</span>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => updateInput('show_interest_rate', !inputs.show_interest_rate)}
                  className={`h-8 px-3 rounded-lg text-[12px] font-semibold transition-colors border whitespace-nowrap ${inputs.show_interest_rate
                    ? 'bg-primary/10 text-primary border-primary/20'
                    : 'bg-muted text-muted-foreground border-border/40'
                  }`}
                >
                  {inputs.show_interest_rate ? 'Interest rate: visible' : 'Interest rate: hidden'}
                </button>
                <span className="text-[10px] text-muted-foreground">Controls interest rate visibility on client quote.</span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => updateInput('show_total_interest', !(inputs.show_total_interest ?? true))}
                  className={`h-8 px-3 rounded-lg text-[12px] font-semibold transition-colors border whitespace-nowrap ${(inputs.show_total_interest ?? true)
                    ? 'bg-primary/10 text-primary border-primary/20'
                    : 'bg-muted text-muted-foreground border-border/40'
                  }`}
                >
                  {(inputs.show_total_interest ?? true) ? 'Total interest: visible' : 'Total interest: hidden'}
                </button>
                <span className="text-[10px] text-muted-foreground">Controls total interest visibility on client quote.</span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => updateInput('show_weekly', !(inputs.show_weekly ?? true))}
                  className={`h-8 px-3 rounded-lg text-[12px] font-semibold transition-colors border whitespace-nowrap ${(inputs.show_weekly ?? true)
                    ? 'bg-primary/10 text-primary border-primary/20'
                    : 'bg-muted text-muted-foreground border-border/40'
                  }`}
                >
                  {(inputs.show_weekly ?? true) ? 'Weekly payment: visible' : 'Weekly payment: hidden'}
                </button>
                <span className="text-[10px] text-muted-foreground">Controls weekly repayment visibility on the quote sheet.</span>
              </div>
            </div>
          </div>

          {/* ── Preferred option ──────────────────────────────── */}
          <div className="mt-6 pt-5 border-t border-border/60">
            <div className="flex items-center gap-3 mb-3">
              <button
                type="button"
                onClick={() => updateInput('show_preferred_option', !inputs.show_preferred_option)}
                className={`h-8 px-3 rounded-lg text-[12px] font-semibold transition-colors border whitespace-nowrap ${inputs.show_preferred_option
                  ? 'bg-primary/10 text-primary border-primary/20'
                  : 'bg-muted text-muted-foreground border-border/40'
                }`}
              >
                {inputs.show_preferred_option ? 'Preferred option: shown' : 'Preferred option: hidden'}
              </button>
              <span className="text-[10px] text-muted-foreground">Adds a highlighted “Recommended for you” callout to the client quote.</span>
            </div>
            {inputs.show_preferred_option && (
              <div className="flex flex-wrap items-end gap-4">
                {comparing && (
                  <div>
                    <label htmlFor="preferred-lender" className={`${labelBase} mb-1.5`}>Preferred lender</label>
                    <select
                      id="preferred-lender"
                      value={preferredLender}
                      onChange={e => setInputs(prev => ({ ...prev, preferred_lender: Number(e.target.value), preferred_balloon_index: 0 }))}
                      className={`${fieldBase} px-3`}
                    >
                      {Array.from({ length: lenders }, (_, i) => <option key={i} value={i}>{deskLabel(i)}</option>)}
                    </select>
                  </div>
                )}
                <div>
                  <label className={`${labelBase} mb-1.5`}>Preferred term</label>
                  <select
                    value={inputs.preferred_term ?? (inputs.selected_terms ?? terms)[0]}
                    onChange={e => updateInput('preferred_term', Number(e.target.value))}
                    className={`${fieldBase} px-3`}
                  >
                    {terms.filter(t => (inputs.selected_terms ?? terms).includes(t)).map(t => (
                      <option key={t} value={t}>{termLabel(t)}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={`${labelBase} mb-1.5`}>Balloon</label>
                  <div className="flex flex-wrap gap-2">
                    {preferredChoices.map(c => (
                      <button
                        key={c.index}
                        type="button"
                        onClick={() => setInputs(prev => ({
                          ...prev,
                          preferred_balloon: c.index >= 0,
                          preferred_balloon_index: Math.max(c.index, 0),
                        }))}
                        className={`h-8 px-4 rounded-lg text-[12px] font-semibold transition-colors border ${preferredChoice === c.index
                          ? 'bg-primary/10 text-primary border-primary/20'
                          : 'bg-muted text-muted-foreground border-border/40'
                        }`}
                      >
                        {c.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* ── Live Preview ─────────────────────────────────────── */}
        {byLender.length > 0 && (
          <section className="border border-border rounded-xl p-4">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-0.5 h-4 bg-primary/60 rounded-full shrink-0" />
              <h3 className="text-[11px] font-bold text-foreground uppercase tracking-widest">Live Preview</h3>
              <span className="text-[10px] font-bold text-primary bg-primary/10 px-2 py-0.5 rounded-full uppercase tracking-wide">
                {inputs.facility_type === 'chattel' ? 'Chattel Mortgage' : inputs.facility_type === 'hp' ? 'Hire Purchase' : 'Lease'}
              </span>
              <div className="flex-1 h-px bg-border/50" />
            </div>
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-[12px] border-collapse">
                <thead>
                  <tr className="bg-muted/40 border-b border-border">
                    {comparing && <th className="text-left py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">Lender</th>}
                    <th className="text-left py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">Term</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">Balloon</th>
                    <th className="text-right py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">Net Rental</th>
                    {inputs.facility_type !== 'chattel' && <th className="text-right py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">Stamp Duty</th>}
                    {inputs.facility_type === 'lease' && <th className="text-right py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">GST</th>}
                    <th className="text-right py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">Monthly</th>
                    <th className="text-right py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">Fortnightly</th>
                    <th className="text-right py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">Weekly</th>
                    <th className="text-right py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">Total Interest</th>
                    <th className="text-right py-2 px-3 text-muted-foreground font-semibold uppercase tracking-wide text-[10px]">All Up Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {previewRows.map(({ lender, s }, i) => (
                    <tr key={i} className={`border-b border-border/40 last:border-0 ${i % 2 === 0 ? '' : 'bg-muted/20'}`}>
                      {comparing && <td className="py-2 px-3 font-semibold whitespace-nowrap">{deskLabel(lender)}</td>}
                      <td className="py-2 px-3 font-semibold tabular-nums">{termLabelShort(s.termMonths)}</td>
                      <td className="py-2 px-3 text-muted-foreground tabular-nums">
                        {s.hasBalloon ? `${s.balloonPercent}% · ${fmtCurrency(s.balloon)}` : '—'}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtCurrency(s.netRental)}</td>
                      {inputs.facility_type !== 'chattel' && <td className="py-2 px-3 text-right tabular-nums">{fmtCurrency(s.stampDuty)}</td>}
                      {inputs.facility_type === 'lease' && <td className="py-2 px-3 text-right tabular-nums">{fmtCurrency(s.gst)}</td>}
                      <td className="py-2 px-3 text-right font-bold tabular-nums">
                        {fmtCurrency(s.monthlyRepayment)}
                        {s.monthlyRepayment !== s.calculatedMonthly && (
                          <span className="block text-[10px] font-normal text-muted-foreground whitespace-nowrap">calculated {fmtCurrency(s.calculatedMonthly)}</span>
                        )}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtCurrency(s.fortnightlyRepayment)}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtCurrency(s.weeklyRepayment)}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtCurrency(s.totalInterest)}</td>
                      <td className="py-2 px-3 text-right font-bold tabular-nums text-primary">
                        {s.clientInterest != null ? `${(s.clientInterest * 100).toFixed(2)}%` : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Actions */}
        <div className="flex items-center gap-3 pt-1 flex-wrap">
          <Button onClick={handleSave} loading={saving} disabled={autoSaving}>
            {quoteSheet ? 'Update Quote Sheet' : 'Create Quote Sheet'}
          </Button>
          <Button variant="secondary" onClick={onCancel} disabled={saving || autoSaving}>
            {quoteSheet ? 'Close' : 'Cancel'}
          </Button>
          {quoteSheet && (
            <span className="text-[12px] text-muted-foreground">
              {autoSaving ? 'Saving…'
                : failedSnapshot === snapshot ? 'Autosave failed — use Update'
                : autoDirty ? (autoValid ? 'Unsaved changes' : 'Autosave paused — enter an asset price')
                : autoSavedAt ? 'Autosaved ✓' : ''}
            </span>
          )}
          {/* Exports what's on screen, including unsaved edits — so a quote can be
              checked as a PDF before it's saved or sent. */}
          <div className="flex items-center gap-2 ml-auto">
            <Button
              variant="secondary"
              onClick={() => handleDownloadPdf()}
              disabled={!previewSheet || saving}
              loading={pdfClientFacing === true}
              title="Download the client PDF — interest rate and total interest follow the two switches above"
            >
              Client PDF
            </Button>
          </div>
        </div>
      </div>

      {/* Off-screen PDF render */}
      {previewSheet && pdfClientFacing !== null && (
        <div style={{ position: 'fixed', left: '-9999px', top: 0, width: '794px', background: 'white', padding: '24px' }}>
          <div id={PDF_PREVIEW_ID}>
            <QuoteSheetComparison
              quoteSheet={previewSheet}
              isPdfExport={true}
              isClientView={pdfClientFacing}
              clientName={previewSheet.recipient_name || undefined}
            />
          </div>
        </div>
      )}
    </Card>
  );
}
