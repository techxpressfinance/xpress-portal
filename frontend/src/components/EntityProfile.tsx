import { useState, type ReactNode } from 'react';
import { Modal, PanelLink, ProfilePanel, StatusChip } from './profile/ProfileUi';
import api from '../api/client';
import { useToast } from './Toast';
import { Button, Input, Select } from './ui';
import { AU_STATES } from '../lib/constants';
import { getErrorMessage } from '../lib/utils';
import {
  addMonths, currentMonth, describePeriod, formatMonth, formatSpan, historyStatus, type HistoryStatus,
} from '../lib/addressHistory';
import type { AddressPeriod, OrganizationContactLite, OrganizationDetail } from '../types';

/* ── Address history ─────────────────────────────────────────────────────── */

/** The date the business started, for the "since registration" limit: when the
 *  ABN became active, else the registration date stated on an application. */
function entityStartedOn(company: OrganizationDetail): string | null {
  return company.abn_active_from || company.business_details?.business_registration_date || null;
}

function addressStatusChip(s: HistoryStatus, hasAny: boolean) {
  if (!hasAny) return <StatusChip tone="warn">Not recorded</StatusChip>;
  if (s.complete) return <StatusChip tone="ok">{s.limitedByStart ? 'Complete since registration' : '3 years covered'}</StatusChip>;
  if (s.closedByNote) return <StatusChip tone="muted">Short · noted</StatusChip>;
  return <StatusChip tone="warn">{formatSpan(s.missingMonths)} missing</StatusChip>;
}

function addressLine(a: AddressPeriod) {
  const locality = [a.suburb, a.state, a.postcode].filter(Boolean).join(' ');
  return [a.address, locality].filter(Boolean).join(', ');
}

export function AddressHistoryPanel({ company, onSaved }: {
  company: OrganizationDetail;
  onSaved: (patch: Partial<OrganizationDetail>) => void;
}) {
  const [editing, setEditing] = useState(false);
  const rows = company.addresses ?? [];
  // An address typed before histories existed: shown as current, dates unknown.
  const legacy: AddressPeriod[] = !rows.length && company.address
    ? [{ address: company.address, suburb: null, state: null, postcode: null, from_month: null, to_month: null }]
    : [];
  const shown = rows.length ? rows : legacy;
  const status = historyStatus(rows, entityStartedOn(company), company.address_history_note);

  return (
    <ProfilePanel
      title="Business address"
      status={addressStatusChip(status, shown.length > 0)}
      action={<PanelLink onClick={() => setEditing(true)}>{shown.length ? 'Edit' : '+ Add'}</PanelLink>}
    >
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No address yet. Record every address back to {formatMonth(status.required)}
          {status.limitedByStart ? ' (when the business started)' : ''}.
        </p>
      ) : (
        <ol className="space-y-2.5">
          {shown.map((a, i) => (
            <li key={a.id ?? i} className="flex gap-3">
              <span
                aria-hidden
                className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${!a.to_month ? 'bg-[var(--led-accent)]' : 'border border-[var(--led-line-strong)]'}`}
              />
              <div className="min-w-0">
                <div className={`text-sm ${!a.to_month ? 'font-medium' : ''}`}>{addressLine(a)}</div>
                <div className="text-[12px] text-muted-foreground tabular-nums">{describePeriod(a)}</div>
              </div>
            </li>
          ))}
        </ol>
      )}
      {shown.length > 0 && !status.complete && (
        <p className="mt-3 text-[12px] text-muted-foreground">
          {status.closedByNote
            ? <>Note: {company.address_history_note}</>
            : <>Needs addresses back to {formatMonth(status.required)}{status.limitedByStart ? ' (when the business started)' : ''}.</>}
        </p>
      )}
      {editing && (
        <AddressHistoryModal
          company={company}
          initial={rows.length ? rows : legacy}
          onClose={() => setEditing(false)}
          onSaved={(patch) => { onSaved(patch); setEditing(false); }}
        />
      )}
    </ProfilePanel>
  );
}

type Draft = { key: number; address: string; suburb: string; state: string; postcode: string; from_month: string; to_month: string; current: boolean };

let draftKey = 0;
const toDraft = (a: AddressPeriod): Draft => ({
  key: ++draftKey,
  address: a.address, suburb: a.suburb ?? '', state: a.state ?? '', postcode: a.postcode ?? '',
  from_month: a.from_month ?? '', to_month: a.to_month ?? '', current: !a.to_month,
});
const blankDraft = (current: boolean, to_month = ''): Draft => ({
  key: ++draftKey, address: '', suburb: '', state: '', postcode: '', from_month: '', to_month, current,
});

function AddressHistoryModal({ company, initial, onClose, onSaved }: {
  company: OrganizationDetail;
  initial: AddressPeriod[];
  onClose: () => void;
  onSaved: (patch: Partial<OrganizationDetail>) => void;
}) {
  const { toast } = useToast();
  const [drafts, setDrafts] = useState<Draft[]>(() => initial.length ? initial.map(toDraft) : [blankDraft(true)]);
  const [note, setNote] = useState(company.address_history_note ?? '');
  const [saving, setSaving] = useState(false);
  // Problems are flagged once a save has been tried, not while typing.
  const [attempted, setAttempted] = useState(false);
  const now = currentMonth();

  const periods = drafts.map((d) => ({ from_month: d.from_month || null, to_month: d.current ? null : d.to_month || null }));
  const status = historyStatus(periods, entityStartedOn(company), note);

  const set = (key: number, patch: Partial<Draft>) =>
    setDrafts((ds) => ds.map((d) => {
      if (d.key === key) return { ...d, ...patch };
      // Only one current address: ticking another unticks this one.
      if (patch.current && d.current) return { ...d, current: false };
      return d;
    }));

  const addPrevious = () => {
    // The new row ends the month before the earliest start so far.
    const starts = drafts.map((d) => d.from_month).filter(Boolean).sort();
    setDrafts((ds) => [...ds, blankDraft(false, starts[0] ? addMonths(starts[0], -1) : '')]);
  };

  const problem = (d: Draft): string | null => {
    if (!d.address.trim()) return 'Enter the street address';
    if (d.from_month && d.from_month > now) return 'Start month is in the future';
    if (!d.current && !d.to_month) return 'Enter the month they moved out, or mark it current';
    if (!d.current && d.to_month > now) return 'End month is in the future';
    if (!d.current && d.from_month && d.to_month < d.from_month) return 'Ends before it starts';
    return null;
  };
  const problems = drafts.map(problem);
  const currentCount = drafts.filter((d) => d.current).length;

  const save = async () => {
    setAttempted(true);
    if (problems.some(Boolean)) { toast('Fix the highlighted addresses first', 'error'); return; }
    if (drafts.length && currentCount !== 1) { toast('Mark one address as the current one', 'error'); return; }
    setSaving(true);
    try {
      const { data } = await api.put(`/organizations/${company.id}/addresses`, {
        addresses: drafts.map((d) => ({
          address: d.address.trim(),
          suburb: d.suburb.trim() || null,
          state: d.state || null,
          postcode: d.postcode.trim() || null,
          from_month: d.from_month || null,
          to_month: d.current ? null : d.to_month || null,
        })),
        note: status.complete ? null : note.trim() || null,
      });
      toast('Addresses saved', 'success');
      onSaved({ addresses: data.addresses, address: data.address, address_history_note: data.note });
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to save addresses'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Business address history" onClose={onClose} wide>
      <div className="mb-4 rounded-xl bg-secondary/50 px-4 py-3 text-[13px]">
        {status.limitedByStart
          ? <>The business started in <strong>{formatMonth(status.required)}</strong> — record every address since then.</>
          : <>Record every address back to <strong>{formatMonth(status.required)}</strong> (three years).</>}
        <div className="mt-1 flex items-center gap-2">
          {addressStatusChip(status, drafts.length > 0)}
          {status.covered && <span className="text-muted-foreground">Covers back to {formatMonth(status.covered)}</span>}
        </div>
      </div>

      <div className="space-y-3">
        {drafts.map((d, i) => (
          <div key={d.key} className={`rounded-xl border p-4 ${attempted && problems[i] ? 'border-[var(--led-warning)]' : 'border-border'}`}>
            <div className="mb-3 flex items-center justify-between gap-3">
              <label className="flex items-center gap-2 text-[13px] font-medium cursor-pointer">
                <input type="checkbox" checked={d.current} onChange={(e) => set(d.key, { current: e.target.checked })} />
                Current address
              </label>
              {drafts.length > 1 && (
                <button
                  type="button"
                  className="text-[12px] text-muted-foreground hover:text-destructive"
                  onClick={() => setDrafts((ds) => ds.filter((x) => x.key !== d.key))}
                >
                  Remove
                </button>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-12">
              <div className="sm:col-span-12">
                <Input label="Street address" value={d.address} onChange={(e) => set(d.key, { address: e.target.value })} placeholder="Level 2, 123 Collins Street" autoFocus={i === drafts.length - 1 && !d.address} />
              </div>
              <div className="sm:col-span-6">
                <Input label="Suburb" value={d.suburb} onChange={(e) => set(d.key, { suburb: e.target.value })} />
              </div>
              <div className="sm:col-span-3">
                <Select label="State" value={d.state} onChange={(e) => set(d.key, { state: e.target.value })}>
                  <option value="">—</option>
                  {AU_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
                </Select>
              </div>
              <div className="sm:col-span-3">
                <Input label="Postcode" inputMode="numeric" maxLength={4} value={d.postcode} onChange={(e) => set(d.key, { postcode: e.target.value.replace(/\D/g, '') })} />
              </div>
              <div className="sm:col-span-6">
                <Input label="From" type="month" max={now} value={d.from_month} onChange={(e) => set(d.key, { from_month: e.target.value })} />
              </div>
              <div className="sm:col-span-6">
                {d.current
                  ? <Input label="To" value="Now" disabled />
                  : <Input label="To" type="month" max={now} value={d.to_month} onChange={(e) => set(d.key, { to_month: e.target.value })} />}
              </div>
            </div>
            {attempted && problems[i] && <p className="mt-2 text-[12px] font-medium text-[var(--led-warning)]">{problems[i]}</p>}
          </div>
        ))}
      </div>

      <div className="mt-3">
        <Button variant="secondary" size="sm" onClick={addPrevious}>+ Add previous address</Button>
      </div>

      {!status.complete && status.covered && (
        <div className="mt-5">
          <label className="block text-[13px] font-medium text-[var(--led-ink-2)] mb-1.5">
            Can&rsquo;t go back to {formatMonth(status.required)}? Note why
          </label>
          <textarea
            className="led-input min-h-[72px] w-full py-2 text-[14px]"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. Client doesn't have the earlier lease details"
          />
          <p className="mt-1 text-[12px] text-muted-foreground">A note closes the history off as complete as it can be.</p>
        </div>
      )}

      <div className="flex gap-3 justify-end pt-5">
        <Button variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
        <Button variant="primary" size="md" loading={saving} onClick={save}>Save addresses</Button>
      </div>
    </Modal>
  );
}

/* ── Accountant ──────────────────────────────────────────────────────────── */

const ACCOUNTANT_FIELDS = ['accountant_firm', 'accountant_name', 'accountant_phone', 'accountant_email', 'accountant_address'] as const;
type AccountantField = (typeof ACCOUNTANT_FIELDS)[number];

export function AccountantPanel({ company, onSaved }: {
  company: OrganizationDetail;
  onSaved: (patch: Partial<OrganizationDetail>) => void;
}) {
  const [editing, setEditing] = useState(false);
  const has = ACCOUNTANT_FIELDS.some((k) => (company[k] || '').trim());
  // Someone already linked to the entity in the Accountant role.
  const linked: OrganizationContactLite[] = company.contacts.filter((c) => /accountant/i.test(c.role || ''));

  return (
    <ProfilePanel
      title="Accountant"
      status={has || linked.length ? null : <StatusChip tone="warn">Not recorded</StatusChip>}
      action={<PanelLink onClick={() => setEditing(true)}>{has ? 'Edit' : '+ Add'}</PanelLink>}
    >
      {has ? (
        <dl className="space-y-2 text-sm">
          {company.accountant_firm && <div className="font-medium">{company.accountant_firm}</div>}
          {company.accountant_name && <Row label="Accountant">{company.accountant_name}</Row>}
          {company.accountant_phone && <Row label="Phone"><a className="hover:underline" href={`tel:${company.accountant_phone}`}>{company.accountant_phone}</a></Row>}
          {company.accountant_email && <Row label="Email"><a className="hover:underline break-all" href={`mailto:${company.accountant_email}`}>{company.accountant_email}</a></Row>}
          {company.accountant_address && <Row label="Address">{company.accountant_address}</Row>}
        </dl>
      ) : !linked.length && (
        <p className="text-sm text-muted-foreground">No accountant recorded yet.</p>
      )}
      {linked.length > 0 && (
        <p className={`text-[12px] text-muted-foreground ${has ? 'mt-3' : ''}`}>
          Linked as accountant: {linked.map((c) => `${c.first_name} ${c.last_name}`).join(', ')}
        </p>
      )}
      {editing && (
        <AccountantModal company={company} onClose={() => setEditing(false)} onSaved={(p) => { onSaved(p); setEditing(false); }} />
      )}
    </ProfilePanel>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-muted-foreground shrink-0">{label}</dt>
      <dd className="text-right min-w-0">{children}</dd>
    </div>
  );
}

function AccountantModal({ company, onClose, onSaved }: {
  company: OrganizationDetail;
  onClose: () => void;
  onSaved: (patch: Partial<OrganizationDetail>) => void;
}) {
  const { toast } = useToast();
  const [form, setForm] = useState<Record<AccountantField, string>>(
    () => Object.fromEntries(ACCOUNTANT_FIELDS.map((k) => [k, company[k] ?? ''])) as Record<AccountantField, string>,
  );
  const [saving, setSaving] = useState(false);
  const field = (k: AccountantField) => ({
    value: form[k],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value })),
  });

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const body = Object.fromEntries(ACCOUNTANT_FIELDS.map((k) => [k, form[k].trim() || null]));
      const { data } = await api.patch(`/organizations/${company.id}`, body);
      toast('Accountant saved', 'success');
      onSaved(Object.fromEntries(ACCOUNTANT_FIELDS.map((k) => [k, data[k]])));
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to save the accountant'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Accountant" onClose={onClose}>
      <form onSubmit={save} className="space-y-3">
        <Input label="Firm" placeholder="Smith & Co Accountants" autoFocus {...field('accountant_firm')} />
        <Input label="Accountant" placeholder="Jane Smith" {...field('accountant_name')} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Input label="Phone" type="tel" {...field('accountant_phone')} />
          <Input label="Email" type="email" {...field('accountant_email')} />
        </div>
        <Input label="Address" {...field('accountant_address')} />
        <div className="flex gap-3 justify-end pt-3">
          <Button type="button" variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" variant="primary" size="md" loading={saving}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}
