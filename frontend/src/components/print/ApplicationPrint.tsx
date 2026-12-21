import type { CSSProperties, ReactNode } from 'react';
import XpressPrintHeader from './XpressPrintHeader';
import { AssetsLiabilitiesTable, MonthlyStrip } from './AssetsLiabilitiesPrint';
import { A4_PRINT_WIDTH_PX, PRINT_INSET } from '../../lib/printPage';
import { DOC_TYPE_LABELS, LOAN_CATEGORIES, LOAN_TYPE_LABELS, STATUS_LABEL, categoryForSubType, findLoanSubType } from '../../lib/constants';
import { applicantCounterpart, applicantDisplayName, applicantEmail, applicantName, isCompanyApplicant } from '../../lib/applicantName';
import { formatAbn } from '../../lib/acn';
import { formatDate, formatDateTime } from '../../lib/utils';
import { NOTE_TABS } from '../../lib/notesHistory';
import type { LenderCopySection } from '../../lib/lenderCopy';
import type { ApplicationNote, ContactProfile, Document, LoanApplicant, LoanApplication, PrintProfiles, Scratchpad } from '../../types';
import { describePeriod, formatMonth, historyStatus } from '../../lib/addressHistory';
import { EXPENSE_GROUPS, expensesTotal, groupTotal } from '../../lib/expenses';
import { FREQUENCY_LABELS, assetsLiabilities, monthly, monthlySummary } from '../../lib/financialPosition';
import { EMPLOYMENT_LABELS, GENDER_LABELS, MARITAL_LABELS, RESIDENTIAL_LABELS } from '../../lib/personProfile';
import { ENTITY_TYPE_CONFIG } from '../../lib/constants';

/**
 * The application export: everything on the file, laid out as one Xpress
 * document — or, given `sections`, the lender's copy: the ticked sections only
 * and none of the desk's own working. Anything new printed here must be gated
 * on `show(...)` or `!lenderCopy`. Rendered off-screen and captured by html2pdf, so styling is inline
 * (html2canvas can't parse Tailwind's modern colours) and every field row is a
 * block-level `break-inside-avoid` wrapper — html2pdf's avoidance silently
 * fails on grid/flex children, which is what sliced rows across pages before.
 */

const NAVY = '#0d1f3c';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';

/** Whether a section prints. The internal copy prints them all. */
type Show = (section: LenderCopySection) => boolean;
const showAll: Show = () => true;

type Value = string | number | null | undefined | false;
type Field = [label: string, value: Value];

const MONEY_KEY = /(price|amount|value|cost|deposit|debt|balloon|payout|limit|balance|repayment|sales|income)/i;

function money(v: number | string | null | undefined): string {
  const n = Number(v);
  return v === null || v === undefined || v === '' || Number.isNaN(n) ? '' : `$${n.toLocaleString('en-AU')}`;
}

function yesNo(v: boolean | null | undefined): string | null {
  return v == null ? null : v ? 'Yes' : 'No';
}

/** Asset identifier keys whose humanised form reads wrong ("Vin"). */
const IDENTIFIER_KEY_LABEL: Record<string, string> = {
  vin: 'VIN',
  serial_number: 'Serial / hull no.',
  identifier_notes: 'Asset notes',
};

/** "vehicle_make" → "Vehicle make". */
function humanise(key: string): string {
  const s = key.replace(/_/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A raw JSON answer as it should print. Money only where the key says so AND
 *  the value is numeric — "amount_type: fixed" must not become "$NaN". */
function formatAnswer(key: string, v: unknown): string {
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (v === 'yes' || v === 'no') return v === 'yes' ? 'Yes' : 'No';
  if (MONEY_KEY.test(key) && v !== '' && !Number.isNaN(Number(v))) return money(v as number);
  if (typeof v === 'string') return v.replace(/_/g, ' ');
  return String(v);
}

function address(...parts: (string | null | undefined)[]): string {
  const [street, ...rest] = parts;
  const locality = rest.filter(Boolean).join(' ');
  return [street, locality].filter(Boolean).join(', ');
}

function personName(p: { applicant_title?: string | null; applicant_first_name?: string | null; applicant_middle_name?: string | null; applicant_last_name?: string | null }): string {
  return [p.applicant_title, p.applicant_first_name, p.applicant_middle_name, p.applicant_last_name].filter(Boolean).join(' ');
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div style={{ marginTop: 14 }}>
      {/* The heading travels with its first rows rather than being stranded at
          the foot of a page. paddingTop survives a push to a new page;
          marginTop collapses there. */}
      <div className="break-inside-avoid" style={{ paddingTop: 6 }}>
        <h2 style={{ margin: 0, fontSize: 10, fontWeight: 700, letterSpacing: '0.16em', textTransform: 'uppercase', color: NAVY, borderBottom: `1.5px solid ${NAVY}`, paddingBottom: 4 }}>
          {title}
        </h2>
      </div>
      {children}
    </div>
  );
}

/** A section of label/value pairs that prints only when one is answered, so a
 *  heading never sits over nothing. */
function FieldSection({ title, fields }: { title: string; fields: Field[] }) {
  if (!fields.some(([, v]) => v !== null && v !== undefined && v !== false && v !== '')) return null;
  return <Section title={title}><Fields fields={fields} /></Section>;
}

function Sub({ children }: { children: ReactNode }) {
  return (
    <div className="break-inside-avoid" style={{ paddingTop: 8 }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: '#111' }}>{children}</div>
    </div>
  );
}

/** Label/value pairs, two to a row. Blank answers are dropped. */
function Fields({ fields }: { fields: Field[] }) {
  const shown = fields.filter(([, v]) => v !== null && v !== undefined && v !== false && v !== '');
  const rows: Field[][] = [];
  for (let i = 0; i < shown.length; i += 2) rows.push(shown.slice(i, i + 2));
  return (
    <>
      {rows.map((row, i) => (
        <div key={i} className="break-inside-avoid" style={{ display: 'flex', gap: 16, borderBottom: `1px solid ${LINE}`, padding: '5px 0' }}>
          {row.map(([label, value], j) => (
            <div key={`${label}-${j}`} style={{ flex: 1, minWidth: 0, display: 'flex', gap: 8 }}>
              <div style={{ width: 120, flex: 'none', fontSize: 9.5, color: MUTED }}>{label}</div>
              <div style={{ flex: 1, minWidth: 0, fontSize: 10.5, color: '#111', fontWeight: 600, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{value}</div>
            </div>
          ))}
          {row.length === 1 && <div style={{ flex: 1 }} />}
        </div>
      ))}
    </>
  );
}

const th: CSSProperties = { textAlign: 'left', padding: '5px 8px', fontSize: 9, fontWeight: 700, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em', borderBottom: `1px solid ${NAVY}` };
const td: CSSProperties = { padding: '5px 8px', fontSize: 10, color: '#111', borderBottom: `1px solid ${LINE}`, verticalAlign: 'top' };

/** A table whose rows each avoid a page break. Built from block rows rather
 *  than <tr>s, which html2pdf cannot push to the next page. */
function Table({ head, rows, widths }: { head: string[]; rows: ReactNode[][]; widths: string[] }) {
  return (
    <>
      <div className="break-inside-avoid" style={{ display: 'flex', marginTop: 6 }}>
        {head.map((h, i) => <div key={h} style={{ ...th, width: widths[i] }}>{h}</div>)}
      </div>
      {rows.map((r, i) => (
        <div key={i} className="break-inside-avoid" style={{ display: 'flex' }}>
          {r.map((cell, j) => <div key={j} style={{ ...td, width: widths[j], wordBreak: 'break-word' }}>{cell}</div>)}
        </div>
      ))}
    </>
  );
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

/** Any answer — nested objects and lists included — as label/value rows, so
 *  nothing on the file is dropped for want of a dedicated layout. */
function flatten(label: string, key: string, v: unknown, out: Field[]): Field[] {
  if (v === null || v === undefined || v === '' || v === false) return out;
  if (Array.isArray(v)) {
    if (v.every((x) => x === null || typeof x !== 'object')) {
      const joined = v.filter((x) => x !== null && x !== '').map((x) => formatAnswer(key, x)).join(', ');
      if (joined) out.push([label, joined]);
    } else {
      v.forEach((item, i) => flatten(v.length > 1 ? `${label} ${i + 1}` : label, key, item, out));
    }
    return out;
  }
  if (typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'identifier_type') continue; // implied by which of VIN / serial prints
      const name = IDENTIFIER_KEY_LABEL[k] ?? humanise(k);
      flatten(label ? `${label} › ${name}` : name, k, x, out);
    }
    return out;
  }
  if (typeof v === 'string' && ISO_DATE.test(v)) out.push([label, formatDate(v)]);
  else out.push([label, formatAnswer(key, v)]);
  return out;
}

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function partyFields(p: LoanApplicant, show: Show, lenderCopy: boolean): Field[] {
  const personal: Field[] = [
    ['Status', !lenderCopy && (p.completed_at ? `Completed ${formatDate(p.completed_at)}` : p.invite_sent_at ? `Invited ${formatDate(p.invite_sent_at)}` : null)],
    ['Date of birth', p.applicant_dob ? formatDate(p.applicant_dob) : null],
    ['Gender', p.applicant_gender],
    ['Email', p.applicant_email || p.invite_email],
    ['Mobile', p.applicant_mobile],
    ['Residency', p.applicant_residency_status],
    ['Visa', [p.applicant_visa_category, p.applicant_visa_number].filter(Boolean).join(' · ')],
    ['ID expiry', p.id_expiry_date ? formatDate(p.id_expiry_date) : null],
    ['Marital status', p.applicant_marital_status],
    ['Address', address(p.applicant_address, p.applicant_suburb, p.applicant_state, p.applicant_postcode)],
  ];
  const employment: Field[] = [
    ['Employment', p.employment_category ? humanise(p.employment_category) : null],
    ['Employer', p.employer_name],
    ['Job title', p.job_title],
    ['Industry', p.employer_industry],
  ];
  const income: Field[] = [
    ['Gross income', p.gross_income ? money(p.gross_income) : null],
    ['Paid', p.income_frequency],
  ];
  const declarations: Field[] = [
    ['Previously declined', yesNo(p.previously_declined)],
    ['Change of circumstances', yesNo(p.change_of_circumstances)],
    ['Signed by', p.signature_name && `${p.signature_name}${p.signed_at ? ` · ${formatDate(p.signed_at)}` : ''}`],
  ];
  return [
    ['Role', p.role ? humanise(p.role) : null],
    ...(show('personal') ? personal : []),
    ...(show('employment') ? employment : []),
    ...(show('income') ? income : []),
    ...(show('declarations') ? declarations : []),
  ];
}

/** Columns the layout prints in its own sections, or that are internal
 *  plumbing (ids, flags, tokens, nested records shown elsewhere). Anything
 *  else answered on the file lands in "Other details". */
const PRINTED_OR_INTERNAL = new Set([
  'id', 'user_id', 'user_name', 'user_email', 'user_role', 'user', 'loan_type', 'amount', 'status',
  'assigned_broker_id', 'assigned_broker_name', 'assigned_brokers', 'notes', 'created_at', 'updated_at',
  'analysis_status', 'analysis_result', 'analysis_error', 'analyzed_at', 'completed_by_id', 'completed_by_name',
  'completed_at', 'kanban_column_id', 'stage_entered_at', 'applicant_type', 'applicant_title', 'applicant_first_name',
  'applicant_last_name', 'applicant_middle_name', 'applicant_dob', 'applicant_gender', 'applicant_marital_status',
  'applicant_address', 'applicant_suburb', 'applicant_state', 'applicant_postcode', 'business_abn', 'business_name',
  'business_registration_date', 'business_industry_id', 'business_monthly_sales', 'loan_purpose_id',
  'loan_term_requested', 'lend_extra_data', 'applicant_email', 'applicant_mobile', 'preferred_contact_method',
  'id_expiry_date', 'applicant_residency_status', 'applicant_visa_number', 'applicant_visa_category',
  'residential_status', 'time_at_address', 'applicant_num_dependants', 'has_partner', 'partner_working',
  'employment_category', 'employer_name', 'employer_industry', 'job_title', 'income_frequency', 'gross_income',
  'trading_name', 'business_organization_id', 'contact_id', 'business_structure', 'gst_registered', 'num_directors',
  'time_trading', 'previously_declined', 'change_of_circumstances', 'signature_name', 'emergency_contact_name',
  'emergency_contact_relationship', 'emergency_contact_phone', 'lend_product_type_id', 'lend_owner_type',
  'lend_send_type', 'lend_who_to_contact', 'lend_ref', 'client_engagement_model', 'cloned_from_id', 'referrer',
  'referrer_id', 'referred_by_contact_id', 'referred_by', 'journey', 'deleted_at', 'is_locked', 'client_sections',
  'lender_copy_sections',
  'client_account_pending', 'client_invite_sent_at', 'invite_url', 'additional_applicants', 'corporate_guarantors',
  'parties_ready', 'pending_business_link', 'business_link_declined', 'needs_reconciliation', 'reconciliation_note',
  'hidden_from_client', 'approval_lender_name', 'approval_lender_id', 'sale_type', 'approval_conditions',
  'settled_at', 'direct_debit_request', 'settlement_declarations', 'tenant_id', 'business_details',
  'client_invite_token', 'client_invite_email',
]);

/** The lend_extra_data keys the layout prints in its own sections. */
const EXTRA_PRINTED = new Set(['loan_type_details', 'identification', 'employments', 'incomes', 'expenses', 'assets', 'liabilities', 'other_directors']);
const EXPENSE_LABEL: Record<string, string> = {
  monthly_living: 'Living expenses', rent_mortgage: 'Rent / mortgage', child_support: 'Child support', other_commitments: 'Other commitments',
};

export default function ApplicationPrint({
  application,
  documents,
  referrer,
  profiles,
  notes,
  scratchpad,
  sections,
}: {
  application: LoanApplication;
  documents: Document[];
  referrer: { full_name: string | null; organization_name?: string | null } | null;
  /** Each person's profile (signed copy, else current) and the entity's. */
  profiles?: PrintProfiles | null;
  /** The loan's notes (every tab but the sticky notes) and its sticky notes. */
  notes?: ApplicationNote[] | null;
  scratchpad?: Scratchpad | null;
  /** Set for the lender's copy: only these sections print. */
  sections?: LenderCopySection[] | null;
}) {
  const lenderCopy = !!sections;
  const show: Show = sections ? (k) => sections.includes(k) : showAll;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let extra: Record<string, any> = {};
  try { if (application.lend_extra_data) extra = JSON.parse(application.lend_extra_data); } catch { /* unreadable JSON prints as no extra data */ }

  const company = isCompanyApplicant(application);
  const ref = `APP-${application.id.replace(/-/g, '').slice(-6).toUpperCase()}`;
  const headline = applicantDisplayName(application, 'Loan application');
  const counterpart = applicantCounterpart(application);

  const loanDetails: Record<string, Record<string, unknown>> = extra.loan_type_details || {};
  const subType: string | undefined = (loanDetails.consumer_loan_type?.type || loanDetails.commercial_loan_type?.type) as string | undefined;
  const subTypeLabel = subType
    ? findLoanSubType(subType)?.label || (loanDetails.consumer_loan_type?.label || loanDetails.commercial_loan_type?.label) as string || humanise(subType)
    : null;
  const categoryLabel = subType ? LOAN_CATEGORIES.find((c) => c.value === categoryForSubType(subType))?.label : null;
  const loanLabel = subTypeLabel || LOAN_TYPE_LABELS[application.loan_type] || humanise(application.loan_type);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ids: Record<string, any>[] = Array.isArray(extra.identification) ? extra.identification.filter(Boolean) : [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const employments: Record<string, any>[] = Array.isArray(extra.employments) ? extra.employments.filter(Boolean) : [];
  const idEntry = ids[0] ?? null;
  const emp = employments[0] ?? null;
  const incomes: { income_type?: string; amount?: number; frequency?: string }[] =
    Array.isArray(extra.incomes) ? extra.incomes.filter((i: { amount?: number }) => (i.amount ?? 0) > 0) : [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const realEstate: Record<string, any>[] = Array.isArray(extra.assets?.real_estate) ? extra.assets.real_estate : [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const otherAssets: Record<string, any>[] = Array.isArray(extra.assets?.other) ? extra.assets.other : [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const liabilities: Record<string, any>[] = Array.isArray(extra.liabilities) ? extra.liabilities : [];
  const expenses: Record<string, number> = extra.expenses || {};

  // A person whose profile holds anything prints from it; the application's
  // own older fields then print only for someone without one, so nothing is
  // lost on older files and nothing prints twice.
  const people = (profiles?.people || []).filter((p) => profileHasData(p.profile));
  const profiled = new Set(people.map((p) => p.contact_id));
  const primaryProfiled = !!application.contact_id && profiled.has(application.contact_id);

  const parties = application.additional_applicants || [];
  // On a company application every director is a party; on an individual one
  // the inline applicant is the primary, so only the others are listed.
  const directors = (company ? parties : parties.filter((p) => !p.is_primary)).filter((p) => !p.contact_id || !profiled.has(p.contact_id));
  const guarantors = application.corporate_guarantors || [];
  const conditions = application.approval_conditions || [];
  const brokers = (application.assigned_brokers || []).map((b) => b.full_name).filter(Boolean).join(', ') || application.assigned_broker_name;

  const hasEntity = company || application.business_name || application.business_abn;
  const personHeading = company ? 'Primary contact' : 'Applicant';
  // applicantName returns the entity on a company application; the person
  // block wants the human, so read the inline name directly there.
  const person = company ? personName(application) : applicantName(application, { withTitle: true });

  // The detail groups other than the sub-type picker, with blanks removed.
  const detailGroups = Object.entries(loanDetails)
    .filter(([key, val]) => val && typeof val === 'object' && !['consumer_loan_type', 'commercial_loan_type'].includes(key))
    .map(([key, val]) => [key, flatten('', key, Object.fromEntries(
      // A zero is an unanswered number on these forms.
      Object.entries(val as Record<string, unknown>).filter(([, v]) => v !== 0),
    ), [])] as const)
    .filter(([, fields]) => fields.length > 0);

  // Every expense line, the four standard ones first.
  const expenseFields: Field[] = [
    ...Object.keys(EXPENSE_LABEL),
    ...Object.keys(expenses).filter((k) => !(k in EXPENSE_LABEL)),
  ].map((k): Field => [EXPENSE_LABEL[k] ?? humanise(k), Number(expenses[k]) > 0 && `${money(expenses[k])} / month`]);

  // Asset / liability keys beyond the table's own columns go in its detail.
  const restOf = (row: Record<string, unknown>, used: string[]) => flatten('', '', Object.fromEntries(
    Object.entries(row).filter(([k]) => !used.includes(k)),
  ), []).map(([k, v]) => `${k}: ${v}`);

  // Whatever else is answered on the file, so the export is always complete.
  const appRecord = application as unknown as Record<string, unknown>;
  const otherFields: Field[] = [];
  for (const [k, v] of Object.entries(appRecord)) {
    // Never a token or secret, whatever the API one day adds.
    if (PRINTED_OR_INTERNAL.has(k) || /token|secret|password/i.test(k) || (v !== null && typeof v === 'object')) continue;
    flatten(humanise(k), k, v, otherFields);
  }
  for (const [k, v] of Object.entries(extra)) {
    if (!EXTRA_PRINTED.has(k)) flatten(humanise(k), k, v, otherFields);
  }
  const settlementFields = flatten('', '', parseJson(application.settlement_declarations), []);
  const directDebitFields = flatten('', '', parseJson(application.direct_debit_request), []);

  const summary: [string, string][] = [
    ['Amount', money(application.amount)],
    ['Loan', loanLabel],
    ...(lenderCopy
      ? [
        ['Term', application.loan_term_requested ? `${application.loan_term_requested} months` : ''],
        ['Prepared', formatDate(new Date().toISOString())],
      ] as [string, string][]
      : [
        ['Status', STATUS_LABEL[application.status] || humanise(application.status)],
        ['Created', formatDate(application.created_at)],
      ] as [string, string][]),
  ];

  return (
    // Exactly the PDF's inner page width — html2pdf crops anything wider.
    // overflow:hidden keeps scrollWidth equal to it so the capture isn't shifted.
    <div style={{ background: '#fff', color: '#111', width: A4_PRINT_WIDTH_PX.portrait, paddingBottom: 16, overflow: 'hidden', fontFamily: 'Helvetica, Arial, sans-serif' }}>
      <XpressPrintHeader
        eyebrow={`Loan Application${categoryLabel ? ` · ${categoryLabel}` : ''}`}
        title={headline}
        subtitle={[
          counterpart && `${counterpart.kind === 'person' ? 'Director' : 'Entity'}: ${counterpart.name}${counterpart.extra ? ` +${counterpart.extra}` : ''}`,
          show('business') && guarantors.length > 0 && `Guarantor: ${guarantors.map((g) => g.organization_name).filter(Boolean).join(', ')}`,
          ref,
          !lenderCopy && application.lend_ref && `Lend ref ${application.lend_ref}`,
        ].filter(Boolean).join('  ·  ')}
      />

      <div style={{ padding: `0 ${PRINT_INSET}px` }}>
        {/* At-a-glance strip */}
        <div className="break-inside-avoid" style={{ display: 'flex', border: `1px solid ${LINE}`, borderRadius: 4 }}>
          {summary.map(([k, v], i) => (
            <div key={k} style={{ flex: 1, padding: '8px 12px', borderLeft: i ? `1px solid ${LINE}` : undefined }}>
              <div style={{ fontSize: 8.5, fontWeight: 700, letterSpacing: '0.14em', textTransform: 'uppercase', color: MUTED }}>{k}</div>
              <div style={{ fontSize: k === 'Amount' ? 16 : 11.5, fontWeight: 700, color: NAVY, marginTop: 3 }}>{v || '—'}</div>
            </div>
          ))}
        </div>

        <FieldSection title="The deal" fields={lenderCopy ? [
            ['Broker', brokers],
            ['Applicant type', company ? 'Business / entity' : 'Individual'],
            ['Sale type', application.sale_type && humanise(application.sale_type)],
        ] : [
            ['Broker', brokers],
            ['Referred by', referrer && (referrer.organization_name || referrer.full_name)],
            ['Introduced by', application.referred_by?.name],
            ['Approving lender', application.approval_lender_name],
            ['Term requested', application.loan_term_requested ? `${application.loan_term_requested} months` : null],
            ['Applicant type', company ? 'Business / entity' : 'Individual'],
            ['Engagement', application.client_engagement_model && humanise(application.client_engagement_model)],
            ['Sale type', application.sale_type && humanise(application.sale_type)],
            ['Completed', application.completed_at && `${formatDate(application.completed_at)}${application.completed_by_name ? ` by ${application.completed_by_name}` : ''}`],
            ['Settled', application.settled_at && formatDate(application.settled_at)],
            ['Last updated', application.updated_at && formatDate(application.updated_at)],
            ['Lend ref', application.lend_ref],
            ['Lend owner type', application.lend_owner_type],
            ['Lend send type', application.lend_send_type],
            ['Lend contact', application.lend_who_to_contact],
            ['Cloned from', application.cloned_from_id && `APP-${application.cloned_from_id.replace(/-/g, '').slice(-6).toUpperCase()}`],
        ]} />

        {show('business') && hasEntity && (
          <FieldSection title={company ? 'Borrowing entity' : 'Business'} fields={[
              ['Name', application.business_name],
              ['ABN', application.business_abn && formatAbn(application.business_abn)],
              ['Trading name', application.trading_name],
              ['Structure', application.business_structure && humanise(application.business_structure)],
              ['Registered', application.business_registration_date && formatDate(application.business_registration_date)],
              ['Time trading', application.time_trading],
              ['GST registered', yesNo(application.gst_registered)],
              ['Monthly sales', application.business_monthly_sales ? money(application.business_monthly_sales) : null],
              ['No. of directors', application.num_directors],
              ['Other directors', extra.other_directors as string],
          ]} />
        )}

        {profiles?.entity && <EntityProfilePrint entity={profiles.entity} show={show} />}

        {people.map((p) => <PersonProfilePrint key={p.contact_id} person={p} show={show} />)}

        {show('personal') && !primaryProfiled && <FieldSection title={personHeading} fields={[
              ['Full name', person],
              ['Date of birth', application.applicant_dob && formatDate(application.applicant_dob)],
              ['Email', applicantEmail(application)],
              ['Mobile', application.applicant_mobile],
              ['Gender', application.applicant_gender],
              ['Marital status', application.applicant_marital_status],
              ['Preferred contact', application.preferred_contact_method],
              ['Residency', application.applicant_residency_status],
              ['Visa', [application.applicant_visa_category, application.applicant_visa_number].filter(Boolean).join(' · ')],
              ...ids.flatMap((entry, i): Field[] => {
                const n = ids.length > 1 ? ` ${i + 1}` : '';
                return [
                  [`ID${n}`, [entry.type && humanise(String(entry.type)), entry.number].filter(Boolean).join(' · ')],
                  [`ID${n} issued by`, entry.state || entry.country],
                  [`ID${n} expiry`, entry.expiry_date && formatDate(entry.expiry_date)],
                ];
              }),
              ['ID expiry', !idEntry?.expiry_date && application.id_expiry_date ? formatDate(application.id_expiry_date) : null],
              ['Address', address(application.applicant_address, application.applicant_suburb, application.applicant_state, application.applicant_postcode)],
              ['Living situation', application.residential_status],
              ['Time at address', application.time_at_address],
              ['Dependants', application.applicant_num_dependants],
              ['Partner', company ? null : yesNo(application.has_partner)],
              ['Partner working', company ? null : yesNo(application.partner_working)],
        ]} />}

        {directors.length > 0 && (['personal', 'employment', 'income', 'declarations'] as const).some(show) && (
          <Section title={company ? 'Directors' : 'Other applicants'}>
            {directors.map((p) => (
              <div key={p.id}>
                <Sub>{personName(p) || (show('personal') && p.applicant_email) || (lenderCopy ? 'Name not provided' : 'Invited — not yet completed')}{p.is_primary ? ' (primary)' : ''}</Sub>
                <Fields fields={partyFields(p, show, lenderCopy)} />
              </div>
            ))}
          </Section>
        )}

        {show('business') && guarantors.length > 0 && (
          <Section title="Corporate guarantors">
            {guarantors.map((g) => (
              <div key={g.id}>
                <Sub>{g.organization_name || 'Guarantor'}{g.organization_abn ? ` · ABN ${formatAbn(g.organization_abn)}` : ''}</Sub>
                <Fields fields={[['Signatories', g.signatories.map((s) => personName(s) || s.applicant_email).filter(Boolean).join(', ') || 'None yet']]} />
              </div>
            ))}
          </Section>
        )}

        {!primaryProfiled && <FieldSection title={show('employment') ? 'Employment' : 'Income'} fields={[
            ...(show('employment') ? [
              ['Type', application.employment_category && humanise(application.employment_category)],
              ['Employer', application.employer_name || emp?.employer_name],
              ['Job title', application.job_title || emp?.job_title],
              ['Basis', emp?.employment_type && humanise(emp.employment_type)],
              ['Started', emp?.start_date && formatDate(emp.start_date)],
              ['Industry', application.employer_industry || emp?.industry],
              ['Employer contact', emp?.contact_details],
            ] as Field[] : []),
            ...(show('income') ? [
              ['Gross income', application.gross_income ? money(application.gross_income) : null],
              ['Paid', application.income_frequency],
            ] as Field[] : []),
        ]} />}

        {show('employment') && !primaryProfiled && employments.length > 1 && (
          <Section title="Employment history">
            {employments.slice(1).map((e, i) => (
              <div key={i}>
                <Sub>{e.employer_name || `Previous employment ${i + 1}`}</Sub>
                <Fields fields={flatten('', '', show('income') ? e : Object.fromEntries(Object.entries(e).filter(([k]) => !/income|salary|wage|pay/i.test(k))), [])} />
              </div>
            ))}
          </Section>
        )}

        {show('loan_details') && detailGroups.length > 0 && (
          <Section title="Loan details">
            {detailGroups.map(([group, entries]) => (
              <div key={group}>
                <Sub>{humanise(group)}</Sub>
                <Fields fields={entries} />
              </div>
            ))}
          </Section>
        )}

        {show('income') && !primaryProfiled && incomes.length > 0 && (
          <Section title="Income">
            <Table
              head={['Source', 'Amount', 'Frequency']}
              widths={['50%', '25%', '25%']}
              rows={incomes.map((i) => [i.income_type ? humanise(i.income_type) : '—', money(i.amount), i.frequency ? humanise(i.frequency) : '—'])}
            />
          </Section>
        )}

        {show('expenses') && !primaryProfiled && expenseFields.some(([, v]) => v) && (
          <Section title="Monthly expenses">
            <Fields fields={expenseFields} />
          </Section>
        )}

        {show('financial_position') && !primaryProfiled && (realEstate.length > 0 || otherAssets.length > 0) && (
          <Section title="Assets">
            <Table
              head={['Asset', 'Detail', 'Value', 'Owing']}
              widths={['24%', '44%', '16%', '16%']}
              rows={[
                ...realEstate.map((a, i) => [
                  a.property_type ? humanise(String(a.property_type)) : `Property ${i + 1}`,
                  [a.address, a.ownership_type && `Ownership: ${a.ownership_type}`, a.is_financed === 'yes' && a.lender && `Lender: ${a.lender}`,
                    ...restOf(a, ['property_type', 'address', 'ownership_type', 'is_financed', 'lender', 'estimated_value', 'amount_owing'])].filter(Boolean).join(' · '),
                  money(a.estimated_value),
                  a.is_financed === 'yes' ? money(a.amount_owing) : '',
                ]),
                ...otherAssets.map((a, i) => [
                  a.asset_type ? humanise(String(a.asset_type)) : `Asset ${i + 1}`,
                  [a.description, ...restOf(a, ['asset_type', 'description', 'value'])].filter(Boolean).join(' · '),
                  money(a.value),
                  '',
                ]),
              ]}
            />
          </Section>
        )}

        {show('financial_position') && !primaryProfiled && liabilities.length > 0 && (
          <Section title="Liabilities">
            <Table
              head={['Liability', 'Lender / detail', 'Balance', 'Limit', 'Monthly']}
              widths={['22%', '30%', '16%', '16%', '16%']}
              rows={liabilities.map((l, i) => [
                l.liability_type ? humanise(String(l.liability_type)) : `Liability ${i + 1}`,
                [l.lender, ...restOf(l, ['liability_type', 'lender', 'balance', 'limit', 'monthly_repayment'])].filter(Boolean).join(' · '),
                money(l.balance),
                money(l.limit),
                money(l.monthly_repayment),
              ])}
            />
          </Section>
        )}

        {show('declarations') && <FieldSection title="Declarations" fields={[
              ['Previously declined', yesNo(application.previously_declined)],
              ['Change of circumstances', yesNo(application.change_of_circumstances)],
              ['Emergency contact', show('personal') && application.emergency_contact_name && [
                application.emergency_contact_name,
                application.emergency_contact_relationship && `(${application.emergency_contact_relationship})`,
                application.emergency_contact_phone,
              ].filter(Boolean).join(' ')],
              ['Signed by', application.signature_name],
        ]} />}

        {/* The desk's own: never on the lender's copy. "Other details" is a
            catch-all, so nobody has vetted what lands in it. */}
        {!lenderCopy && conditions.length > 0 && (
          <Section title={`Approval conditions${application.approval_lender_name ? ` — ${application.approval_lender_name}` : ''}`}>
            {[...conditions].sort((a, b) => a.sort_order - b.sort_order).map((c) => (
              <div key={c.id} className="break-inside-avoid" style={{ display: 'flex', gap: 8, padding: '5px 0', borderBottom: `1px solid ${LINE}`, fontSize: 10.5 }}>
                <span style={{ width: 14, flex: 'none', fontWeight: 700, color: c.is_completed ? '#15803d' : MUTED }}>{c.is_completed ? '✓' : '○'}</span>
                <span style={{ flex: 1 }}>{c.text}</span>
              </div>
            ))}
          </Section>
        )}

        {!lenderCopy && <FieldSection title="Settlement declarations" fields={settlementFields} />}
        {!lenderCopy && <FieldSection title="Direct debit request" fields={directDebitFields} />}
        {!lenderCopy && <FieldSection title="Other details" fields={otherFields} />}

        {!lenderCopy && application.notes && (
          <Section title="Application notes">
            <div className="break-inside-avoid" style={{ fontSize: 10.5, color: '#333', whiteSpace: 'pre-wrap', paddingTop: 6 }}>{application.notes}</div>
          </Section>
        )}

        {!lenderCopy && <NotesSections notes={notes ?? []} scratchpad={scratchpad ?? null} />}

        {show('documents') && documents.length > 0 && (
          <Section title={`Documents (${documents.length})`}>
            <Table
              head={['Type', 'File', 'Uploaded', ...(lenderCopy ? [] : ['Verified'])]}
              widths={['28%', lenderCopy ? '56%' : '44%', '16%', '12%']}
              rows={documents.map((d) => [
                DOC_TYPE_LABELS[d.doc_type] || humanise(d.doc_type),
                d.original_filename,
                formatDate(d.uploaded_at),
                ...(lenderCopy ? [] : [<span style={{ fontWeight: 700, color: d.is_verified ? '#15803d' : MUTED }}>{d.is_verified ? 'Yes' : 'No'}</span>]),
              ])}
            />
          </Section>
        )}
      </div>
    </div>
  );
}

/* ── Profiles: each person's (signed copy, else current) and the entity's ── */

function profileHasData(p: ContactProfile): boolean {
  const fp = p.financial_position;
  return p.addresses.length > 0 || p.employments.length > 0 || fp.items.length > 0 || !!fp.notes
    || Object.values(p.income).some((v) => v != null && v !== '')
    || Object.keys(p.expenses.amounts).length > 0
    || p.references.items.some((r) => r.name)
    || Object.values(p.landlord).some((v) => v != null && v !== '')
    || Object.values(p.accountant).some((v) => v != null && v !== '')
    || !!p.personal.gender || !!p.personal.marital_status || p.personal.dependants.length > 0 || !!p.personal.licence_expiry;
}

const span = (from: string | null, to: string | null) => describePeriod({ from_month: from, to_month: to });

export function PersonProfilePrint({ person, show = showAll }: { person: PrintProfiles['people'][number]; show?: Show }) {
  const p = person.profile;
  const b = p.basics;
  const name = [b.first_name, b.middle_name, b.last_name].filter(Boolean).join(' ');
  const addr = historyStatus(p.addresses, null, p.address_history_note);
  const jobs = historyStatus(p.employments, null, p.employment_history_note);
  const fp = p.financial_position;
  const inc = p.income;
  const incomeTotal = [inc.payg_net, inc.business_net, inc.other_net].reduce<number>((n, v) => n + (v ?? 0), 0);
  const refs = p.references.items.filter((r) => r.name);
  const l = p.landlord;
  const a = p.accountant;
  const answered = (o: object) => Object.values(o).some((v) => v != null && v !== '');
  const has = {
    personal: show('personal'),
    addresses: show('personal') && p.addresses.length > 0,
    landlord: show('references') && p.residential_status === 'renting' && answered(l),
    employment: show('employment') && p.employments.length > 0,
    income: show('income') && answered(inc),
    expenses: show('expenses') && expensesTotal(p.expenses.amounts) > 0,
    position: show('financial_position') && (fp.items.length > 0 || !!fp.notes),
    references: show('references') && refs.length > 0,
    accountant: show('references') && answered(a),
  };
  if (!Object.values(has).some(Boolean)) return null;
  return (
    <Section title={`${name} — ${person.role}`}>
      <div className="break-inside-avoid" style={{ fontSize: 9.5, color: MUTED, paddingTop: 5 }}>
        {person.source === 'signed'
          ? `As signed${person.signed_at ? ` on ${formatDate(person.signed_at)}` : ''}.`
          : 'Not signed yet — their profile as it stands now.'}
      </div>

      {has.personal && <Sub>Personal details</Sub>}
      {has.personal && <Fields fields={[
        ['Full name', name],
        ['Date of birth', b.date_of_birth && formatDate(b.date_of_birth)],
        ['Email', b.email],
        ['Mobile', b.phone],
        ['Gender', p.personal.gender && GENDER_LABELS[p.personal.gender]],
        ['Marital status', p.personal.marital_status && MARITAL_LABELS[p.personal.marital_status]],
        ['Dependants', p.personal.dependants.length
          ? `${p.personal.dependants.length}${p.personal.dependants.some((d) => d.date_of_birth) ? ` (born ${p.personal.dependants.map((d) => (d.date_of_birth ? formatDate(d.date_of_birth) : '?')).join(', ')})` : ''}`
          : 'None'],
        ["Driver's licence", [b.drivers_license_number, p.personal.licence_state].filter(Boolean).join(' · ')],
        ['Licence expiry', p.personal.licence_expiry && formatDate(p.personal.licence_expiry)],
        ['Living situation', p.residential_status && RESIDENTIAL_LABELS[p.residential_status]],
      ]} />}

      {has.addresses && (
        <>
          <Sub>Address history{addr.complete ? '' : addr.closedByNote ? ' (short — see note)' : ` (back to ${formatMonth(addr.covered)} of ${formatMonth(addr.required)})`}</Sub>
          <Table head={['Address', 'Period']} widths={['62%', '38%']}
            rows={p.addresses.map((x) => [address(x.address, x.suburb, x.state, x.postcode), span(x.from_month, x.to_month)])} />
          {p.address_history_note && <Note>{p.address_history_note}</Note>}
        </>
      )}

      {has.landlord && (
        <>
          <Sub>Landlord</Sub>
          <Fields fields={[
            ['Agency / owner', l.agency_or_owner],
            ['Contact', [l.contact_name, l.phone].filter(Boolean).join(' · ')],
            ['Renting at', l.address],
            ['Rent', l.rent_amount != null && `${money(monthly(l.rent_amount, l.rent_frequency))} / month${l.rent_frequency && l.rent_frequency !== 'monthly' ? ` (${money(l.rent_amount)} ${FREQUENCY_LABELS[l.rent_frequency]})` : ''}`],
          ]} />
        </>
      )}

      {has.employment && (
        <>
          <Sub>Employment history{jobs.complete ? '' : jobs.closedByNote ? ' (short — see note)' : ` (back to ${formatMonth(jobs.covered)} of ${formatMonth(jobs.required)})`}</Sub>
          <Table head={['Employer', 'Role', 'Period', 'Contact']} widths={['28%', '24%', '24%', '24%']}
            rows={p.employments.map((e) => [
              [e.employer, e.employer_address].filter(Boolean).join(' — '),
              [e.occupation, e.employment_type && EMPLOYMENT_LABELS[e.employment_type]].filter(Boolean).join(', '),
              span(e.from_month, e.to_month),
              [e.employer_contact, e.employer_phone].filter(Boolean).join(' · '),
            ])} />
          {p.employment_history_note && <Note>{p.employment_history_note}</Note>}
        </>
      )}

      {has.income && (
        <>
          <Sub>Monthly income (net){incomeTotal ? ` — ${money(incomeTotal)} / month` : ''}</Sub>
          <Fields fields={[
            ['PAYG job', inc.payg_net != null && money(inc.payg_net)],
            ['Business', inc.business_net != null && [money(inc.business_net), inc.business_details].filter(Boolean).join(' — ')],
            ['Spouse', inc.spouse_net != null && [money(inc.spouse_net), inc.spouse_job].filter(Boolean).join(' — ')],
            ['Other', inc.other_net != null && [money(inc.other_net), inc.other_details].filter(Boolean).join(' — ')],
          ]} />
        </>
      )}

      {has.expenses && (
        <>
          <Sub>Monthly expenses — {money(expensesTotal(p.expenses.amounts))} / month</Sub>
          <Table
            head={['Category', 'Monthly', 'Items']}
            widths={['30%', '16%', '54%']}
            rows={EXPENSE_GROUPS.filter((g) => groupTotal(p.expenses.amounts, g) > 0).map((g) => [
              g.title,
              money(groupTotal(p.expenses.amounts, g)),
              g.items.filter(([k]) => p.expenses.amounts[k]).map(([k, label]) => `${label} ${money(p.expenses.amounts[k])}`).join(' · '),
            ])}
          />
          {p.expenses.notes && <Note>{p.expenses.notes}</Note>}
        </>
      )}

      {has.position && (
        <>
          <Sub>Statement of assets &amp; liabilities</Sub>
          {/* Totals of income and expenses, so it needs both ticked. */}
          {show('income') && show('expenses') && <MonthlyStrip m={monthlySummary(fp, {
            expenses: p.expenses.amounts,
            rentAmount: p.residential_status === 'renting' ? l.rent_amount : null,
            rentFrequency: l.rent_frequency,
          })} />}
          <AssetsLiabilitiesTable sheet={assetsLiabilities(fp)} />
          <div className="break-inside-avoid" style={{ fontSize: 8.5, color: MUTED, paddingTop: 3 }}>Credit cards are counted at their limit.</div>
          {fp.notes && <Note>Notes for the application: {fp.notes}</Note>}
        </>
      )}

      {has.references && (
        <>
          <Sub>Personal references</Sub>
          <Table head={['Name', 'Relationship', 'Contact number', 'Address']} widths={['26%', '20%', '20%', '34%']}
            rows={refs.map((r) => [r.name, r.relationship ?? '', r.phone ?? '', r.address ?? ''])} />
        </>
      )}

      {has.accountant && (
        <>
          <Sub>Accountant</Sub>
          <Fields fields={[['Name', a.name], ['Firm', a.firm], ['Contact number', a.phone], ['Email', a.email]]} />
        </>
      )}
    </Section>
  );
}

export function EntityProfilePrint({ entity: e, show = showAll }: { entity: NonNullable<PrintProfiles['entity']>; show?: Show }) {
  const type = (e.entity_type && ENTITY_TYPE_CONFIG[e.entity_type as keyof typeof ENTITY_TYPE_CONFIG]?.label) || e.abr_entity_type_name;
  const a = e.accountant;
  const accountant = show('references') && Object.values(a).some((v) => v);
  if (!show('business') && !accountant) return null;
  return (
    <Section title={`${e.name} — entity profile`}>
      {show('business') && <Fields fields={[
        ['Entity type', [type, e.trust_type && humanise(e.trust_type)].filter(Boolean).join(' · ')],
        ['ABN', e.abn && [formatAbn(e.abn), e.abn_status].filter(Boolean).join(' · ')],
        ['ACN', e.acn],
        ['ABN active since', e.abn_active_from && formatDate(e.abn_active_from)],
        ['GST', e.gst_registered == null ? null : e.gst_registered ? `Registered${e.gst_from ? ` since ${formatDate(e.gst_from)}` : ''}` : 'Not registered'],
        ['Trading as', e.trading_names.join(', ')],
        ['Industry', e.industry],
      ]} />}
      {show('business') && (e.addresses.length > 0 || e.current_address) && (
        <>
          <Sub>Business address history</Sub>
          <Table head={['Address', 'Period']} widths={['62%', '38%']}
            rows={(e.addresses.length ? e.addresses : [{ address: e.current_address!, from_month: null, to_month: null }])
              .map((x) => [x.address, span(x.from_month, x.to_month)])} />
          {e.address_history_note && <Note>{e.address_history_note}</Note>}
        </>
      )}
      {show('business') && e.people.length > 0 && (
        <>
          <Sub>People</Sub>
          <Table head={['Name', 'Roles']} widths={['45%', '55%']} rows={e.people.map((p) => [p.name, p.role ?? ''])} />
        </>
      )}
      {accountant && (
        <>
          <Sub>Accountant</Sub>
          <Fields fields={[['Firm', a.firm], ['Accountant', a.name], ['Contact number', a.phone], ['Email', a.email], ['Address', a.address]]} />
        </>
      )}
    </Section>
  );
}

/** Who a deal note was shared with beyond the team, when it was. */
function sharedWith(n: ApplicationNote): string | null {
  const out = n.visibility.filter((v) => v === 'client' || v === 'referrer');
  return out.length ? `Shared with ${out.join(' & ')}` : null;
}

/** Every note on the loan, one section per tab in the order the Notes tab
 *  shows them, oldest first. Personal notes are never printed. */
function NotesSections({ notes, scratchpad }: { notes: ApplicationNote[]; scratchpad: Scratchpad | null }) {
  const printable = notes.filter((n) => !n.visibility.includes('personal'));
  return (
    <>
      {NOTE_TABS.map(({ category, label }) => {
        if (category === 'scratchpad') {
          if (!scratchpad?.content.trim()) return null;
          return (
            <Section key={category} title={label}>
              <NoteEntry
                meta={[scratchpad.updated_by_name && `Last edited by ${scratchpad.updated_by_name}`, scratchpad.updated_at && formatDateTime(scratchpad.updated_at)].filter(Boolean).join(' · ')}
                content={scratchpad.content}
              />
            </Section>
          );
        }
        const rows = printable
          .filter((n) => (n.category ?? 'general') === category)
          .sort((a, b) => a.created_at.localeCompare(b.created_at));
        if (!rows.length) return null;
        return (
          <Section key={category} title={`${label} (${rows.length})`}>
            {rows.map((n) => (
              <NoteEntry
                key={n.id}
                meta={[
                  n.author_name || 'Team',
                  formatDateTime(n.created_at),
                  n.updated_at && `edited${n.updated_by_name ? ` by ${n.updated_by_name}` : ''} ${formatDateTime(n.updated_at)}`,
                  n.lender_name && `Lender: ${n.lender_name}`,
                  n.decline_reason && `Reason: ${n.decline_reason}`,
                  n.category === 'lender_qa' && (n.answer?.trim()
                    ? `Answered by ${n.answered_by_name || 'Team'}${n.answered_at ? ` ${formatDateTime(n.answered_at)}` : ''}`
                    : 'Awaiting our answer'),
                  sharedWith(n),
                ].filter(Boolean).join(' · ')}
                content={n.category === 'lender_qa' ? `Q: ${n.content}${n.answer?.trim() ? `\n\nA: ${n.answer}` : ''}` : n.content}
              />
            ))}
          </Section>
        );
      })}
    </>
  );
}

/** One note. Each paragraph is its own avoid block so a long note can still
 *  run across a page break, but never slices a line in half. */
function NoteEntry({ meta, content }: { meta: string; content: string }) {
  const paragraphs = content.split(/\n{2,}/);
  return (
    <div style={{ borderBottom: `1px solid ${LINE}`, padding: '6px 0' }}>
      <div className="break-inside-avoid" style={{ fontSize: 9, color: MUTED, paddingTop: 2 }}>{meta}</div>
      {paragraphs.map((p, i) => (
        <div key={i} className="break-inside-avoid" style={{ fontSize: 10.5, color: '#111', whiteSpace: 'pre-wrap', wordBreak: 'break-word', paddingTop: i ? 6 : 3 }}>{p}</div>
      ))}
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <div className="break-inside-avoid" style={{ fontSize: 9.5, color: '#333', fontStyle: 'italic', paddingTop: 4, whiteSpace: 'pre-wrap' }}>{children}</div>;
}
