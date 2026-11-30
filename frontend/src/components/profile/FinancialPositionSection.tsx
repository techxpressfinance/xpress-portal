import { useState } from 'react';
import api from '../../api/client';
import { useToast } from '../Toast';
import { useConfirm } from '../../hooks/useConfirm';
import { Button, Card, Input, Select } from '../ui';
import { getErrorMessage } from '../../lib/utils';
import { saveBlob } from '../../lib/arrears';
import { downloadElementPdf } from '../../lib/pdfExport';
import { A4_PRINT_WIDTH_PX, PRINT_INSET } from '../../lib/printPage';
import { formatMonth } from '../../lib/addressHistory';
import {
  FREQUENCY_LABELS, KINDS, OWE_KINDS, OWN_KINDS, OWNERSHIP_LABELS, assetValue, carriesDebt, countedDebt, itemTitle, lvr,
  money, newItemId, oweLines, ownItems, possibleDuplicate, rentalMonthly, statementRows, totals, type OweLine,
} from '../../lib/financialPosition';
import XpressPrintHeader from '../print/XpressPrintHeader';
import { MoneyInput } from './PersonDetails';
import { Modal } from './ProfileUi';
import { useVoice } from '../../lib/profileVoice';
import type { ContactProfile, FinancialItem, FinancialItemKind, FinancialPosition, Ownership, PayFrequency } from '../../types';

/* A person's statement of financial position — what the lender's form asks
   for, kept on the profile and reused by every loan. Saved as a whole
   (PUT /contacts/{id}/profile/financial_position). */

export default function FinancialPositionSection({ base, personName, profile, onSaved }: {
  base: string;
  personName: string;
  profile: ContactProfile;
  onSaved: (p: ContactProfile) => void;
}) {
  const { toast } = useToast();
  const confirm = useConfirm();
  const fp = profile.financial_position;
  const v = useVoice();
  const [editing, setEditing] = useState<FinancialItem | null>(null);
  const [notes, setNotes] = useState(fp.notes ?? '');
  const [savingNotes, setSavingNotes] = useState(false);
  const [downloading, setDownloading] = useState<'xlsx' | 'pdf' | null>(null);
  const t = totals(fp);
  const own = ownItems(fp);
  const owe = oweLines(fp);
  const printId = `financial-position-${base.replace(/[^\w-]+/g, '-')}`;

  const persist = async (next: FinancialPosition) => {
    const { data } = await api.put<ContactProfile>(`${base}/profile/financial_position`, next);
    onSaved(data);
  };

  const saveItem = async (item: FinancialItem) => {
    const exists = fp.items.some((i) => i.id === item.id);
    await persist({ ...fp, items: exists ? fp.items.map((i) => (i.id === item.id ? item : i)) : [...fp.items, item] });
  };

  const removeItem = async (item: FinancialItem) => {
    if (!(await confirm({ title: `Remove this ${itemTitle(item).toLowerCase()}?`, confirmText: 'Remove', variant: 'danger' }))) return;
    try {
      await persist({ ...fp, items: fp.items.filter((i) => i.id !== item.id) });
      setEditing(null);
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to remove'), 'error');
    }
  };

  const saveNotes = async () => {
    setSavingNotes(true);
    try {
      await persist({ ...fp, notes: notes.trim() || null });
      toast('Notes saved', 'success');
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to save notes'), 'error');
    } finally {
      setSavingNotes(false);
    }
  };

  const safeName = personName.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') || 'client';
  const download = async (format: 'xlsx' | 'pdf') => {
    setDownloading(format);
    try {
      if (format === 'xlsx') {
        const { data } = await api.get<Blob>(`${base}/financial-position/xlsx`, { responseType: 'blob' });
        saveBlob(data, `Financial-Position-${safeName}.xlsx`);
      } else {
        await downloadElementPdf(printId, `Financial-Position-${safeName}.pdf`, 'landscape');
      }
    } catch (err) {
      toast(getErrorMessage(err, 'Download failed'), 'error');
    } finally {
      setDownloading(null);
    }
  };

  const startNew = (kind: FinancialItemKind) => setEditing({
    id: newItemId(), kind,
    ...(kind === 'property' ? { usage: fp.items.some((i) => i.kind === 'property') ? 'investment' : 'owner_occupied', has_loan: null } : {}),
  });

  return (
    <section id="financial-position" className="scroll-mt-6">
      <Card padding="none" className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-5">
          <div>
            <h3 className="text-lg font-semibold">Statement of financial position</h3>
            <p className="text-sm text-muted-foreground mt-0.5">{v('Kept on the profile and reused for every loan. Credit cards count at their limit.', 'Everything you own and owe. It’s saved to your profile, ready for any future loan.')}</p>
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" loading={downloading === 'xlsx'} onClick={() => download('xlsx')}>Excel</Button>
            <Button variant="secondary" size="sm" loading={downloading === 'pdf'} onClick={() => download('pdf')}>PDF</Button>
          </div>
        </div>

        <dl className="mx-5 mt-4 grid grid-cols-2 sm:grid-cols-5 rounded-xl border border-border divide-x divide-y sm:divide-y-0 divide-border overflow-hidden">
          {[
            ['Assets', money(t.assets)],
            ['Debts', money(t.debts)],
            ['Net position', money(t.net)],
            ['Repayments', `${money(t.repayments)}/mth`],
            ['Rental income', `${money(t.rental)}/mth`],
          ].map(([label, value], i) => (
            <div key={label} className={`px-4 py-3 ${i === 2 ? 'bg-secondary/40' : ''}`}>
              <dt className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{label}</dt>
              <dd className={`mt-1 tabular-nums ${i === 2 ? 'text-lg font-semibold' : 'text-base font-medium'} ${i === 2 && t.net < 0 ? 'text-destructive' : ''}`}>{value}</dd>
            </div>
          ))}
        </dl>

        {/* Two lists, as the lender reads them. A loan on a property or vehicle
            is entered once, on the asset, and appears under "owe" by itself. */}
        <div className="grid md:grid-cols-2 gap-x-8 gap-y-6 px-5 py-5">
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--led-muted)]">{v('What they own', 'What you own')}</h4>
              <span className="text-[12px] tabular-nums text-muted-foreground">{money(t.assets)}</span>
            </div>
            {own.length === 0
              ? <p className="py-3 text-sm text-muted-foreground border-y border-border/70">Nothing yet.</p>
              : <ul className="divide-y divide-border/70 border-y border-border/70">{own.map((item) => <OwnRow key={item.id} item={item} onOpen={() => setEditing(item)} />)}</ul>}
            <AddChips kinds={OWN_KINDS} onAdd={startNew} />
          </div>
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--led-muted)]">{v('What they owe', 'What you owe')}</h4>
              <span className="text-[12px] tabular-nums text-muted-foreground">{money(t.debts)}</span>
            </div>
            {owe.length === 0
              ? <p className="py-3 text-sm text-muted-foreground border-y border-border/70">Nothing yet.</p>
              : <ul className="divide-y divide-border/70 border-y border-border/70">{owe.map((line) => <OweRow key={line.key} line={line} duplicateOf={possibleDuplicate(line.item, fp.items)} onOpen={() => setEditing(line.item)} />)}</ul>}
            <AddChips kinds={OWE_KINDS} onAdd={startNew} />
            <p className="mt-2 text-[12px] text-muted-foreground">{v('Mortgages and car loans go on the property or vehicle — they show here by themselves.', 'Add a mortgage or car loan on the property or car itself — it then shows here automatically.')}</p>
          </div>
        </div>

        <div className="border-t border-border px-5 py-4">
          <label className="block text-[13px] font-medium text-[var(--led-ink-2)] mb-1.5">Notes for the application</label>
          <textarea
            className="led-input min-h-[72px] w-full py-2 text-[14px]"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={v('Anything the lender should know about their position', 'Anything you’d like the lender to know')}
          />
          {notes !== (fp.notes ?? '') && (
            <div className="mt-2 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setNotes(fp.notes ?? '')}>Discard</Button>
              <Button size="sm" loading={savingNotes} onClick={saveNotes}>Save notes</Button>
            </div>
          )}
        </div>
      </Card>

      {editing && (
        <ItemModal
          item={editing}
          isNew={!fp.items.some((i) => i.id === editing.id)}
          onClose={() => setEditing(null)}
          onSave={async (item) => {
            try { await saveItem(item); setEditing(null); toast('Saved', 'success'); }
            catch (err) { toast(getErrorMessage(err, 'Failed to save'), 'error'); }
          }}
          onRemove={() => removeItem(editing)}
          others={fp.items}
        />
      )}
      <PrintableStatement id={printId} name={personName} fp={fp} />
    </section>
  );
}

/* ── Rows ─────────────────────────────────────────────────────────────────── */

function AddChips({ kinds, onAdd }: { kinds: FinancialItemKind[]; onAdd: (k: FinancialItemKind) => void }) {
  return (
    <div className="mt-3 flex flex-wrap gap-1.5">
      {kinds.map((k) => (
        <button
          key={k}
          type="button"
          onClick={() => onAdd(k)}
          className="rounded-full border border-border px-3 py-1 text-[12px] font-medium text-muted-foreground hover:border-[var(--led-line-strong)] hover:text-foreground transition-colors"
        >
          + {KINDS[k].add}
        </button>
      ))}
    </div>
  );
}

const chip = 'rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums';

function RowShell({ onOpen, title, sub, right, chips }: { onOpen: () => void; title: React.ReactNode; sub?: string; right: React.ReactNode; chips?: React.ReactNode }) {
  return (
    <li>
      <button type="button" onClick={onOpen} className="w-full text-left py-2.5 px-1 -mx-1 rounded-lg hover:bg-secondary/40 transition-colors flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">{title}{chips}</div>
          {sub && <div className="mt-0.5 text-[12px] text-muted-foreground">{sub}</div>}
        </div>
        <div className="shrink-0 text-right text-sm tabular-nums">{right}</div>
      </button>
    </li>
  );
}

function OwnRow({ item, onOpen }: { item: FinancialItem; onOpen: () => void }) {
  const rent = rentalMonthly(item);
  const sub = [
    item.kind === 'asset_loan' ? 'Asset under a business loan' : null,
    carriesDebt(item) && item.kind !== 'asset_loan' ? `Loan: ${money(item.debt)}${item.lender ? ` with ${item.lender}` : ''}` : null,
    !carriesDebt(item) ? item.lender : null,
    item.ownership ? [OWNERSHIP_LABELS[item.ownership], item.owners].filter(Boolean).join(': ') : item.owners,
    item.notes,
  ].filter(Boolean).join(' · ');
  return (
    <RowShell
      onOpen={onOpen}
      title={<><span className="text-sm font-medium">{item.kind === 'asset_loan' ? 'Financed asset' : itemTitle(item)}</span>{item.details && <span className="text-sm text-muted-foreground truncate">{item.details}</span>}</>}
      chips={rent != null && <span className={`${chip} bg-[var(--led-success-tint)] text-[var(--led-success)]`}>Rent {money(rent)}/mth</span>}
      sub={sub}
      right={money(assetValue(item))}
    />
  );
}

function OweRow({ line, duplicateOf, onOpen }: { line: OweLine; duplicateOf: FinancialItem | null; onOpen: () => void }) {
  const { item } = line;
  const ratio = line.secured ? lvr(item) : null;
  const sub = [
    item.lender,
    item.repayment != null ? `${money(item.repayment)}/mth` : null,
    item.interest_rate != null ? `${item.interest_rate}%` : null,
    item.start_month ? `since ${formatMonth(item.start_month)}` : null,
    item.term_years != null ? `${item.term_years} yrs` : null,
    item.balloon ? `balloon ${money(item.balloon)}` : null,
    item.kind === 'credit_card' && item.debt != null ? `${money(item.debt)} owing` : null,
  ].filter(Boolean).join(' · ');
  return (
    <RowShell
      onOpen={onOpen}
      title={<><span className="text-sm font-medium">{line.label}</span>{item.details && <span className="text-sm text-muted-foreground truncate">{item.details}</span>}</>}
      chips={<>
        {line.secured && <span className={`${chip} bg-[var(--led-neutral-tint)] text-[var(--led-muted)]`} title="Entered on the asset — edit it there">on the {item.kind === 'vehicle' ? 'vehicle' : 'property'}</span>}
        {ratio != null && <span className={`${chip} ${ratio > 80 ? 'bg-[var(--led-warning-tint)] text-[var(--led-warning)]' : 'bg-[var(--led-neutral-tint)] text-[var(--led-muted)]'}`}>LVR {ratio}%</span>}
        {duplicateOf && <span className={`${chip} bg-[var(--led-warning-tint)] text-[var(--led-warning)]`}>Possible duplicate</span>}
      </>}
      sub={sub}
      right={<span className="text-destructive">−{money(countedDebt(item))}{item.kind === 'credit_card' && <span className="text-[11px] text-muted-foreground"> limit</span>}</span>}
    />
  );
}

/* ── Editor ───────────────────────────────────────────────────────────────── */

const LOAN_HINTS: Partial<Record<FinancialItemKind, string>> = {
  personal_loan: 'Unsecured personal loans only. A loan on a car goes on the vehicle; a mortgage goes on the property.',
  asset_loan: 'Car, truck or equipment finance in a business name. A car loan in a personal name goes on the vehicle instead.',
  business_loan: 'Business loans and anything else owed (tax debt, buy-now-pay-later…). Mortgages go on the property.',
};

function ItemModal({ item: initial, isNew, onClose, onSave, onRemove, others }: {
  item: FinancialItem;
  isNew: boolean;
  onClose: () => void;
  onSave: (item: FinancialItem) => Promise<void>;
  onRemove: () => void;
  others: FinancialItem[];
}) {
  // Rent shows "per week" until changed — hold that in state so the sums match.
  const [item, setItem] = useState<FinancialItem>(() =>
    initial.kind === 'property' && !initial.rental_frequency ? { ...initial, rental_frequency: 'weekly' } : initial);
  const [saving, setSaving] = useState(false);
  const spec = KINDS[item.kind];
  const set = (patch: Partial<FinancialItem>) => setItem((i) => ({ ...i, ...patch }));
  const text = (k: 'details' | 'lender' | 'owners' | 'notes') => ({
    value: item[k] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set({ [k]: e.target.value }),
  });
  const numberField = (k: 'interest_rate' | 'term_years') => ({
    value: item[k] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      const n = parseFloat(e.target.value);
      set({ [k]: Number.isFinite(n) && n >= 0 ? n : null });
    },
  });
  const showLoan = spec.loan === 'always' || (spec.loan === 'optional' && item.has_loan);
  const ratio = lvr(item);
  const rent = rentalMonthly(item);
  const isInvestment = item.kind === 'property' && item.usage === 'investment';
  const dup = possibleDuplicate(item, others);

  const submit = async () => {
    setSaving(true);
    const clean = Object.fromEntries(Object.entries(item).map(([k, v]) => [k, typeof v === 'string' ? v.trim() || null : v])) as unknown as FinancialItem;
    clean.id = item.id;
    clean.kind = item.kind;
    try { await onSave(clean); } finally { setSaving(false); }
  };

  return (
    <Modal title={`${isNew ? 'Add' : 'Edit'} ${itemTitle(item).toLowerCase()}`} onClose={onClose} wide>
      <div className="space-y-4">
        {LOAN_HINTS[item.kind] && <p className="rounded-xl bg-secondary/50 px-4 py-2.5 text-[13px] text-muted-foreground">{LOAN_HINTS[item.kind]}</p>}
        {dup && (
          <p className="rounded-xl bg-[var(--led-warning-tint)] px-4 py-2.5 text-[13px] text-[var(--led-warning)]">
            This looks like the loan already recorded on the {dup.kind === 'vehicle' ? 'vehicle' : 'property'}
            {dup.details ? ` (${dup.details})` : ''} — {dup.lender}, {money(dup.debt)}. Don&rsquo;t enter it twice: remove this one if it&rsquo;s the same loan.
          </p>
        )}
        {item.kind === 'property' && (
          <Segmented
            label="Property use"
            value={item.usage ?? 'owner_occupied'}
            options={[['owner_occupied', 'Home (owner occupied)'], ['investment', 'Investment']]}
            onChange={(v) => set({ usage: v as 'owner_occupied' | 'investment' })}
          />
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          {spec.details && <div className="sm:col-span-2"><Input label={spec.details} {...text('details')} /></div>}
          {spec.value && <MoneyInput label={spec.value} value={item.value} onChange={(n) => set({ value: n })} />}
          {spec.card && (
            <>
              <MoneyInput label="Total limit" value={item.limit} onChange={(n) => set({ limit: n })} />
              <MoneyInput label="Amount outstanding" value={item.debt} onChange={(n) => set({ debt: n })} />
            </>
          )}
          {(spec.loan === 'none' || spec.card) && <Input label={spec.lender} {...text('lender')} />}
        </div>

        {spec.ownership && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Select label="Owned by" value={item.ownership ?? ''} onChange={(e) => set({ ownership: (e.target.value || null) as Ownership | null })}>
              <option value="">Not specified</option>
              {Object.entries(OWNERSHIP_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
            <Input label="Owner names" placeholder="e.g. John & Mary Smith, or Smith Holdings Pty Ltd" {...text('owners')} />
          </div>
        )}

        {spec.loan === 'optional' && (
          <div className="flex items-center gap-3 text-[13px]">
            <span className="font-medium">Is there a loan on it?</span>
            <Segmented
              label="Loan on it"
              value={item.has_loan == null ? null : item.has_loan ? 'yes' : 'no'}
              options={[['yes', 'Yes'], ['no', 'No']]}
              onChange={(v) => set({ has_loan: v === 'yes' })}
            />
          </div>
        )}

        {showLoan && !spec.card && (
          <div className="rounded-xl border border-border p-4">
            <div className="grid gap-3 sm:grid-cols-3">
              <MoneyInput label="Current debt" value={item.debt} onChange={(n) => set({ debt: n })} />
              <Input label={spec.lender} {...text('lender')} />
              <MoneyInput label="Repayments per month" value={item.repayment} onChange={(n) => set({ repayment: n })} />
              <Input label="Interest rate (% p.a.)" type="number" min={0} step="0.01" {...numberField('interest_rate')} />
              <Input label="Loan started" type="month" value={item.start_month ?? ''} onChange={(e) => set({ start_month: e.target.value || null })} />
              <Input label="Term (years)" type="number" min={0} step="1" {...numberField('term_years')} />
              {spec.balloon && <MoneyInput label="Balloon (if any)" value={item.balloon} onChange={(n) => set({ balloon: n })} />}
            </div>
            {ratio != null && (
              <p className="mt-3 text-[13px]">
                LVR <strong className="tabular-nums">{ratio}%</strong>
                <span className="text-muted-foreground"> — {money(item.debt)} ÷ {money(item.value)}</span>
              </p>
            )}
          </div>
        )}

        {isInvestment && (
          <div className="grid gap-3 sm:grid-cols-3 items-end">
            <MoneyInput label="Rental income" value={item.rental_income} onChange={(n) => set({ rental_income: n })} />
            <Select label="Received" value={item.rental_frequency ?? 'weekly'} onChange={(e) => set({ rental_frequency: e.target.value as PayFrequency })}>
              {Object.entries(FREQUENCY_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
            <p className="pb-2.5 text-[13px] text-muted-foreground">{rent != null ? `= ${money(rent)} per month` : ''}</p>
          </div>
        )}

        <div>
          <label className="block text-[13px] font-medium text-[var(--led-ink-2)] mb-1.5">Notes</label>
          <textarea className="led-input min-h-[60px] w-full py-2 text-[14px]" {...text('notes')} />
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 pt-5">
        {!isNew ? <Button variant="ghost" size="md" onClick={onRemove}>Remove</Button> : <span />}
        <div className="flex gap-3">
          <Button variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button
            variant="primary"
            size="md"
            loading={saving}
            onClick={() => submit()}
          >
            Save
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function Segmented({ label, value, options, onChange }: {
  label: string;
  value: string | null;
  options: [string, string][];
  onChange: (v: string) => void;
}) {
  return (
    <div className="inline-flex rounded-xl bg-secondary/60 p-1" role="radiogroup" aria-label={label}>
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          onClick={() => onChange(v)}
          className={`rounded-lg px-3 py-1.5 text-[13px] font-medium ${value === v ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/* ── PDF ─────────────────────────────────────────────────────────────────── */

const SANS = 'Inter, "Helvetica Neue", Arial, sans-serif';

function PrintableStatement({ id, name, fp }: { id: string; name: string; fp: FinancialPosition }) {
  const t = totals(fp);
  const th: React.CSSProperties = { background: '#1f2a44', color: '#fff', padding: '5px 5px', textAlign: 'left', fontWeight: 700, fontSize: 8 };
  const td: React.CSSProperties = { borderBottom: '1px solid #d9dde5', padding: '4px 5px', fontSize: 8.5, verticalAlign: 'top', wordBreak: 'break-word' };
  const right: React.CSSProperties = { ...td, textAlign: 'right', whiteSpace: 'nowrap' };
  const cols = ['Item', 'Asset value', 'Current debt', 'LVR', 'Bank name', 'Repayments /mth', 'Interest rate', 'Start date', 'Term', 'Balloon', 'Details of the asset', 'Rental income /mth', 'Ownership'];
  return (
    <div style={{ position: 'absolute', left: -10000, top: 0 }} aria-hidden>
      <div id={id} style={{ width: A4_PRINT_WIDTH_PX.landscape, background: '#fff', color: '#111827', fontFamily: SANS, fontSize: 10, lineHeight: 1.35 }}>
        <XpressPrintHeader eyebrow="Statement of Financial Position" title={name} />
        <div style={{ padding: `0 ${PRINT_INSET}px 16px` }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>{cols.map((c) => <th key={c} style={th}>{c}</th>)}</tr></thead>
            <tbody>
              {statementRows(fp).map((r) => {
                const { item } = r;
                // Loan columns sit on the loan's own row (a split mortgage) or on
                // a standalone debt; the asset row carries value, rent and details.
                const loanCols = r.loan;
                return (
                  <tr key={r.key}>
                    <td style={{ ...td, fontWeight: 600 }}>{r.label}</td>
                    <td style={right}>{r.value != null ? money(r.value) : ''}</td>
                    <td style={right}>{r.debt != null ? money(r.debt) : ''}</td>
                    <td style={right}>{r.lvr != null ? `${r.lvr}%` : ''}</td>
                    <td style={td}>{loanCols || !carriesDebt(item) ? item.lender ?? '' : ''}</td>
                    <td style={right}>{loanCols && item.repayment != null ? money(item.repayment) : ''}</td>
                    <td style={right}>{loanCols && item.interest_rate != null ? `${item.interest_rate}%` : ''}</td>
                    <td style={td}>{loanCols && item.start_month ? formatMonth(item.start_month) : ''}</td>
                    <td style={td}>{loanCols && item.term_years != null ? `${item.term_years} yrs` : ''}</td>
                    <td style={right}>{loanCols && item.balloon ? money(item.balloon) : ''}</td>
                    <td style={td}>
                      {[item.kind === 'credit_card' && item.debt != null ? `Outstanding ${money(item.debt)}` : null, item.details, r.value != null || !r.loan ? item.notes : null].filter(Boolean).join(' · ')}
                    </td>
                    <td style={right}>{r.value != null && rentalMonthly(item) != null ? money(rentalMonthly(item)) : ''}</td>
                    <td style={td}>{[item.ownership ? OWNERSHIP_LABELS[item.ownership] : null, item.owners].filter(Boolean).join(': ')}</td>
                  </tr>
                );
              })}
              {fp.items.length === 0 && <tr><td colSpan={cols.length} style={{ ...td, fontStyle: 'italic', color: '#6b7280' }}>Nothing recorded.</td></tr>}
              <tr style={{ background: '#eef1f6', fontWeight: 700 }}>
                <td style={{ ...td, fontWeight: 700 }}>TOTAL</td>
                <td style={{ ...right, fontWeight: 700 }}>{money(t.assets)}</td>
                <td style={{ ...right, fontWeight: 700 }}>{money(t.debts)}</td>
                <td style={td} /><td style={td} />
                <td style={{ ...right, fontWeight: 700 }}>{money(t.repayments)}</td>
                <td style={td} colSpan={5} />
                <td style={{ ...right, fontWeight: 700 }}>{money(t.rental)}</td>
                <td style={td} />
              </tr>
            </tbody>
          </table>
          <p style={{ marginTop: 8, fontSize: 10 }}><strong>Net position (assets less debts): {money(t.net)}</strong></p>
          <p style={{ fontSize: 8, color: '#6b7280' }}>Credit cards are counted at their limit.</p>
          <div style={{ marginTop: 12, border: '1px solid #d9dde5', padding: 8, minHeight: 60 }}>
            <div style={{ fontSize: 9, fontWeight: 700, marginBottom: 4 }}>Notes for the application</div>
            <div style={{ fontSize: 9, whiteSpace: 'pre-line' }}>{fp.notes ?? ''}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
