import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../api/client';
import { useToast } from './Toast';
import { Button, DatePicker, Input } from './ui';
import { Dropdown, FieldGroup } from './importFields';
import { formatDate, getErrorMessage } from '../lib/utils';
import { BROKERAGE_NAME } from '../lib/constants';
import { ASSET_NOTES_PLACEHOLDER, ASSET_NOTES_REQUIRED, vinLinesError } from '../lib/vin';
import IdentifierFields from './IdentifierFields';
import type { CommitmentRow, CommitmentSchedule, PpsrPreview, PpsrRegistration } from '../types';

type FieldType = 'text' | 'number' | 'date' | 'textarea';
const FIELDS = {
  ppsr_charge_number: { label: 'PPSR charge no.', type: 'text' },
  ppsr_change_number: { label: 'PPSR change no.', type: 'text' },
  ppsr_organisation_identifier: { label: 'Organisation identifier (lender ACN)', type: 'text' },
  vin: { label: 'VIN', type: 'textarea' },
  asset_description: { label: 'Asset details', type: 'textarea' },
  lender_name: { label: 'Lender', type: 'text' },
  identifier: { label: 'Contract no.', type: 'text' },
  amount: { label: 'Amount financed ($)', type: 'number' },
  start_date: { label: 'Settled date', type: 'date' },
  end_date: { label: 'End date', type: 'date' },
  repayment_amount: { label: 'Monthly repayment ($)', type: 'number' },
  serial_numbers: { label: 'Serial / hull no.', type: 'textarea' },
  identifier_notes: { label: 'Asset notes — needed with a serial no.', type: 'textarea' },
  notes: { label: 'Internal notes', type: 'textarea' },
} satisfies Record<string, { label: string; type: FieldType }>;
type FieldKey = keyof typeof FIELDS;
/** What a registration adds to a loan already on the schedule; the rest is for a new line. */
const ON_A_LOAN: FieldKey[] = ['ppsr_charge_number', 'ppsr_change_number', 'ppsr_organisation_identifier', 'vin', 'asset_description'];
const LABEL = 'block text-[11px] font-semibold text-muted-foreground uppercase tracking-wider mb-1.5';
const MAX_FILES = 20;

interface Draft {
  /** Unique across the certificates open. */
  id: string;
  source: PpsrRegistration;
  include: boolean;
  /** '' = a new line. */
  lineId: string;
  ours: boolean;
  values: Record<FieldKey, string>;
  keepDuplicates: boolean;
  /** Loans the save found it on already; sent back once the desk keeps both. */
  matches: string[];
}
interface Certificate { id: string; name: string; scanned: boolean; url: string; drafts: Draft[] }

const money = (n: number) => n.toLocaleString('en-AU', { style: 'currency', currency: 'AUD' });

function toDraft(source: PpsrRegistration, file: string): Draft {
  const read = source as unknown as Partial<Record<FieldKey, string | null>>;
  return {
    id: `${file}-${source.key}`,
    source,
    include: source.include,
    lineId: source.line_id ?? '',
    ours: false,
    values: Object.fromEntries(Object.keys(FIELDS).map((k) => [k, read[k as FieldKey] ?? ''])) as Record<FieldKey, string>,
    keepDuplicates: false,
    matches: [],
  };
}

function blockersOf(d: Draft): string[] {
  const out: string[] = [];
  if (!d.values.ppsr_charge_number.trim()) out.push('Enter the charge number');
  const badVin = vinLinesError(d.values.vin);
  if (badVin) out.push(badVin);
  if (d.lineId) return out;
  if (!d.values.lender_name.trim()) out.push('Enter the lender');
  if (d.values.amount.trim() === '') out.push('Enter the amount financed, or choose the loan it belongs to');
  if (d.values.serial_numbers.trim() && !d.values.identifier_notes.trim()) out.push(ASSET_NOTES_REQUIRED);
  return out;
}

const loanLabel = (row: CommitmentRow) => [
  row.lender_name, row.contract_number, money(row.amount), row.settled_date && formatDate(row.settled_date),
  (row.vin ?? '').split('\n')[0],
].filter(Boolean).join(' · ');

/**
 * Fill the PPSR schedule from search certificates: choose the files, check each
 * registration against the certificate, save the ticked ones together. Reading
 * and matching happen on the server (services/ppsr_certificate.py); nothing is
 * stored until Save is pressed.
 */
export default function PpsrImportModal({ base, holderName, schedule, onClose, onImported }: {
  base: string;
  holderName: string;
  schedule: CommitmentSchedule;
  onClose: () => void;
  onImported: (schedule: CommitmentSchedule, added: number, updated: number) => void;
}) {
  const { toast } = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [certificates, setCertificates] = useState<Certificate[]>([]);
  const [unread, setUnread] = useState<{ name: string; message: string }[]>([]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [reading, setReading] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  // What the server refused, by registration; cleared as it is edited.
  const [refused, setRefused] = useState<Record<string, { message: string; duplicate: boolean }>>({});
  const urls = useRef<string[]>([]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const loans = useMemo(() => schedule.sections.flatMap((s) => s.rows), [schedule]);
  const loanOf = (id: string) => loans.find((l) => l.id === id) ?? schedule.closed.find((l) => l.id === id);

  const read = async (files: FileList | null | undefined) => {
    const chosen = Array.from(files ?? []);
    if (!chosen.length || reading) return;
    if (chosen.length > MAX_FILES) { toast(`Choose up to ${MAX_FILES} certificates at a time`, 'error'); return; }
    const failed: { name: string; message: string }[] = [];
    for (const [i, file] of chosen.entries()) {
      setReading(chosen.length > 1 ? `Reading ${i + 1} of ${chosen.length}…` : 'Reading the certificate…');
      try {
        const form = new FormData();
        form.append('file', file);
        const { data } = await api.post<PpsrPreview>(`${base}/ppsr/preview`, form);
        const url = URL.createObjectURL(file);
        urls.current.push(url);
        const id = String(urls.current.length);
        const drafts = data.registrations.map((r) => toDraft(r, id));
        setCertificates((all) => [...all, { id, name: data.file_name, scanned: data.scanned, url, drafts }]);
      } catch (err) {
        failed.push({ name: file.name, message: getErrorMessage(err, 'Could not be read') });
      }
    }
    setUnread(failed);
    setReading(null);
    if (fileRef.current) fileRef.current.value = '';
  };

  const patch = (id: string, change: (d: Draft) => Draft) => {
    setCertificates((all) => all.map((c) => ({ ...c, drafts: c.drafts.map((d) => (d.id === id ? change(d) : d)) })));
    setRefused((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== id)));
  };
  const setValue = (id: string, key: FieldKey, value: string) =>
    patch(id, (d) => ({ ...d, values: { ...d.values, [key]: value } }));

  const drafts = certificates.flatMap((c) => c.drafts);
  const ticked = drafts.filter((d) => d.include);
  const stopsFor = (d: Draft) => [
    ...(d.include ? blockersOf(d) : []),
    ...(d.include && refused[d.id] ? [refused[d.id].message] : []),
  ];
  const blocked = ticked.filter((d) => stopsFor(d).length);

  const save = async () => {
    if (!ticked.length) return;
    if (blocked.length) {
      setOpen((o) => new Set([...o, ...blocked.map((d) => d.id)]));
      document.getElementById(`ppsr-${blocked[0].id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      toast(`${blocked.length} registration${blocked.length === 1 ? ' needs' : 's need'} fixing first, or untick ${blocked.length === 1 ? 'it' : 'them'}`, 'error');
      return;
    }
    const registrations = ticked.map((d) => {
      const keys = d.lineId ? ON_A_LOAN : (Object.keys(FIELDS) as FieldKey[]);
      const body = Object.fromEntries(keys.map((k) => {
        const v = d.values[k].trim();
        return [k, v === '' ? null : FIELDS[k].type === 'number' ? Number(v) : v];
      }));
      return {
        ...body,
        key: d.id,
        keep_duplicates: d.keepDuplicates,
        known_matches: d.keepDuplicates ? d.matches : [],
        ...(d.lineId ? { line_id: d.lineId, lender_name: undefined } : { repayment_frequency: 'monthly', arranged_by_us: d.ours }),
      };
    });
    setSaving(true);
    try {
      const { data } = await api.post<{ added: number; updated: number; schedule: CommitmentSchedule }>(
        `${base}/ppsr`, { file_names: certificates.map((c) => c.name).slice(0, 50), registrations },
      );
      onImported(data.schedule, data.added, data.updated);
    } catch (err) {
      const detail = (err as { response?: { data?: { detail?: {
        code?: string; message?: string; problems?: { key: string; message: string; duplicate?: boolean; existing?: { id: string }[] }[];
      } } } }).response?.data?.detail;
      if (detail?.code === 'import_problems' && detail.problems?.length) {
        const found = new Map(detail.problems.map((p) => [p.key, (p.existing ?? []).map((e) => e.id)]));
        setCertificates((all) => all.map((c) => ({
          ...c, drafts: c.drafts.map((d) => ({ ...d, matches: [...d.matches, ...(found.get(d.id) ?? [])] })),
        })));
        setRefused(Object.fromEntries(detail.problems.map((p) => [p.key, { message: p.message, duplicate: !!p.duplicate }])));
        toast(detail.message ?? 'Nothing was saved', 'error');
      } else {
        toast(getErrorMessage(err, 'Failed to save the registrations'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const toggleOpen = (id: string) => setOpen((o) => {
    const next = new Set(o);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const renderRegistration = (d: Draft) => {
    const { source, id } = d;
    const isOpen = open.has(id);
    const stops = stopsFor(d);
    const loan = d.lineId ? loanOf(d.lineId) : undefined;
    const canKeep = d.keepDuplicates || !!refused[id]?.duplicate;
    // What was said about the loan it matched no longer holds once another is chosen.
    const issues = source.issues.filter((i) => !(i.field && i.value && d.values[i.field as FieldKey] === i.value)
      && !(i.field === 'line_id' && d.lineId !== source.line_id)
      && !(d.lineId && ['lender_name', 'start_date', 'end_date', 'identifier_notes'].includes(i.field ?? '')));
    if (loan?.ppsr_charge_number && d.lineId !== source.line_id) {
      issues.push({ text: `That loan already has charge ${loan.ppsr_charge_number} — ticking this adds a second`, field: null, value: null });
    }
    const field = (key: FieldKey, span = '') => {
      const f: { label: string; type: FieldType } = FIELDS[key];
      const props = { id: `${id}-${key}`, value: d.values[key] };
      return (
        <div key={key} className={span}>
          <label className={LABEL} htmlFor={props.id}>{f.label}</label>
          {key === 'vin' || key === 'serial_numbers' ? (
            <IdentifierFields {...props} kind={key === 'vin' ? 'vin' : 'serial'} onChange={(v) => setValue(id, key, v)} />
          ) : f.type === 'textarea' ? (
            <textarea
              {...props}
              className="led-input !h-auto min-h-[60px] resize-y !px-3 !py-2 !text-[14px] leading-snug"
              placeholder={key === 'identifier_notes' ? ASSET_NOTES_PLACEHOLDER : undefined}
              onChange={(e) => setValue(id, key, e.target.value)}
            />
          ) : f.type === 'date' ? (
            <DatePicker {...props} onChange={(v) => setValue(id, key, v)} />
          ) : (
            <Input
              {...props}
              type={f.type}
              step={f.type === 'number' ? 'any' : undefined}
              min={f.type === 'number' ? 0 : undefined}
              onChange={(e) => setValue(id, key, e.target.value)}
            />
          )}
        </div>
      );
    };
    return (
      <div key={id} id={`ppsr-${id}`} className="border-b border-border py-4 last:border-b-0">
        <div className="flex items-start gap-3">
          <input
            type="checkbox"
            aria-label={`Save registration ${source.row}`}
            checked={d.include}
            onChange={(e) => patch(id, (x) => ({ ...x, include: e.target.checked }))}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--led-ink)]"
          />
          <div className="min-w-0 flex-1">
            <div className={`sm:flex sm:items-start sm:gap-5 ${d.include ? '' : 'opacity-60'}`}>
              <button type="button" onClick={() => toggleOpen(id)} aria-expanded={isOpen} className="block w-full min-w-0 text-left sm:w-auto sm:flex-1">
                <span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[13.5px] leading-5">
                  <span className="font-semibold tabular-nums text-foreground">{d.values.ppsr_charge_number || 'No charge number'}</span>
                  <span className="text-muted-foreground">{d.values.lender_name || 'No lender'}</span>
                </span>
                <span className="mt-1 block text-[12.5px] leading-5 text-muted-foreground">
                  {[
                    source.start_date && `Registered ${formatDate(source.start_date)}`,
                    source.registration_end && `ends ${formatDate(source.registration_end)}`,
                    d.values.vin.split('\n').filter(Boolean).join(', '),
                    d.values.asset_description.split('\n').join('; ') || source.collateral,
                  ].filter(Boolean).join(' · ')}
                </span>
              </button>
              <Button type="button" variant="secondary" size="sm" className="mt-2 !h-8 w-[60px] shrink-0 justify-center sm:mt-0" onClick={() => toggleOpen(id)}>{isOpen ? 'Close' : 'Edit'}</Button>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <div className="w-full max-w-[460px]">
                <Dropdown compact aria-label="Loan it belongs to" value={d.lineId} onChange={(e) => patch(id, (x) => ({ ...x, lineId: e.target.value }))}>
                  <option value="">Add as a new line</option>
                  {loan && !loans.includes(loan) && <option value={loan.id}>{loanLabel(loan)} (closed)</option>}
                  {loans.map((l) => <option key={l.id} value={l.id}>{loanLabel(l)}</option>)}
                </Dropdown>
              </div>
              <span className="text-[12.5px] text-muted-foreground">
                {d.lineId ? (d.lineId === source.line_id ? `Matched: ${source.match}` : 'Chosen by you') : 'No loan chosen'}
              </span>
            </div>
            {(stops.length > 0 || canKeep || issues.length > 0) && (
              <ul className="mt-2 space-y-1.5 text-[12.5px] leading-5">
                {stops.map((s) => <li key={s} role="alert" className="font-medium text-[var(--led-danger)]">{s}</li>)}
                {canKeep && (
                  <li>
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <input type="checkbox" checked={d.keepDuplicates} onChange={(e) => patch(id, (x) => ({ ...x, keepDuplicates: e.target.checked }))} className="h-3.5 w-3.5 accent-[var(--led-ink)]" />
                      Keep both loans running with the same asset or charge
                    </label>
                  </li>
                )}
                {issues.map((issue) => (
                  <li key={issue.text} className="text-[var(--led-warning)]">
                    {issue.text}
                    {issue.field && issue.value && (
                      <button type="button" onClick={() => setValue(id, issue.field as FieldKey, issue.value!)} className="ml-2 font-semibold underline underline-offset-2">
                        Use {issue.field.endsWith('_date') ? formatDate(issue.value) : issue.value}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        {isOpen && (
          <div className="mt-4 rounded-[10px] border border-border bg-card sm:ml-7">
            <FieldGroup title="From the certificate">
              {field('ppsr_charge_number')}
              {field('ppsr_change_number')}
              {field('ppsr_organisation_identifier')}
              {field('vin', 'sm:col-span-3')}
              {field('asset_description', 'sm:col-span-3')}
            </FieldGroup>
            {d.lineId ? (
              <p className="border-t border-border px-4 py-3 text-[12.5px] text-muted-foreground sm:px-5">
                The PPSR numbers go on the loan. Its VIN and asset details are filled only if blank; its lender, dates and figures stay as they are.
              </p>
            ) : (
              <FieldGroup title="The loan — amounts are not on a certificate">
                {field('lender_name')}
                {field('identifier')}
                {field('amount')}
                {field('start_date')}
                {field('end_date')}
                {field('repayment_amount')}
                <div>
                  <label className={LABEL} htmlFor={`${id}-ours`}>Arranged by</label>
                  <Dropdown id={`${id}-ours`} value={d.ours ? 'ours' : 'other'} onChange={(e) => patch(id, (x) => ({ ...x, ours: e.target.value === 'ours' }))}>
                    <option value="other">Other / direct</option>
                    <option value="ours">{BROKERAGE_NAME}</option>
                  </Dropdown>
                </div>
                {field('serial_numbers', 'sm:col-span-3')}
                {field('identifier_notes', 'sm:col-span-3')}
                {field('notes', 'sm:col-span-3')}
              </FieldGroup>
            )}
          </div>
        )}
      </div>
    );
  };

  const picker = (
    <>
      <input ref={fileRef} type="file" multiple accept=".pdf,.jpg,.jpeg,.png" className="hidden" onChange={(e) => void read(e.target.files)} />
      {!certificates.length && (
        <button
          type="button"
          disabled={!!reading}
          onClick={() => fileRef.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => { e.preventDefault(); setDragging(false); void read(e.dataTransfer.files); }}
          className={`w-full rounded-lg border-2 border-dashed px-4 py-10 text-center text-sm ${dragging ? 'border-[var(--led-ink)] bg-secondary/60' : 'border-border hover:bg-secondary/40'}`}
        >
          {reading ?? <><span className="font-semibold">Choose certificates</span> or drop them here (PDF, or a clear scan or photo)</>}
        </button>
      )}
    </>
  );

  return createPortal(
    <div className="fixed inset-0 flex items-end sm:items-center justify-center sm:p-4" style={{ zIndex: 'var(--z-modal)' }}>
      {/* Clicking outside closes only while there is nothing to lose. */}
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={certificates.length || reading ? undefined : onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="ppsr-import-title"
        className={`relative flex max-h-[92vh] w-full flex-col rounded-t-[10px] border border-border bg-background shadow-xl sm:rounded-[10px] ${certificates.length ? 'max-w-[960px]' : 'max-w-[560px]'}`}
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <div className="border-b border-border px-6 py-4">
          <h3 id="ppsr-import-title" className="text-[17px] font-semibold text-foreground">Import PPSR certificates for {holderName}</h3>
          <p className="mt-0.5 text-[12.5px] text-muted-foreground">
            {certificates.length ? 'Check each registration against its certificate. Nothing is saved until you press Save.' : 'You’ll check every registration before anything is saved. The files themselves are not kept.'}
          </p>
        </div>

        <div className={certificates.length ? 'flex-1 overflow-y-auto px-6 py-5' : 'p-6'}>
          {picker}
          {unread.length > 0 && (
            <ul role="alert" className={`space-y-1 text-[12.5px] text-[var(--led-danger)] ${certificates.length ? 'mb-5' : 'mt-4'}`}>
              {unread.map((u, i) => <li key={i}><strong>{u.name}</strong>: {u.message}</li>)}
            </ul>
          )}
          {certificates.map((c) => (
            <section key={c.id} className="mb-8 last:mb-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h4 className="min-w-0 break-words text-[14px] font-semibold">
                  {c.name} <span className="font-normal text-muted-foreground">({c.drafts.length} registration{c.drafts.length === 1 ? '' : 's'})</span>
                </h4>
                <a href={c.url} target="_blank" rel="noreferrer" className="text-[12.5px] font-semibold underline underline-offset-2">Open certificate</a>
              </div>
              {c.scanned && <p className="mt-0.5 text-[12.5px] text-[var(--led-warning)]">Read from a scan, so check every number and VIN against it.</p>}
              <div className="mt-3 border-t border-border">{c.drafts.map(renderRegistration)}</div>
            </section>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-6 py-3">
          {certificates.length > 0 && (
            <p className="mr-auto text-[13px]">
              <strong className="tabular-nums">{ticked.filter((d) => d.lineId).length}</strong> onto loans · <strong className="tabular-nums">{ticked.filter((d) => !d.lineId).length}</strong> new
              {blocked.length > 0 && <span className="font-medium text-[var(--led-danger)]"> · {blocked.length} to fix</span>}
            </p>
          )}
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          {certificates.length > 0 && <Button type="button" variant="secondary" onClick={() => fileRef.current?.click()} disabled={saving || !!reading}>{reading ?? 'Add more certificates'}</Button>}
          {certificates.length > 0 && <Button type="button" onClick={() => void save()} loading={saving} disabled={!ticked.length || !!reading}>Save {ticked.length}</Button>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
