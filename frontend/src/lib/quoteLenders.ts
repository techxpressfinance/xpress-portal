// Several lenders on one client quote.
//
// The asset, price, deposit, terms and display choices belong to the sheet; the
// rate, fees, brokerage, balloons and lender correction belong to a lender. The
// first lender's figures sit at the top level of input_parameters, exactly
// where a single-lender sheet keeps them, and the others follow in
// `extra_lenders` — so a sheet with one lender is stored as it always was.
// Each QuoteOption carries its lender's position in `lender_index`.
import type { QuoteInputParameters, QuoteLenderInputs } from '../types';

/** Keep in step with MAX_QUOTE_LENDERS in backend/app/schemas/quote_sheet.py. */
export const MAX_QUOTE_LENDERS = 4;

const LENDER_KEYS = [
  'quote_lender_id', 'quote_lender_name',
  'interest_rate', 'brokerage_percent', 'brokerage_amount', 'gst_on_brokerage', 'brokerage_financed', 'lender_correction',
  'establishment_fee', 'ppsr_fee', 'origination_fee', 'vir_fee', 'monthly_account_fee',
  'fees_financed', 'fee_financed', 'fee_gst_inclusive',
  'balloon_on_total_price', 'balloon_percentages', 'balloon_amounts', 'extra_balloons',
] as const satisfies readonly (keyof QuoteLenderInputs)[];

// Every key is copied, set or not: one a lender leaves blank has to stay blank
// rather than fall through to the first lender's.
function pickLender(from: Partial<QuoteLenderInputs>): QuoteLenderInputs {
  return Object.fromEntries(LENDER_KEYS.map(k => [k, from[k]])) as unknown as QuoteLenderInputs;
}

type LenderSheet = Pick<QuoteInputParameters, 'extra_lenders'>;

export const lenderCount = (inputs: LenderSheet): number => 1 + (inputs.extra_lenders?.length ?? 0);

/** The sheet as one lender quotes it: the shared inputs with that lender's own. */
export function lenderInputs<T extends LenderSheet>(inputs: T, index: number): T {
  const extra = inputs.extra_lenders?.[index - 1];
  return index === 0 || !extra ? inputs : { ...inputs, ...pickLender(extra) };
}

/** Put an edited `lenderInputs` view back: its lender's inputs to that lender,
 *  everything else to the sheet. */
export function withLenderInputs(sheet: QuoteInputParameters, index: number, view: QuoteInputParameters): QuoteInputParameters {
  if (index === 0) return view;
  return {
    ...view,
    ...pickLender(sheet),
    extra_lenders: (sheet.extra_lenders ?? []).map((l, i) => (i === index - 1 ? pickLender(view) : l)),
  };
}

/** Add a lender starting from another's figures, so only the differences need
 *  typing. The correction matches one lender's system, so it doesn't carry. */
export function addLender(sheet: QuoteInputParameters, copyFrom: number): QuoteInputParameters {
  if (lenderCount(sheet) >= MAX_QUOTE_LENDERS) return sheet;
  const added = {
    ...pickLender(lenderInputs(sheet, copyFrom)),
    quote_lender_id: null, quote_lender_name: null, lender_correction: undefined,
  };
  return { ...sheet, show_lender: true, extra_lenders: [...(sheet.extra_lenders ?? []), added] };
}

export function removeLender(sheet: QuoteInputParameters, index: number): QuoteInputParameters {
  const all = Array.from({ length: lenderCount(sheet) }, (_, i) => pickLender(lenderInputs(sheet, i)));
  if (all.length < 2) return sheet;
  const [first, ...rest] = all.filter((_, i) => i !== index);
  const preferred = sheet.preferred_lender ?? 0;
  const next: QuoteInputParameters = { ...sheet, ...first, extra_lenders: rest };
  if (rest.length === 0) delete next.extra_lenders;
  if (preferred > index) next.preferred_lender = preferred - 1;
  if (preferred === index) {
    // Never let the recommendation slide onto a lender nobody chose.
    next.preferred_lender = 0;
    next.show_preferred_option = false;
  }
  return next;
}

/** What a lender is called on the client's copy: its name when the desk shows
 *  lenders and has picked one, else "Lender 2". Mirrors client_lender_labels in
 *  backend/app/services/quote_display.py. */
export function lenderLabel(
  inputs: Partial<Pick<QuoteInputParameters, 'show_lender' | 'quote_lender_name' | 'extra_lenders'>>,
  index: number,
  /** Staff see the name whether or not the client does. */
  internal = false,
): string {
  const lender = index === 0 ? inputs : inputs.extra_lenders?.[index - 1];
  const name = internal || inputs.show_lender ? lender?.quote_lender_name?.trim() : '';
  return name || `Lender ${index + 1}`;
}
