import { useMemo, useRef, useState, type ReactNode, type SelectHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import api from '../api/client';
import { useToast } from './Toast';
import { Button, DatePicker, Input } from './ui';
import GuarantorsField from './clients/GuarantorsField';
import { formatDate, getErrorMessage, todayIso } from '../lib/utils';
import { ASSET_NOTES_PLACEHOLDER, ASSET_NOTES_REQUIRED, normaliseVinLines, vinLinesError } from '../lib/vin';
import type {
  CommitmentHolderType, CommitmentSchedule, GuarantorRef, LoanSheetLoan, LoanSheetPreview,
} from '../types';

type FieldType = 'text' | 'number' | 'date' | 'textarea';
const FIELDS: { key: keyof LoanSheetLoan; label: string; type: FieldType }[] = [
  { key: 'lender_name', label: 'Lender', type: 'text' },
  { key: 'identifier', label: 'Application id / Contract no.', type: 'text' },
  { key: 'amount', label: 'Amount financed ($)', type: 'number' },
  { key: 'start_date', label: 'Settled date', type: 'date' },
  { key: 'term_months', label: 'Term (months)', type: 'number' },
  { key: 'end_date', label: 'End date', type: 'date' },
  { key: 'repayment_amount', label: 'Monthly repayment ($)', type: 'number' },
  { key: 'balloon', label: 'Balloon ($)', type: 'number' },
  { key: 'interest_rate', label: 'Rate (% p.a.)', type: 'number' },
  { key: 'brokerage_amount', label: 'Brokerage amount ($)', type: 'number' },
  { key: 'ppsr_charge_number', label: 'PPSR charge no.', type: 'text' },
  { key: 'ppsr_change_number', label: 'PPSR change no.', type: 'text' },
  { key: 'ppsr_organisation_identifier', label: 'Organisation identifier', type: 'text' },
  { key: 'asset_price_ex_gst', label: 'Asset price ex GST ($)', type: 'number' },
  { key: 'gst_claimed', label: 'GST claimed ($)', type: 'number' },
  { key: 'tax_invoice_date', label: 'Tax invoice date', type: 'date' },
  { key: 'asset_description', label: 'Asset details (one per line)', type: 'textarea' },
  { key: 'vin', label: 'VIN (one per line)', type: 'textarea' },
  { key: 'serial_numbers', label: 'Serial / hull no. (one per line)', type: 'textarea' },
  { key: 'identifier_notes', label: 'Asset notes — needed with a serial no.', type: 'textarea' },
  { key: 'notes', label: 'Internal notes', type: 'textarea' },
];
const FIELD = Object.fromEntries(FIELDS.map((f) => [f.key, f])) as Record<string, (typeof FIELDS)[number]>;
const LABEL = 'block text-[11px] font-semibold text-muted-foreground uppercase tracking-wider mb-1.5';

/** A dropdown whose arrow keeps its distance from the edge, at either height. */
function Dropdown({ compact, children, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { compact?: boolean }) {
  return (
    <div className="relative">
      <select {...props} className={`led-input cursor-pointer appearance-none !pr-8 ${compact ? '!h-8 !text-[12.5px]' : '!h-10 !text-[14px]'}`}>
        {children}
      </select>
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground">
        <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

/** One titled group of fields in a loan's form. */
function FieldGroup({ title, cols = 'sm:grid-cols-3', children }: { title: string; cols?: string; children: ReactNode }) {
  return (
    <section className="border-t border-border px-4 py-5 first:border-t-0 sm:px-5">
      <h5 className="mb-3 text-[13px] font-semibold text-foreground">{title}</h5>
      <div className={`grid grid-cols-1 gap-x-4 gap-y-4 ${cols}`}>{children}</div>
    </section>
  );
}

/** A loan as the desk is editing it: every field as typed. */
interface Draft {
  source: LoanSheetLoan;
  include: boolean;
  values: Record<string, string>;
  ours: boolean;
  /** '' until chosen, for a loan the sheet lists as closed. */
  status: '' | 'running' | 'paid_off' | 'sold' | 'refinanced';
  endedOn: string;
  keepDuplicates: boolean;
  guarantors: GuarantorRef[];
}

const toDraft = (loan: LoanSheetLoan): Draft => ({
  source: loan,
  include: loan.include,
  values: Object.fromEntries(FIELDS.map((f) => [f.key, loan[f.key] == null ? '' : String(loan[f.key])])),
  ours: loan.arranged_by_us,
  status: loan.listed_closed ? '' : 'running',
  endedOn: '',
  keepDuplicates: false,
  guarantors: loan.guarantors,
});

const money = (n: number) => n.toLocaleString('en-AU', { style: 'currency', currency: 'AUD' });
const assetIds = (d: Draft) => [
  ...(d.values.vin ?? '').split('\n').map((v) => v.replace(/\s+/g, '').toUpperCase()).filter(Boolean).map((v) => `VIN ${v}`),
  ...(d.values.serial_numbers ?? '').split('\n').map((v) => v.replace(/\s+/g, '').toUpperCase()).filter(Boolean).map((v) => `Serial ${v}`),
];

/** What stops this loan being saved, on its own. */
function blockersOf(d: Draft): string[] {
  const out: string[] = [];
  if (!d.values.lender_name.trim()) out.push('Enter the lender');
  if (d.values.amount.trim() === '') out.push('Enter the amount financed');
  const badVin = vinLinesError(d.values.vin);
  if (badVin) out.push(badVin);
  if (d.values.serial_numbers.trim() && !d.values.identifier_notes.trim()) out.push(ASSET_NOTES_REQUIRED);
  if (d.status === '') out.push('Choose whether it is running, paid off, sold or refinanced');
  else if (d.status !== 'running' && !d.endedOn) out.push('Choose the date it ended');
  return out;
}

type Group = 'attention' | 'existing' | 'ready' | 'left_out';
const GROUPS: { key: Group; title: string; hint: string }[] = [
  { key: 'attention', title: 'Check these first', hint: 'Something in the sheet is missing or looks wrong.' },
  { key: 'ready', title: 'Ready', hint: 'Read cleanly from the sheet.' },
  { key: 'existing', title: 'Already in the portal', hint: 'Same VIN or contract number as a loan on record. Tick one only if it is a different loan.' },
  { key: 'left_out', title: 'Not loans', hint: 'PPSR registrations with no figures, and rows listed twice.' },
];

/**
 * Import a client's loan spreadsheet: upload, check every loan it found, save
 * the ticked ones together. Reading and checking happen on the server
 * (services/loan_sheet_import.py); nothing is stored until Import is pressed.
 */
export default function LoanSheetImportModal({ base, holderType, holderId, holderName, onClose, onImported }: {
  base: string;
  holderType: CommitmentHolderType;
  holderId: string;
  holderName: string;
  onClose: () => void;
  onImported: (schedule: CommitmentSchedule, count: number) => void;
}) {
  const { toast } = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<LoanSheetPreview | null>(null);
  const [tab, setTab] = useState(0);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [reading, setReading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  // What the server refused, by loan; cleared as that loan is edited.
  const [refused, setRefused] = useState<Record<string, { message: string; duplicate: boolean }>>({});

  const showTab = (data: LoanSheetPreview, index: number) => {
    setTab(index);
    setDrafts(data.sheets[index].loans.map(toDraft));
    setOpen(new Set());
    setRefused({});
  };

  const read = async (file: File | undefined) => {
    if (!file) return;
    setReading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const { data } = await api.post<LoanSheetPreview>(`${base}/import/preview`, form);
      setPreview(data);
      showTab(data, Math.max(0, data.sheets.findIndex((s) => s.loans.length > 0)));
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to read the spreadsheet'), 'error');
    } finally {
      setReading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const patch = (key: string, change: (d: Draft) => Draft) => {
    setDrafts((all) => all.map((d) => (d.source.key === key ? change(d) : d)));
    setRefused((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== key)));
  };
  const setValue = (key: string, field: string, value: string) =>
    patch(key, (d) => ({ ...d, values: { ...d.values, [field]: value } }));
  /** A lender spelling is usually wrong on every one of its loans. */
  const applySuggestion = (d: Draft, field: string, value: string) => {
    if (field !== 'lender_name') { setValue(d.source.key, field, value); return; }
    const was = d.values.lender_name;
    setDrafts((all) => all.map((x) => (x.values.lender_name === was ? { ...x, values: { ...x.values, lender_name: value } } : x)));
  };

  // Everything standing in the way of a save, per ticked loan.
  const blockers = useMemo(() => {
    const live = drafts.filter((d) => d.include && d.status === 'running');
    const carriers = new Map<string, Draft[]>();
    for (const d of live) for (const id of new Set(assetIds(d))) carriers.set(id, [...(carriers.get(id) ?? []), d]);
    const out: Record<string, { text: string; duplicate?: boolean }[]> = {};
    for (const d of drafts) {
      if (!d.include) continue;
      const list: { text: string; duplicate?: boolean }[] = blockersOf(d).map((text) => ({ text }));
      if (d.status === 'running') {
        for (const id of new Set(assetIds(d))) {
          const others = (carriers.get(id) ?? []).filter((o) => o !== d && !o.keepDuplicates);
          if (others.length && !d.keepDuplicates) {
            list.push({
              text: `${id} is on two running loans (row ${others.map((o) => o.source.row).join(', ')} too) — correct it, mark the earlier loan as ended, or keep both`,
              duplicate: true,
            });
          }
        }
      }
      const no = refused[d.source.key];
      if (no) list.push({ text: no.message, duplicate: no.duplicate });
      if (list.length) out[d.source.key] = list;
    }
    return out;
  }, [drafts, refused]);

  // Grouped by how the loan was read, so a row stays put while it is edited.
  const groupOf = (loan: LoanSheetLoan): Group => {
    if (loan.existing.length) return 'existing';
    if (!loan.include) return 'left_out';
    return loan.issues.length || blockersOf(toDraft(loan)).length ? 'attention' : 'ready';
  };

  const ticked = drafts.filter((d) => d.include);
  const blocked = Object.keys(blockers).length;
  const total = ticked.reduce((sum, d) => sum + (Number(d.values.amount) || 0), 0);

  const save = async () => {
    if (!ticked.length || !preview) return;
    if (blocked) {
      setOpen((o) => new Set([...o, ...Object.keys(blockers)]));
      document.getElementById(`loan-${Object.keys(blockers)[0]}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      toast(`${blocked} loan${blocked === 1 ? ' needs' : 's need'} fixing first, or untick ${blocked === 1 ? 'it' : 'them'}`, 'error');
      return;
    }
    const loans = ticked.map((d) => {
      const body: Record<string, unknown> = { key: d.source.key };
      for (const f of FIELDS) {
        const v = d.values[f.key].trim();
        body[f.key] = v === '' ? null : f.type === 'number' ? Number(v) : v;
      }
      return {
        ...body,
        repayment_frequency: 'monthly',
        arranged_by_us: d.ours,
        contract_status: d.status || 'running',
        ...(d.status !== 'running' && d.endedOn ? { ended_on: d.endedOn } : {}),
        ...(d.guarantors.length ? { guarantor_contact_ids: d.guarantors.map((g) => g.id) } : {}),
        keep_duplicates: d.keepDuplicates,
      };
    });
    setSaving(true);
    try {
      const { data } = await api.post<{ imported: number; schedule: CommitmentSchedule }>(
        `${base}/import`, { file_name: preview.file_name, loans },
      );
      onImported(data.schedule, data.imported);
    } catch (err) {
      const detail = (err as { response?: { data?: { detail?: {
        code?: string; message?: string; problems?: { key: string; message: string; duplicate?: boolean }[];
      } } } }).response?.data?.detail;
      if (detail?.code === 'import_problems' && detail.problems?.length) {
        setRefused(Object.fromEntries(detail.problems.map((p) => [p.key, { message: p.message, duplicate: !!p.duplicate }])));
        setOpen((o) => new Set([...o, ...detail.problems!.map((p) => p.key)]));
        toast(detail.message ?? 'Nothing was saved', 'error');
      } else {
        toast(getErrorMessage(err, 'Failed to import the loans'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const toggleOpen = (key: string) => setOpen((o) => {
    const next = new Set(o);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  const renderLoan = (d: Draft) => {
    const { source } = d;
    const id = source.key;
    const stops = blockers[id] ?? [];
    const isOpen = open.has(id);
    const canKeep = d.keepDuplicates || stops.some((s) => s.duplicate);
    // A suggestion taken is a problem dealt with.
    const issues = source.issues.filter((i) => !(i.field && i.value && d.values[i.field] === i.value));
    const field = (key: keyof LoanSheetLoan, span = '') => {
      const f = FIELD[key];
      return (
        <div key={key} className={span}>
          <label className={LABEL} htmlFor={`${id}-${key}`}>{f.label}</label>
          {f.type === 'textarea' ? (
            <textarea
              id={`${id}-${key}`}
              className="led-input !h-auto min-h-[76px] resize-y !px-3 !py-2 !text-[14px] leading-snug"
              placeholder={key === 'identifier_notes' ? ASSET_NOTES_PLACEHOLDER : undefined}
              value={d.values[key]}
              onChange={(e) => setValue(id, key, key === 'vin' ? normaliseVinLines(e.target.value) : e.target.value)}
            />
          ) : f.type === 'date' ? (
            <DatePicker id={`${id}-${key}`} value={d.values[key]} onChange={(v) => setValue(id, key, v)} />
          ) : (
            <Input
              id={`${id}-${key}`}
              type={f.type}
              step={f.type === 'number' ? 'any' : undefined}
              min={f.type === 'number' ? 0 : undefined}
              value={d.values[key]}
              onChange={(e) => setValue(id, key, e.target.value)}
            />
          )}
        </div>
      );
    };
    return (
      <div key={id} id={`loan-${id}`} className="border-b border-border py-4 last:border-b-0">
        <div className={`flex items-start gap-3 ${d.include ? '' : 'opacity-60'}`}>
          <input
            type="checkbox"
            aria-label={`Import the loan on row ${source.row}`}
            checked={d.include}
            onChange={(e) => patch(id, (x) => ({ ...x, include: e.target.checked }))}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--led-ink)]"
          />
          <div className="min-w-0 flex-1">
            <div className="sm:flex sm:items-start sm:gap-5">
              <button type="button" onClick={() => toggleOpen(id)} aria-expanded={isOpen} className="block w-full min-w-0 text-left sm:w-auto sm:flex-1">
                <span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[13.5px] leading-5">
                  <span className="font-semibold text-foreground">{d.values.lender_name || 'No lender'}</span>
                  <span className="text-muted-foreground">{d.values.identifier || 'No contract no.'}</span>
                  <span className="text-[12px] text-muted-foreground">Row {source.row}</span>
                </span>
                <span className="mt-1 block truncate text-[12.5px] leading-5 text-muted-foreground">
                  {[
                    d.values.start_date && formatDate(d.values.start_date),
                    d.values.repayment_amount && `${money(Number(d.values.repayment_amount))} a month`,
                    d.values.asset_description.split('\n').join('; '),
                  ].filter(Boolean).join(' · ')}
                </span>
              </button>
              {/* Fixed widths, so the columns line up from one loan to the next. */}
              <div className="mt-2.5 flex shrink-0 items-center gap-3 sm:-mt-1.5">
                <span className="mr-auto text-[13.5px] font-semibold tabular-nums sm:mr-1 sm:w-[112px] sm:text-right">
                  {d.values.amount.trim() === '' ? 'No amount' : money(Number(d.values.amount))}
                </span>
                <div className="w-[138px]">
                  <Dropdown
                    compact
                    aria-label="Who arranged it"
                    value={d.ours ? 'ours' : 'other'}
                    onChange={(e) => patch(id, (x) => ({ ...x, ours: e.target.value === 'ours' }))}
                    title={`Read as ${source.arranged_by_us ? 'ours' : 'another broker’s'}: ${source.arranged_reason}`}
                  >
                    <option value="ours">Ours</option>
                    <option value="other">Other / direct</option>
                  </Dropdown>
                </div>
                <Button type="button" variant="secondary" size="sm" className="!h-8 w-[60px] justify-center" onClick={() => toggleOpen(id)}>{isOpen ? 'Close' : 'Edit'}</Button>
              </div>
            </div>
            {(stops.length > 0 || canKeep || issues.length > 0 || source.existing.length > 0) && (
              <ul className="mt-2 space-y-1.5 text-[12.5px] leading-5">
                {stops.map((s) => <li key={s.text} role="alert" className="font-medium text-[var(--led-danger)]">{s.text}</li>)}
                {canKeep && (
                  <li>
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={d.keepDuplicates}
                        onChange={(e) => patch(id, (x) => ({ ...x, keepDuplicates: e.target.checked }))}
                        className="h-3.5 w-3.5 accent-[var(--led-ink)]"
                      />
                      Keep both loans running with the same asset
                    </label>
                  </li>
                )}
                {issues.map((issue) => (
                  <li key={issue.text} className="text-[var(--led-warning)]">
                    {issue.text}
                    {issue.field && issue.value && (
                      <button type="button" onClick={() => applySuggestion(d, issue.field!, issue.value!)} className="ml-2 font-semibold underline underline-offset-2">
                        Use {issue.field.endsWith('_date') ? formatDate(issue.value) : issue.value}
                      </button>
                    )}
                  </li>
                ))}
                {source.existing.map((e, i) => (
                  <li key={i} className="text-muted-foreground">
                    Matches {e.holder_name} · {e.lender_name}{e.contract_number ? ` · ${e.contract_number}` : ''} · {money(e.amount)}{e.closed ? ' (closed)' : ''} — {e.why}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        {isOpen && (
          <div className="mt-4 rounded-[10px] border border-border bg-card sm:ml-7">
            <FieldGroup title="Loan">
              {field('lender_name')}
              {field('identifier')}
              {field('amount')}
              {field('start_date')}
              {field('term_months')}
              {field('end_date')}
              <div>
                <label className={LABEL} htmlFor={`${id}-status`}>Status</label>
                <Dropdown id={`${id}-status`} value={d.status} onChange={(e) => patch(id, (x) => ({ ...x, status: e.target.value as Draft['status'] }))}>
                  {d.status === '' && <option value="">Choose…</option>}
                  <option value="running">Running</option>
                  <option value="paid_off">Paid off</option>
                  <option value="sold">Sold</option>
                  <option value="refinanced">Refinanced</option>
                </Dropdown>
              </div>
              {d.status !== '' && d.status !== 'running' && (
                <div>
                  <label className={LABEL} htmlFor={`${id}-ended`}>Date ended *</label>
                  <DatePicker id={`${id}-ended`} value={d.endedOn} max={todayIso()} min={d.values.start_date || undefined} onChange={(v) => patch(id, (x) => ({ ...x, endedOn: v }))} />
                </div>
              )}
            </FieldGroup>
            <FieldGroup title="Repayments" cols="sm:grid-cols-2 lg:grid-cols-4">
              {field('repayment_amount')}
              {field('balloon')}
              {field('interest_rate')}
              {field('brokerage_amount')}
            </FieldGroup>
            <FieldGroup title="Asset">
              {field('asset_description')}
              {field('vin')}
              {field('serial_numbers')}
              {field('identifier_notes', 'sm:col-span-3')}
              {field('asset_price_ex_gst')}
              {field('gst_claimed')}
              {field('tax_invoice_date')}
            </FieldGroup>
            <FieldGroup title="PPSR">
              {field('ppsr_charge_number')}
              {field('ppsr_change_number')}
              {field('ppsr_organisation_identifier')}
            </FieldGroup>
            <FieldGroup title="Guarantors and notes" cols="">
              <div>
                <label className={LABEL} htmlFor={`${id}-guarantors`}>Guaranteed by</label>
                <GuarantorsField
                  id={`${id}-guarantors`}
                  value={d.guarantors}
                  excludeContactIds={holderType === 'contact' ? [holderId] : []}
                  onChange={(next) => patch(id, (x) => ({ ...x, guarantors: next }))}
                />
              </div>
              {field('notes')}
            </FieldGroup>
          </div>
        )}
      </div>
    );
  };

  return createPortal(
    <div className="fixed inset-0 flex items-end sm:items-center justify-center sm:p-4" style={{ zIndex: 'var(--z-modal)' }}>
      {/* Clicking outside closes only while there is nothing to lose. */}
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={preview ? undefined : onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="loan-import-title"
        className={`relative flex max-h-[92vh] w-full flex-col rounded-t-[10px] border border-border bg-background shadow-xl sm:rounded-[10px] ${preview ? 'max-w-[1040px]' : 'max-w-[560px]'}`}
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <div className="border-b border-border px-6 py-4">
          <h3 id="loan-import-title" className="text-[17px] font-semibold text-foreground">Import loans for {holderName}</h3>
          <p className="mt-0.5 text-[12.5px] text-muted-foreground">
            {preview ? `${preview.file_name} · nothing is saved until you press Import.` : 'Choose the client’s loan sheet. You’ll check every loan before anything is saved.'}
          </p>
        </div>

        {!preview ? (
          <div className="p-6">
            <input ref={fileRef} type="file" accept=".xlsx" className="hidden" onChange={(e) => void read(e.target.files?.[0])} />
            <button
              type="button"
              disabled={reading}
              onClick={() => fileRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => { e.preventDefault(); setDragging(false); void read(e.dataTransfer.files?.[0]); }}
              className={`w-full rounded-lg border-2 border-dashed px-4 py-10 text-center text-sm ${dragging ? 'border-[var(--led-ink)] bg-secondary/60' : 'border-border hover:bg-secondary/40'}`}
            >
              {reading ? 'Reading the sheet…' : <><span className="font-semibold">Choose an Excel file</span> or drop it here (.xlsx)</>}
            </button>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto px-6 py-5">
            {preview.sheets.length > 1 && (
              <div className="mb-7 max-w-[420px]">
                <label className={LABEL} htmlFor="loan-import-tab">Tab for {holderName}</label>
                <Dropdown id="loan-import-tab" value={String(tab)} onChange={(e) => showTab(preview, Number(e.target.value))}>
                  {preview.sheets.map((s, i) => (
                    <option key={i} value={i} disabled={!s.loans.length}>{s.name} ({s.loans.length} loan{s.loans.length === 1 ? '' : 's'})</option>
                  ))}
                </Dropdown>
                <p className="mt-1.5 text-[12.5px] text-muted-foreground">Only this tab is imported. Changing tab drops your edits.</p>
              </div>
            )}
            {GROUPS.map((g) => {
              const rows = drafts.filter((d) => groupOf(d.source) === g.key);
              if (!rows.length) return null;
              return (
                <section key={g.key} className="mb-8 last:mb-0">
                  <h4 className="text-[14px] font-semibold">{g.title} <span className="font-normal text-muted-foreground">({rows.length})</span></h4>
                  <p className="mt-0.5 text-[12.5px] text-muted-foreground">{g.hint}</p>
                  <div className="mt-3 border-t border-border">{rows.map(renderLoan)}</div>
                </section>
              );
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-6 py-3">
          {preview && (
            <p className="mr-auto text-[13px]">
              <strong className="tabular-nums">{ticked.length}</strong> loan{ticked.length === 1 ? '' : 's'} · <strong className="tabular-nums">{money(total)}</strong>
              <span className="text-muted-foreground"> · {ticked.filter((d) => d.ours).length} ours, {ticked.filter((d) => !d.ours).length} other</span>
              {blocked > 0 && <span className="font-medium text-[var(--led-danger)]"> · {blocked} to fix</span>}
            </p>
          )}
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          {preview && <Button type="button" variant="secondary" onClick={() => setPreview(null)} disabled={saving}>Choose another file</Button>}
          {preview && <Button type="button" onClick={() => void save()} loading={saving} disabled={!ticked.length}>Import {ticked.length} loan{ticked.length === 1 ? '' : 's'}</Button>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
