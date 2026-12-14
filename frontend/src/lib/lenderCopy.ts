// The lender's copy of the application PDF: only the sections the desk ticks.
// Our own working — notes, sticky notes, approval conditions, who referred the
// deal, Lend controls — is never in it, whatever is ticked.

/** In the order they print. Mirrors LENDER_COPY_SECTIONS in backend
 *  routers/applications.py. */
export const LENDER_COPY_SECTIONS = [
  { key: 'loan_details', label: 'Loan details' },
  { key: 'business', label: 'Business, entity & guarantors' },
  { key: 'personal', label: 'Personal details & address history' },
  { key: 'employment', label: 'Employment' },
  { key: 'income', label: 'Income' },
  { key: 'expenses', label: 'Monthly expenses' },
  { key: 'financial_position', label: 'Assets & liabilities' },
  { key: 'references', label: 'References, landlord & accountant' },
  { key: 'declarations', label: 'Declarations & signature' },
  { key: 'documents', label: 'List of documents on file' },
] as const;

export type LenderCopySection = (typeof LENDER_COPY_SECTIONS)[number]['key'];

export const ALL_LENDER_COPY_SECTIONS: LenderCopySection[] = LENDER_COPY_SECTIONS.map((s) => s.key);

/** A low doc deal goes without the applicant's financials. */
const FINANCIAL: LenderCopySection[] = ['income', 'expenses', 'financial_position'];
export const LOW_DOC_SECTIONS = ALL_LENDER_COPY_SECTIONS.filter((k) => !FINANCIAL.includes(k));

/** The sections saved on the application; everything until a choice is made. */
export function parseLenderCopySections(raw: string | null | undefined): LenderCopySection[] {
  if (!raw) return ALL_LENDER_COPY_SECTIONS;
  try {
    const keys: unknown = JSON.parse(raw);
    if (Array.isArray(keys)) return ALL_LENDER_COPY_SECTIONS.filter((k) => keys.includes(k));
  } catch { /* unreadable — start from everything */ }
  return ALL_LENDER_COPY_SECTIONS;
}
