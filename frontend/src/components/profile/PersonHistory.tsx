import { useState, type ReactNode } from 'react';
import api from '../../api/client';
import { useToast } from '../Toast';
import { Button, Input, Select } from '../ui';
import { AU_STATES } from '../../lib/constants';
import { getErrorMessage } from '../../lib/utils';
import {
  addMonths, currentMonth, describePeriod, formatMonth, formatSpan, historyStatus, type HistoryStatus, type Period,
} from '../../lib/addressHistory';
import { Modal, PanelLink, ProfilePanel, StatusChip } from './ProfileUi';
import { EMPLOYMENT_LABELS, RESIDENTIAL_LABELS } from '../../lib/personProfile';
import { useVoice } from '../../lib/profileVoice';
import type {
  AddressPeriod, ContactProfile, EmploymentPeriod, HistorySuggestions, ResidentialStatus,
} from '../../types';

/* A person's three-year address and employment histories. Each is edited as
   a whole list of periods; the person's applications are offered as a
   starting point ("From their applications"). */

function historyChip(s: HistoryStatus, hasAny: boolean) {
  if (!hasAny) return <StatusChip tone="warn">Not recorded</StatusChip>;
  if (s.complete) return <StatusChip tone="ok">3 years covered</StatusChip>;
  if (s.closedByNote) return <StatusChip tone="muted">Short · noted</StatusChip>;
  return <StatusChip tone="warn">{formatSpan(s.missingMonths)} missing</StatusChip>;
}

function Timeline({ rows }: { rows: { key: string; title: ReactNode; period: Period; current: boolean; sub?: string | null }[] }) {
  return (
    <ol className="space-y-2.5">
      {rows.map((r) => (
        <li key={r.key} className="flex gap-3">
          <span
            aria-hidden
            className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${r.current ? 'bg-[var(--led-accent)]' : 'border border-[var(--led-line-strong)]'}`}
          />
          <div className="min-w-0">
            <div className={`text-sm ${r.current ? 'font-medium' : ''}`}>{r.title}</div>
            <div className="text-[12px] text-muted-foreground tabular-nums">{describePeriod(r.period)}</div>
            {r.sub && <div className="text-[12px] text-muted-foreground">Contact: {r.sub}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}

function ShortfallLine({ status, note, what }: { status: HistoryStatus; note: string | null; what: string }) {
  if (status.complete) return null;
  return (
    <p className="mt-3 text-[12px] text-muted-foreground">
      {status.closedByNote ? <>Note: {note}</> : <>Needs {what} back to {formatMonth(status.required)}.</>}
    </p>
  );
}

const addressLine = (a: Pick<AddressPeriod, 'address' | 'suburb' | 'state' | 'postcode'>) =>
  [a.address, [a.suburb, a.state, a.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ');

/* ── Panels ───────────────────────────────────────────────────────────────── */

export function PersonAddressPanel({ base, profile, legacyAddress, onSaved }: {
  base: string;
  profile: ContactProfile;
  /** The contact's address from before histories, shown until one is recorded. */
  legacyAddress: AddressPeriod | null;
  onSaved: (p: ContactProfile) => void;
}) {
  const [editing, setEditing] = useState(false);
  const rows = profile.addresses.length ? profile.addresses : legacyAddress ? [legacyAddress] : [];
  const v = useVoice();
  const status = historyStatus(profile.addresses, null, profile.address_history_note);
  return (
    <ProfilePanel
      title="Address history"
      status={historyChip(status, rows.length > 0)}
      action={<PanelLink onClick={() => setEditing(true)}>{rows.length ? 'Edit' : '+ Add'}</PanelLink>}
    >
      {profile.residential_status && (
        <p className="mb-3 text-[12px] text-muted-foreground">Living situation: <span className="text-foreground">{RESIDENTIAL_LABELS[profile.residential_status]}</span></p>
      )}
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{v(`No address yet. Record every address back to ${formatMonth(status.required)}.`, `Add every address you’ve lived at since ${formatMonth(status.required)}.`)}</p>
      ) : (
        <Timeline rows={rows.map((a, i) => ({ key: a.id ?? String(i), title: addressLine(a), period: a, current: !a.to_month }))} />
      )}
      {rows.length > 0 && <ShortfallLine status={status} note={profile.address_history_note} what="addresses" />}
      {editing && (
        <HistoryModal
          kind="address"
          base={base}
          profile={profile}
          initial={rows}
          onClose={() => setEditing(false)}
          onSaved={(p) => { onSaved(p); setEditing(false); }}
        />
      )}
    </ProfilePanel>
  );
}

export function PersonEmploymentPanel({ base, profile, onSaved }: {
  base: string;
  profile: ContactProfile;
  onSaved: (p: ContactProfile) => void;
}) {
  const [editing, setEditing] = useState(false);
  const rows = profile.employments;
  const v = useVoice();
  const status = historyStatus(rows, null, profile.employment_history_note);
  return (
    <ProfilePanel
      title="Employment history"
      status={historyChip(status, rows.length > 0)}
      action={<PanelLink onClick={() => setEditing(true)}>{rows.length ? 'Edit' : '+ Add'}</PanelLink>}
    >
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{v(`No employment yet. Record every job back to ${formatMonth(status.required)}.`, `Add every job you’ve had since ${formatMonth(status.required)}.`)}</p>
      ) : (
        <Timeline rows={rows.map((e, i) => ({
          key: e.id ?? String(i),
          title: (
            <>
              {e.employer}
              {(e.occupation || e.employment_type) && (
                <span className="font-normal text-muted-foreground"> · {[e.occupation, e.employment_type && EMPLOYMENT_LABELS[e.employment_type]].filter(Boolean).join(', ')}</span>
              )}
            </>
          ),
          period: e,
          current: !e.to_month,
          sub: [e.employer_contact, e.employer_phone].filter(Boolean).join(' · ') || null,
        }))} />
      )}
      {rows.length > 0 && <ShortfallLine status={status} note={profile.employment_history_note} what="employment" />}
      {editing && (
        <HistoryModal
          kind="employment"
          base={base}
          profile={profile}
          initial={rows}
          onClose={() => setEditing(false)}
          onSaved={(p) => { onSaved(p); setEditing(false); }}
        />
      )}
    </ProfilePanel>
  );
}

/* ── Editor ───────────────────────────────────────────────────────────────── */

interface Draft {
  key: number;
  current: boolean;
  from_month: string;
  to_month: string;
  // address
  address: string; suburb: string; state: string; postcode: string;
  // employment
  employer: string; occupation: string; employment_type: string;
  employer_contact: string; employer_phone: string; employer_address: string;
}

let seq = 0;
const blank = (current: boolean, to_month = ''): Draft => ({
  key: ++seq, current, from_month: '', to_month,
  address: '', suburb: '', state: '', postcode: '', employer: '', occupation: '', employment_type: '',
  employer_contact: '', employer_phone: '', employer_address: '',
});

function toDraft(row: AddressPeriod | EmploymentPeriod): Draft {
  const d = blank(!row.to_month, row.to_month ?? '');
  d.from_month = row.from_month ?? '';
  if ('address' in row) Object.assign(d, { address: row.address, suburb: row.suburb ?? '', state: row.state ?? '', postcode: row.postcode ?? '' });
  if ('employer' in row) Object.assign(d, {
    employer: row.employer, occupation: row.occupation ?? '', employment_type: row.employment_type ?? '',
    employer_contact: row.employer_contact ?? '', employer_phone: row.employer_phone ?? '', employer_address: row.employer_address ?? '',
  });
  return d;
}

function HistoryModal({ kind, base, profile, initial, onClose, onSaved }: {
  kind: 'address' | 'employment';
  base: string;
  profile: ContactProfile;
  initial: (AddressPeriod | EmploymentPeriod)[];
  onClose: () => void;
  onSaved: (p: ContactProfile) => void;
}) {
  const { toast } = useToast();
  const isAddress = kind === 'address';
  // A no-login link edits one profile and shouldn't read the person's other files.
  const canSuggest = !base.startsWith('/public/');
  const v = useVoice();
  const [drafts, setDrafts] = useState<Draft[]>(() => initial.length ? initial.map(toDraft) : [blank(true)]);
  const [note, setNote] = useState((isAddress ? profile.address_history_note : profile.employment_history_note) ?? '');
  const [residential, setResidential] = useState<ResidentialStatus | ''>(profile.residential_status ?? '');
  const [suggestions, setSuggestions] = useState<HistorySuggestions | null>(null);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const now = currentMonth();

  const periods = drafts.map((d) => ({ from_month: d.from_month || null, to_month: d.current ? null : d.to_month || null }));
  const status = historyStatus(periods, null, note);
  const name = (d: Draft) => (isAddress ? d.address : d.employer).trim();

  const set = (key: number, patch: Partial<Draft>) => setDrafts((ds) => ds.map((d) => {
    if (d.key === key) return { ...d, ...patch };
    if (patch.current && d.current) return { ...d, current: false };
    return d;
  }));

  const earliestStart = () => drafts.map((d) => d.from_month).filter(Boolean).sort()[0];
  const addPrevious = (patch: Partial<Draft> = {}) => {
    const start = earliestStart();
    const hasCurrent = drafts.some((d) => d.current);
    // An empty first row is replaced rather than left behind.
    const lone = drafts.length === 1 && !name(drafts[0]) ? drafts[0] : null;
    const row = { ...blank(!hasCurrent || !!lone, start && !lone ? addMonths(start, -1) : ''), ...patch };
    if (lone) row.current = true;
    setDrafts((ds) => lone ? [row] : [...ds, row]);
  };

  const loadSuggestions = async () => {
    setLoadingSuggestions(true);
    try {
      const { data } = await api.get<HistorySuggestions>(`${base}/history-suggestions`);
      setSuggestions(data);
      if (isAddress && !residential && data.residential_status) setResidential(data.residential_status);
    } catch (err) {
      toast(getErrorMessage(err, 'Could not read their applications'), 'error');
    } finally {
      setLoadingSuggestions(false);
    }
  };

  const taken = new Set(drafts.map((d) => name(d).toLowerCase()));
  const offered = isAddress
    ? (suggestions?.addresses ?? []).filter((s) => !taken.has(s.address.toLowerCase()))
    : (suggestions?.employments ?? []).filter((s) => !taken.has(s.employer.toLowerCase()));

  const problem = (d: Draft): string | null => {
    if (!name(d)) return isAddress ? 'Enter the street address' : 'Enter the employer';
    if (d.from_month && d.from_month > now) return 'Start month is in the future';
    if (!d.current && !d.to_month) return isAddress ? 'Enter the month they moved out, or mark it current' : 'Enter the month they left, or mark it current';
    if (!d.current && d.to_month > now) return 'End month is in the future';
    if (!d.current && d.from_month && d.to_month < d.from_month) return 'Ends before it starts';
    return null;
  };
  const problems = drafts.map(problem);

  const save = async () => {
    setAttempted(true);
    if (problems.some(Boolean)) { toast('Fix the highlighted entries first', 'error'); return; }
    if (drafts.length && drafts.filter((d) => d.current).length !== 1) { toast('Mark one entry as the current one', 'error'); return; }
    setSaving(true);
    try {
      const months = (d: Draft) => ({ from_month: d.from_month || null, to_month: d.current ? null : d.to_month || null });
      const noteOut = status.complete ? null : note.trim() || null;
      const { data } = isAddress
        ? await api.put<ContactProfile>(`${base}/addresses`, {
          residential_status: residential || null,
          note: noteOut,
          addresses: drafts.map((d) => ({
            address: d.address.trim(), suburb: d.suburb.trim() || null, state: d.state || null,
            postcode: d.postcode.trim() || null, ...months(d),
          })),
        })
        : await api.put<ContactProfile>(`${base}/employments`, {
          note: noteOut,
          employments: drafts.map((d) => ({
            employer: d.employer.trim(), occupation: d.occupation.trim() || null,
            employment_type: d.employment_type || null,
            employer_contact: d.employer_contact.trim() || null, employer_phone: d.employer_phone.trim() || null,
            employer_address: d.employer_address.trim() || null, ...months(d),
          })),
        });
      toast(isAddress ? 'Addresses saved' : 'Employment saved', 'success');
      onSaved(data);
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to save'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={isAddress ? 'Address history' : 'Employment history'} onClose={onClose} wide>
      <div className="mb-4 rounded-xl bg-secondary/50 px-4 py-3 text-[13px]">
        Record every {isAddress ? 'address' : 'job'} back to <strong>{formatMonth(status.required)}</strong> (three years).
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {historyChip(status, drafts.some((d) => name(d)))}
          {status.covered && <span className="text-muted-foreground">Covers back to {formatMonth(status.covered)}</span>}
        </div>
      </div>

      {isAddress && (
        <div className="mb-4 max-w-xs">
          <Select label="Living situation at the current address" value={residential} onChange={(e) => setResidential(e.target.value as ResidentialStatus | '')}>
            <option value="">Not specified</option>
            {Object.entries(RESIDENTIAL_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </Select>
        </div>
      )}

      {canSuggest && <div className="mb-4 rounded-xl border border-dashed border-border px-4 py-3">
        {!suggestions ? (
          <div className="flex items-center justify-between gap-3 text-[13px]">
            <span className="text-muted-foreground">{v('Start from what they gave on their applications.', 'Start from what you gave on earlier applications.')}</span>
            <Button variant="secondary" size="sm" loading={loadingSuggestions} onClick={loadSuggestions}>{v('From their applications', 'From earlier applications')}</Button>
          </div>
        ) : offered.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">{v('Nothing new on their applications.', 'Nothing new from earlier applications.')}</p>
        ) : (
          <div className="space-y-2">
            <p className="text-[12px] font-medium text-muted-foreground">{v('From their applications', 'From your earlier applications')} — add, then fill in the dates</p>
            {offered.map((s, i) => (
              <div key={i} className="flex items-center justify-between gap-3 text-[13px]">
                <div className="min-w-0">
                  <div className="truncate">{'address' in s ? addressLine(s) : [s.employer, s.occupation].filter(Boolean).join(' · ')}</div>
                  <div className="text-[12px] text-muted-foreground">
                    On an application in {formatMonth(s.seen_month)}
                    {'time_at_address' in s && s.time_at_address ? ` · said “${s.time_at_address}” there` : ''}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => addPrevious('address' in s
                    ? { address: s.address, suburb: s.suburb ?? '', state: s.state ?? '', postcode: s.postcode ?? '' }
                    : { employer: s.employer, occupation: s.occupation ?? '', employment_type: s.employment_type ?? '' })}
                >
                  + Add
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>}

      <div className="space-y-3">
        {drafts.map((d, i) => (
          <div key={d.key} className={`rounded-xl border p-4 ${attempted && problems[i] ? 'border-[var(--led-warning)]' : 'border-border'}`}>
            <div className="mb-3 flex items-center justify-between gap-3">
              <label className="flex items-center gap-2 text-[13px] font-medium cursor-pointer">
                <input type="checkbox" checked={d.current} onChange={(e) => set(d.key, { current: e.target.checked })} />
                {isAddress ? 'Current address' : 'Current job'}
              </label>
              {drafts.length > 1 && (
                <button type="button" className="text-[12px] text-muted-foreground hover:text-destructive" onClick={() => setDrafts((ds) => ds.filter((x) => x.key !== d.key))}>
                  Remove
                </button>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-12">
              {isAddress ? (
                <>
                  <div className="sm:col-span-12"><Input label="Street address" value={d.address} onChange={(e) => set(d.key, { address: e.target.value })} /></div>
                  <div className="sm:col-span-6"><Input label="Suburb" value={d.suburb} onChange={(e) => set(d.key, { suburb: e.target.value })} /></div>
                  <div className="sm:col-span-3">
                    <Select label="State" value={d.state} onChange={(e) => set(d.key, { state: e.target.value })}>
                      <option value="">—</option>
                      {AU_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
                    </Select>
                  </div>
                  <div className="sm:col-span-3"><Input label="Postcode" inputMode="numeric" maxLength={4} value={d.postcode} onChange={(e) => set(d.key, { postcode: e.target.value.replace(/\D/g, '') })} /></div>
                </>
              ) : (
                <>
                  <div className="sm:col-span-6"><Input label="Employer" value={d.employer} onChange={(e) => set(d.key, { employer: e.target.value })} /></div>
                  <div className="sm:col-span-6"><Input label="Occupation" value={d.occupation} onChange={(e) => set(d.key, { occupation: e.target.value })} /></div>
                  <div className="sm:col-span-6">
                    <Select label="Basis" value={d.employment_type} onChange={(e) => set(d.key, { employment_type: e.target.value })}>
                      <option value="">—</option>
                      {Object.entries(EMPLOYMENT_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </Select>
                  </div>
                  <div className="sm:col-span-6"><Input label="Employer's address" value={d.employer_address} onChange={(e) => set(d.key, { employer_address: e.target.value })} /></div>
                  <div className="sm:col-span-6"><Input label="Contact / supervisor" value={d.employer_contact} onChange={(e) => set(d.key, { employer_contact: e.target.value })} /></div>
                  <div className="sm:col-span-6"><Input label="Contact's phone" type="tel" value={d.employer_phone} onChange={(e) => set(d.key, { employer_phone: e.target.value })} /></div>
                </>
              )}
              <div className="sm:col-span-6"><Input label="From" type="month" max={now} value={d.from_month} onChange={(e) => set(d.key, { from_month: e.target.value })} /></div>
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
        <Button variant="secondary" size="sm" onClick={() => addPrevious()}>+ Add previous {isAddress ? 'address' : 'job'}</Button>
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
            placeholder={isAddress ? 'e.g. Lived overseas before this' : 'e.g. Full-time study before 2024'}
          />
          <p className="mt-1 text-[12px] text-muted-foreground">A note closes the history off as complete as it can be.</p>
        </div>
      )}

      <div className="flex gap-3 justify-end pt-5">
        <Button variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
        <Button variant="primary" size="md" loading={saving} onClick={save}>Save</Button>
      </div>
    </Modal>
  );
}
