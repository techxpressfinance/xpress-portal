import type { CSSProperties, ReactNode } from 'react';
import XpressPrintHeader from './XpressPrintHeader';
import { A4_PRINT_WIDTH_PX, PRINT_INSET } from '../../lib/printPage';
import { DOC_TYPE_LABELS, LOAN_CATEGORIES, LOAN_TYPE_LABELS, STATUS_LABEL, categoryForSubType, findLoanSubType } from '../../lib/constants';
import { applicantCounterpart, applicantDisplayName, applicantEmail, applicantName, isCompanyApplicant } from '../../lib/applicantName';
import { formatAbn } from '../../lib/acn';
import { formatDate } from '../../lib/utils';
import type { Document, LoanApplicant, LoanApplication } from '../../types';

/**
 * The application export: everything on the file, laid out as one Xpress
 * document. Rendered off-screen and captured by html2pdf, so styling is inline
 * (html2canvas can't parse Tailwind's modern colours) and every field row is a
 * block-level `break-inside-avoid` wrapper — html2pdf's avoidance silently
 * fails on grid/flex children, which is what sliced rows across pages before.
 */

const NAVY = '#0d1f3c';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';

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

function partyFields(p: LoanApplicant): Field[] {
  return [
    ['Role', p.role ? humanise(p.role) : null],
    ['Status', p.completed_at ? `Completed ${formatDate(p.completed_at)}` : p.invite_sent_at ? `Invited ${formatDate(p.invite_sent_at)}` : null],
    ['Date of birth', p.applicant_dob ? formatDate(p.applicant_dob) : null],
    ['Gender', p.applicant_gender],
    ['Email', p.applicant_email || p.invite_email],
    ['Mobile', p.applicant_mobile],
    ['Residency', p.applicant_residency_status],
    ['Visa', [p.applicant_visa_category, p.applicant_visa_number].filter(Boolean).join(' · ')],
    ['ID expiry', p.id_expiry_date ? formatDate(p.id_expiry_date) : null],
    ['Marital status', p.applicant_marital_status],
    ['Address', address(p.applicant_address, p.applicant_suburb, p.applicant_state, p.applicant_postcode)],
    ['Employment', p.employment_category ? humanise(p.employment_category) : null],
    ['Employer', p.employer_name],
    ['Job title', p.job_title],
    ['Industry', p.employer_industry],
    ['Gross income', p.gross_income ? money(p.gross_income) : null],
    ['Paid', p.income_frequency],
    ['Previously declined', yesNo(p.previously_declined)],
    ['Change of circumstances', yesNo(p.change_of_circumstances)],
    ['Signed by', p.signature_name && `${p.signature_name}${p.signed_at ? ` · ${formatDate(p.signed_at)}` : ''}`],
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
}: {
  application: LoanApplication;
  documents: Document[];
  referrer: { full_name: string | null; organization_name?: string | null } | null;
}) {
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

  const parties = application.additional_applicants || [];
  // On a company application every director is a party; on an individual one
  // the inline applicant is the primary, so only the others are listed.
  const directors = company ? parties : parties.filter((p) => !p.is_primary);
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
    ['Status', STATUS_LABEL[application.status] || humanise(application.status)],
    ['Created', formatDate(application.created_at)],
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
          guarantors.length > 0 && `Guarantor: ${guarantors.map((g) => g.organization_name).filter(Boolean).join(', ')}`,
          ref,
          application.lend_ref && `Lend ref ${application.lend_ref}`,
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

        <FieldSection title="The deal" fields={[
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

        {hasEntity && (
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

        <FieldSection title={personHeading} fields={[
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
        ]} />

        {directors.length > 0 && (
          <Section title={company ? 'Directors' : 'Other applicants'}>
            {directors.map((p) => (
              <div key={p.id}>
                <Sub>{personName(p) || p.applicant_email || 'Invited — not yet completed'}{p.is_primary ? ' (primary)' : ''}</Sub>
                <Fields fields={partyFields(p)} />
              </div>
            ))}
          </Section>
        )}

        {guarantors.length > 0 && (
          <Section title="Corporate guarantors">
            {guarantors.map((g) => (
              <div key={g.id}>
                <Sub>{g.organization_name || 'Guarantor'}{g.organization_abn ? ` · ABN ${formatAbn(g.organization_abn)}` : ''}</Sub>
                <Fields fields={[['Signatories', g.signatories.map((s) => personName(s) || s.applicant_email).filter(Boolean).join(', ') || 'None yet']]} />
              </div>
            ))}
          </Section>
        )}

        <FieldSection title="Employment" fields={[
              ['Type', application.employment_category && humanise(application.employment_category)],
              ['Employer', application.employer_name || emp?.employer_name],
              ['Job title', application.job_title || emp?.job_title],
              ['Basis', emp?.employment_type && humanise(emp.employment_type)],
              ['Started', emp?.start_date && formatDate(emp.start_date)],
              ['Industry', application.employer_industry || emp?.industry],
              ['Gross income', application.gross_income ? money(application.gross_income) : null],
              ['Paid', application.income_frequency],
              ['Employer contact', emp?.contact_details],
        ]} />

        {employments.length > 1 && (
          <Section title="Employment history">
            {employments.slice(1).map((e, i) => (
              <div key={i}>
                <Sub>{e.employer_name || `Previous employment ${i + 1}`}</Sub>
                <Fields fields={flatten('', '', e, [])} />
              </div>
            ))}
          </Section>
        )}

        {detailGroups.length > 0 && (
          <Section title="Loan details">
            {detailGroups.map(([group, entries]) => (
              <div key={group}>
                <Sub>{humanise(group)}</Sub>
                <Fields fields={entries} />
              </div>
            ))}
          </Section>
        )}

        {incomes.length > 0 && (
          <Section title="Income">
            <Table
              head={['Source', 'Amount', 'Frequency']}
              widths={['50%', '25%', '25%']}
              rows={incomes.map((i) => [i.income_type ? humanise(i.income_type) : '—', money(i.amount), i.frequency ? humanise(i.frequency) : '—'])}
            />
          </Section>
        )}

        {expenseFields.some(([, v]) => v) && (
          <Section title="Monthly expenses">
            <Fields fields={expenseFields} />
          </Section>
        )}

        {(realEstate.length > 0 || otherAssets.length > 0) && (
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

        {liabilities.length > 0 && (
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

        <FieldSection title="Declarations" fields={[
              ['Previously declined', yesNo(application.previously_declined)],
              ['Change of circumstances', yesNo(application.change_of_circumstances)],
              ['Emergency contact', application.emergency_contact_name && [
                application.emergency_contact_name,
                application.emergency_contact_relationship && `(${application.emergency_contact_relationship})`,
                application.emergency_contact_phone,
              ].filter(Boolean).join(' ')],
              ['Signed by', application.signature_name],
        ]} />

        {conditions.length > 0 && (
          <Section title={`Approval conditions${application.approval_lender_name ? ` — ${application.approval_lender_name}` : ''}`}>
            {[...conditions].sort((a, b) => a.sort_order - b.sort_order).map((c) => (
              <div key={c.id} className="break-inside-avoid" style={{ display: 'flex', gap: 8, padding: '5px 0', borderBottom: `1px solid ${LINE}`, fontSize: 10.5 }}>
                <span style={{ width: 14, flex: 'none', fontWeight: 700, color: c.is_completed ? '#15803d' : MUTED }}>{c.is_completed ? '✓' : '○'}</span>
                <span style={{ flex: 1 }}>{c.text}</span>
              </div>
            ))}
          </Section>
        )}

        <FieldSection title="Settlement declarations" fields={settlementFields} />
        <FieldSection title="Direct debit request" fields={directDebitFields} />
        <FieldSection title="Other details" fields={otherFields} />

        {application.notes && (
          <Section title="Notes">
            <div className="break-inside-avoid" style={{ fontSize: 10.5, color: '#333', whiteSpace: 'pre-wrap', paddingTop: 6 }}>{application.notes}</div>
          </Section>
        )}

        {documents.length > 0 && (
          <Section title={`Documents (${documents.length})`}>
            <Table
              head={['Type', 'File', 'Uploaded', 'Verified']}
              widths={['28%', '44%', '16%', '12%']}
              rows={documents.map((d) => [
                DOC_TYPE_LABELS[d.doc_type] || humanise(d.doc_type),
                d.original_filename,
                formatDate(d.uploaded_at),
                <span style={{ fontWeight: 700, color: d.is_verified ? '#15803d' : MUTED }}>{d.is_verified ? 'Yes' : 'No'}</span>,
              ])}
            />
          </Section>
        )}
      </div>
    </div>
  );
}
