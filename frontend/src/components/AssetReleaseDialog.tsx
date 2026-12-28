import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../api/client';
import { Button, DatePicker, Input } from './ui';
import { Dropdown } from './importFields';
import { formatDate, getErrorMessage, todayIso } from '../lib/utils';
import type { AssetReleaseOutcome, CommitmentRow, CommitmentSchedule } from '../types';

const LABEL = 'block text-[11px] font-semibold text-muted-foreground uppercase tracking-wider mb-1';
const OUTCOMES: { value: AssetReleaseOutcome; label: string }[] = [
  { value: 'sold', label: 'Sold' },
  { value: 'liquidated', label: 'Liquidated' },
];
const linesOf = (text: string | null) => (text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

export interface LoanAsset { kind: 'vin' | 'serial'; identifier: string }

/** What still secures a loan: its VINs, then its serial / hull numbers. */
// eslint-disable-next-line react-refresh/only-export-components
export const assetsOf = (row: CommitmentRow): LoanAsset[] => [
  ...[...new Set(linesOf(row.edit.vin))].map((identifier) => ({ kind: 'vin' as const, identifier })),
  ...[...new Set(linesOf(row.edit.serial_numbers))].map((identifier) => ({ kind: 'serial' as const, identifier })),
];

/**
 * Strikes one asset off a loan that covers several: it was sold or liquidated,
 * a payment came in for it, and the loan carries on over the rest.
 */
export default function AssetReleaseDialog({ base, row, onClose, onSaved }: {
  base: string;
  row: CommitmentRow;
  onClose: () => void;
  onSaved: (schedule: CommitmentSchedule, asset: LoanAsset) => void;
}) {
  const assets = assetsOf(row);
  const details = linesOf(row.asset_description);
  // One line of details per asset, all of one kind: they pair up in order.
  const paired = details.length === assets.length && new Set(assets.map((a) => a.kind)).size === 1;
  const [picked, setPicked] = useState<number | null>(null);
  const [detail, setDetail] = useState('');
  const [outcome, setOutcome] = useState<AssetReleaseOutcome>('sold');
  const [releasedOn, setReleasedOn] = useState('');
  const [amount, setAmount] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = picked !== null && !!releasedOn && amount.trim() !== '' && Number(amount) >= 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready || picked === null || saving) return;
    setSaving(true);
    setError(null);
    try {
      const { data } = await api.post<CommitmentSchedule>(`${base}/lines/${row.id}/releases`, {
        ...assets[picked],
        outcome,
        released_on: releasedOn,
        amount_received: Number(amount),
        asset_description: detail || null,
        notes: notes.trim() || null,
      });
      onSaved(data, assets[picked]);
    } catch (err) {
      setError(getErrorMessage(err, 'Failed to strike the asset off'));
      setSaving(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 flex items-end sm:items-center justify-center sm:p-4" style={{ zIndex: 'var(--z-modal)' }}>
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <form
        onSubmit={save}
        role="dialog"
        aria-modal="true"
        aria-labelledby="asset-release-title"
        className="relative w-full max-w-[560px] max-h-[90vh] overflow-y-auto rounded-t-[10px] sm:rounded-[10px] bg-background border border-border p-6 shadow-xl"
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <h3 id="asset-release-title" className="text-[17px] font-semibold text-foreground">Strike an asset off this loan</h3>
        <p className="mt-1 text-[13px] text-muted-foreground">
          {[row.lender_name, row.contract_number, row.settled_date && `settled ${formatDate(row.settled_date)}`].filter(Boolean).join(' · ')}.
          {' '}The loan keeps running over the assets that are left.
        </p>

        <fieldset className="mt-4">
          <legend className={LABEL}>Which one went? *</legend>
          <div className="max-h-56 divide-y divide-border overflow-y-auto rounded-lg border border-border">
            {assets.map((a, i) => (
              <label key={`${a.kind}:${a.identifier}`} className={`flex cursor-pointer items-start gap-2.5 px-3 py-2 text-[13px] ${picked === i ? 'bg-secondary/60' : ''}`}>
                <input
                  type="radio"
                  name="asset"
                  checked={picked === i}
                  onChange={() => { setPicked(i); setDetail(paired ? details[i] : ''); }}
                  className="mt-0.5 h-3.5 w-3.5 accent-[var(--led-ink)]"
                />
                <span>
                  <span className="font-mono text-[12.5px]">{a.identifier}</span>
                  {a.kind === 'serial' && <span className="text-muted-foreground"> · serial / hull no.</span>}
                  {paired && <span className="block text-[12px] text-muted-foreground">{details[i]}</span>}
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className={LABEL} htmlFor="ar-outcome">Outcome</label>
            <Dropdown id="ar-outcome" value={outcome} onChange={(e) => setOutcome(e.target.value as AssetReleaseOutcome)}>
              {OUTCOMES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Dropdown>
          </div>
          <div>
            <label className={LABEL} htmlFor="ar-date">Date *</label>
            <DatePicker id="ar-date" value={releasedOn} max={todayIso()} min={row.settled_date || undefined} onChange={setReleasedOn} />
          </div>
          <div>
            <label className={LABEL} htmlFor="ar-amount">Payment received ($) *</label>
            <Input id="ar-amount" type="number" step="any" min={0} value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
        </div>

        {details.length > 0 && (
          <div className="mt-3">
            <label className={LABEL} htmlFor="ar-detail">Take out of the asset details</label>
            <Dropdown id="ar-detail" value={detail} onChange={(e) => setDetail(e.target.value)}>
              <option value="">Nothing — leave them as they are</option>
              {[...new Set(details)].map((d) => <option key={d} value={d}>{d}</option>)}
            </Dropdown>
          </div>
        )}
        <div className="mt-3">
          <label className={LABEL} htmlFor="ar-notes">Notes</label>
          <textarea id="ar-notes" className="led-input w-full min-h-[56px] resize-y text-sm" maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        <p className="mt-3 rounded-lg bg-secondary/50 px-3 py-2 text-[12.5px] text-muted-foreground">
          The amount financed, repayment and balloon don't change by themselves. If the lender recalculated them, or a PPSR charge was removed, update the loan under Edit.
        </p>

        {error && <p role="alert" className="mt-3 text-[13px] font-medium text-[var(--led-danger)]">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving} disabled={!ready}>Strike off</Button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
