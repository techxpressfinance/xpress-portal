import { useState } from 'react';
import api from '../../api/client';
import { useToast } from '../Toast';
import { useConfirm } from '../../hooks/useConfirm';
import { Button, Card, Input, Select } from '../ui';
import { getErrorMessage } from '../../lib/utils';
import { saveBlob } from '../../lib/arrears';
import { downloadElementPdf } from '../../lib/pdfExport';
import { formatMonth } from '../../lib/addressHistory';
import {
  FREQUENCY_LABELS, KINDS, OWE_KINDS, OWN_KINDS, OWNERSHIP_LABELS, assetValue, assetsLiabilities, carriesDebt, countedDebt, itemTitle, lvr,
  monthlySummary, money, newItemId, oweLines, ownItems, possibleDuplicate, rentalMonthly, totals, type OweLine,
} from '../../lib/financialPosition';
import AssetsLiabilitiesDocument from '../print/AssetsLiabilitiesPrint';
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
  const m = monthlySummary(fp, {
    expenses: profile.expenses.amounts,
    rentAmount: profile.residential_status === 'renting' ? profile.landlord.rent_amount : null,
    rentFrequency: profile.landlord.rent_frequency,
  });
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
        saveBlob(data, `Assets-and-Liabilities-${safeName}.xlsx`);
      } else {
        await downloadElementPdf(printId, `Assets-and-Liabilities-${safeName}.pdf`, 'portrait');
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
            <h3 className="text-lg font-semibold">Statement of assets &amp; liabilities</h3>
            <p className="text-sm text-muted-foreground mt-0.5">{v('Kept on the profile and reused for every loan. Credit cards count at their limit.', 'Everything you own and owe. It’s saved to your profile, ready for any future loan.')}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="hidden sm:inline text-[12px] text-muted-foreground">Download</span>
            <Button variant="secondary" size="sm" loading={downloading === 'pdf'} onClick={() => download('pdf')}>PDF</Button>
            <Button variant="secondary" size="sm" loading={downloading === 'xlsx'} onClick={() => download('xlsx')}>Excel</Button>
          </div>
        </div>

        {/* Monthly figures — for servicing, never part of the net position. */}
        {(m.repayments > 0 || m.rental > 0 || m.living != null || m.rent != null) && (
          <div className="mx-5 mt-4 flex flex-wrap gap-x-6 gap-y-1 text-[13px] text-muted-foreground">
            {m.repayments > 0 && <span>Loan repayments <strong className="font-medium text-foreground tabular-nums">{money(m.repayments)}</strong>/mth</span>}
            {m.living != null && <span>Living expenses <strong className="font-medium text-foreground tabular-nums">{money(m.living)}</strong>/mth</span>}
            {m.rent != null && <span>Rent <strong className="font-medium text-foreground tabular-nums">{money(m.rent)}</strong>/mth</span>}
            {m.rental > 0 && <span>Rental income <strong className="font-medium text-[var(--led-success)] tabular-nums">{money(m.rental)}</strong>/mth</span>}
          </div>
        )}

        {/* Two columns, as the lender reads them: assets left, liabilities
            right. A loan on a property or vehicle is entered once, on the
            asset, and appears under liabilities by itself. */}
        <div className="grid md:grid-cols-2 gap-x-8 gap-y-6 px-5 pt-5 pb-4">
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--led-ink-2)]">Assets <span className="normal-case tracking-normal font-normal text-muted-foreground">· {v('what they own', 'what you own')}</span></h4>
            </div>
            {own.length === 0
              ? <p className="py-3 text-sm text-muted-foreground border-y border-border/70">Nothing yet.</p>
              : <ul className="divide-y divide-border/70 border-y border-border/70">{own.map((item) => <OwnRow key={item.id} item={item} onOpen={() => setEditing(item)} />)}</ul>}
            <AddChips kinds={OWN_KINDS} onAdd={startNew} />
          </div>
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--led-ink-2)]">Liabilities <span className="normal-case tracking-normal font-normal text-muted-foreground">· {v('what they owe', 'what you owe')}</span></h4>
            </div>
            {owe.length === 0
              ? <p className="py-3 text-sm text-muted-foreground border-y border-border/70">Nothing yet.</p>
              : <ul className="divide-y divide-border/70 border-y border-border/70">{owe.map((line) => <OweRow key={line.key} line={line} duplicateOf={possibleDuplicate(line.item, fp.items)} onOpen={() => setEditing(line.item)} />)}</ul>}
            <AddChips kinds={OWE_KINDS} onAdd={startNew} />
            <p className="mt-2 text-[12px] text-muted-foreground">{v('Mortgages and car loans go on the property or vehicle — they show here by themselves.', 'Add a mortgage or car loan on the property or car itself — it then shows here automatically.')}</p>
          </div>
        </div>

        {/* Totals under each column, then the net position as the closing line. */}
        <div className="mx-5 mb-5 overflow-hidden rounded-xl border border-border">
          <div className="grid md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-border bg-secondary/30">
            <div className="flex items-baseline justify-between px-4 py-2.5 text-sm"><span className="font-medium">Total assets</span><span className="font-semibold tabular-nums">{money(t.assets)}</span></div>
            <div className="flex items-baseline justify-between px-4 py-2.5 text-sm"><span className="font-medium">Total liabilities</span><span className="font-semibold tabular-nums">{money(t.debts)}</span></div>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-border bg-[var(--led-accent)] px-4 py-3 text-[var(--led-accent-ink)]">
            <div>
              <div className="text-[12px] font-semibold uppercase tracking-[0.14em]">Net position</div>
              <div className="text-[12px] opacity-75">Total assets less total liabilities</div>
            </div>
            <div className={`text-xl font-semibold tabular-nums ${t.net < 0 ? 'text-[#fca5a5]' : ''}`}>{t.net < 0 ? `−${money(-t.net)}` : money(t.net)}</div>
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
      <AssetsLiabilitiesDocument id={printId} name={personName} sheet={assetsLiabilities(fp)} monthly={m} notes={fp.notes} />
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
