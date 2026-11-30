import { useState, type ReactNode } from 'react';
import api from '../../api/client';
import { useToast } from '../Toast';
import { Button, Input, Select } from '../ui';
import { getErrorMessage } from '../../lib/utils';
import { FREQUENCY_LABELS, money, monthly } from '../../lib/financialPosition';
import { EXPENSE_GROUPS, expensesTotal, groupTotal } from '../../lib/expenses';
import { GENDER_LABELS, MARITAL_LABELS } from '../../lib/personProfile';
import { useVoice } from '../../lib/profileVoice';
import { formatDate } from '../../lib/utils';
import { Modal, PanelLink, ProfilePanel, StatusChip } from './ProfileUi';
import type {
  ContactBasics, ContactProfile, Gender, LandlordDetails, MaritalStatus, PayFrequency, PersonAccountant, PersonExpenses, PersonIncome,
  PersonPersonal, PersonalReference,
} from '../../types';

/* References, landlord, accountant and monthly income on a person's profile.
   Each card edits one section (PUT /contacts/{id}/profile/{section}). */

type Section = 'personal' | 'references' | 'landlord' | 'accountant' | 'income' | 'expenses';

function useSaveSection(base: string, onSaved: (p: ContactProfile) => void) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const save = async (section: Section, body: unknown, done: () => void) => {
    setSaving(true);
    try {
      const { data } = await api.put<ContactProfile>(`${base}/profile/${section}`, body);
      toast('Saved', 'success');
      onSaved(data);
      done();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to save'), 'error');
    } finally {
      setSaving(false);
    }
  };
  return { save, saving };
}

const blankToNull = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? v.trim() || null : v])) as T;

const num = (v: string): number | null => {
  const n = parseFloat(v.replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 text-sm">
      <dt className="text-muted-foreground shrink-0">{label}</dt>
      <dd className="text-right min-w-0 break-words">{children}</dd>
    </div>
  );
}

function Footer({ onClose, saving, onSave }: { onClose: () => void; saving: boolean; onSave: () => void }) {
  return (
    <div className="flex gap-3 justify-end pt-5">
      <Button variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
      <Button variant="primary" size="md" loading={saving} onClick={onSave}>Save</Button>
    </div>
  );
}

/** A dollar amount typed as text (so "$1,200" works) and kept as a number. */
export function MoneyInput({ label, value, onChange, placeholder }: {
  label: string;
  value: number | null | undefined;
  onChange: (n: number | null) => void;
  placeholder?: string;
}) {
  const [text, setText] = useState(value == null ? '' : String(value));
  return (
    <Input
      label={label}
      inputMode="decimal"
      placeholder={placeholder ?? '0'}
      value={text}
      onChange={(e) => { setText(e.target.value); onChange(num(e.target.value)); }}
      onBlur={() => setText(value == null ? '' : String(value))}
    />
  );
}

/* ── Personal references ─────────────────────────────────────────────────── */

const blankRef = (): PersonalReference => ({ name: '', address: null, phone: null, relationship: null });

export function ReferencesPanel({ base, profile, onSaved }: { base: string; profile: ContactProfile; onSaved: (p: ContactProfile) => void }) {
  const [editing, setEditing] = useState(false);
  const v = useVoice();
  const refs = profile.references.items.filter((r) => r.name.trim());
  return (
    <ProfilePanel
      title="Personal references"
      status={refs.length >= 2 ? <StatusChip tone="ok">2 recorded</StatusChip> : <StatusChip tone="warn">{refs.length ? '1 of 2' : 'None yet'}</StatusChip>}
      action={<PanelLink onClick={() => setEditing(true)}>{refs.length ? 'Edit' : '+ Add'}</PanelLink>}
    >
      {refs.length === 0 ? (
        <p className="text-sm text-muted-foreground">{v('Two people not living with them — name, address, number and relationship.', 'Two people who know you and don’t live with you — name, address, number and relationship.')}</p>
      ) : (
        <ul className="space-y-3">
          {refs.map((r, i) => (
            <li key={i}>
              <div className="text-sm font-medium">{r.name}{r.relationship && <span className="font-normal text-muted-foreground"> · {r.relationship}</span>}</div>
              <div className="text-[12px] text-muted-foreground">{[r.phone, r.address].filter(Boolean).join(' · ') || 'No contact details'}</div>
            </li>
          ))}
        </ul>
      )}
      {editing && <ReferencesModal base={base} profile={profile} onSaved={onSaved} onClose={() => setEditing(false)} />}
    </ProfilePanel>
  );
}

function ReferencesModal({ base, profile, onSaved, onClose }: { base: string; profile: ContactProfile; onSaved: (p: ContactProfile) => void; onClose: () => void }) {
  const existing = profile.references.items;
  const [items, setItems] = useState<PersonalReference[]>(() => [...existing, ...[blankRef(), blankRef()]].slice(0, Math.max(2, existing.length)));
  const { save, saving } = useSaveSection(base, onSaved);
  const v = useVoice();
  const set = (i: number, patch: Partial<PersonalReference>) => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <Modal title="Personal references" onClose={onClose} wide>
      <p className="mb-4 text-[13px] text-muted-foreground">{v('Two people who don’t live with them. Not mandatory, but needed for compliance.', 'Two people who know you and don’t live with you. If you can, please add both.')}</p>
      <div className="grid gap-4 md:grid-cols-2">
        {items.map((r, i) => (
          <div key={i} className="rounded-xl border border-border p-4 space-y-3">
            <div className="text-[12px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">Reference {i + 1}</div>
            <Input label="Name" value={r.name} onChange={(e) => set(i, { name: e.target.value })} />
            <Input label="Relationship" placeholder="Friend, colleague, sibling…" value={r.relationship ?? ''} onChange={(e) => set(i, { relationship: e.target.value })} />
            <Input label="Contact number" type="tel" value={r.phone ?? ''} onChange={(e) => set(i, { phone: e.target.value })} />
            <Input label="Address" value={r.address ?? ''} onChange={(e) => set(i, { address: e.target.value })} />
          </div>
        ))}
      </div>
      {items.length < 4 && (
        <div className="mt-3"><Button variant="secondary" size="sm" onClick={() => setItems((xs) => [...xs, blankRef()])}>+ Another reference</Button></div>
      )}
      <Footer
        onClose={onClose}
        saving={saving}
        onSave={() => save('references', { items: items.filter((r) => r.name.trim()).map((r) => blankToNull(r)) }, onClose)}
      />
    </Modal>
  );
}

/* ── Landlord ────────────────────────────────────────────────────────────── */

export function LandlordPanel({ base, profile, currentAddress, onSaved }: {
  base: string;
  profile: ContactProfile;
  currentAddress: string | null;
  onSaved: (p: ContactProfile) => void;
}) {
  const [editing, setEditing] = useState(false);
  const l = profile.landlord;
  const v = useVoice();
  const has = !!(l.agency_or_owner || l.contact_name || l.phone || l.rent_amount != null);
  const rentPerMonth = monthly(l.rent_amount, l.rent_frequency);
  return (
    <ProfilePanel
      title="Landlord"
      status={has ? null : <StatusChip tone="warn">Renting · not recorded</StatusChip>}
      action={<PanelLink onClick={() => setEditing(true)}>{has ? 'Edit' : '+ Add'}</PanelLink>}
    >
      {has ? (
        <dl className="space-y-2">
          {l.agency_or_owner && <div className="text-sm font-medium">{l.agency_or_owner}</div>}
          {l.contact_name && <Row label="Contact">{l.contact_name}</Row>}
          {l.phone && <Row label="Number"><a className="hover:underline" href={`tel:${l.phone}`}>{l.phone}</a></Row>}
          {(l.address || currentAddress) && <Row label="Renting at">{l.address || currentAddress}</Row>}
          {rentPerMonth != null && (
            <Row label="Rent">
              {money(rentPerMonth)}/mth
              {l.rent_frequency && l.rent_frequency !== 'monthly' && <span className="text-muted-foreground"> ({money(l.rent_amount)} {FREQUENCY_LABELS[l.rent_frequency]})</span>}
            </Row>
          )}
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">{v('They rent — record the real estate agent or owner and the rent.', 'You rent — add your real estate agent or landlord, and the rent.')}</p>
      )}
      {editing && <LandlordModal base={base} landlord={l} currentAddress={currentAddress} onSaved={onSaved} onClose={() => setEditing(false)} />}
    </ProfilePanel>
  );
}

function LandlordModal({ base, landlord, currentAddress, onSaved, onClose }: {
  base: string; landlord: LandlordDetails; currentAddress: string | null; onSaved: (p: ContactProfile) => void; onClose: () => void;
}) {
  const [form, setForm] = useState<LandlordDetails>({ ...landlord, address: landlord.address ?? currentAddress, rent_frequency: landlord.rent_frequency ?? 'weekly' });
  const { save, saving } = useSaveSection(base, onSaved);
  const text = (k: keyof LandlordDetails) => ({
    value: (form[k] as string | null) ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value })),
  });
  const perMonth = monthly(form.rent_amount, form.rent_frequency);
  return (
    <Modal title="Landlord details" onClose={onClose}>
      <div className="space-y-3">
        <Input label="Real estate agency / owner's name" {...text('agency_or_owner')} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Input label="Contact name" {...text('contact_name')} />
          <Input label="Contact number" type="tel" {...text('phone')} />
        </div>
        <Input label="Address where renting" {...text('address')} />
        <div className="grid gap-3 sm:grid-cols-2">
          <MoneyInput label="Rent" value={form.rent_amount} onChange={(n) => setForm((f) => ({ ...f, rent_amount: n }))} />
          <Select label="Paid" value={form.rent_frequency ?? 'weekly'} onChange={(e) => setForm((f) => ({ ...f, rent_frequency: e.target.value as PayFrequency }))}>
            {Object.entries(FREQUENCY_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </Select>
        </div>
        {perMonth != null && form.rent_frequency !== 'monthly' && <p className="text-[12px] text-muted-foreground">= {money(perMonth)} per month</p>}
      </div>
      <Footer onClose={onClose} saving={saving} onSave={() => save('landlord', blankToNull(form), onClose)} />
    </Modal>
  );
}

/* ── Accountant ──────────────────────────────────────────────────────────── */

export function PersonAccountantPanel({ base, profile, onSaved }: { base: string; profile: ContactProfile; onSaved: (p: ContactProfile) => void }) {
  const [editing, setEditing] = useState(false);
  const a = profile.accountant;
  const v = useVoice();
  const has = !!(a.name || a.firm || a.phone || a.email);
  return (
    <ProfilePanel
      title="Accountant"
      status={has ? null : <StatusChip tone="muted">Not recorded</StatusChip>}
      action={<PanelLink onClick={() => setEditing(true)}>{has ? 'Edit' : '+ Add'}</PanelLink>}
    >
      {has ? (
        <dl className="space-y-2">
          {(a.name || a.firm) && <div className="text-sm font-medium">{[a.name, a.firm].filter(Boolean).join(' · ')}</div>}
          {a.phone && <Row label="Number"><a className="hover:underline" href={`tel:${a.phone}`}>{a.phone}</a></Row>}
          {a.email && <Row label="Email"><a className="hover:underline break-all" href={`mailto:${a.email}`}>{a.email}</a></Row>}
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">{v('No accountant recorded yet.', 'Add your accountant if you have one.')}</p>
      )}
      {editing && <AccountantModal base={base} accountant={a} onSaved={onSaved} onClose={() => setEditing(false)} />}
    </ProfilePanel>
  );
}

function AccountantModal({ base, accountant, onSaved, onClose }: { base: string; accountant: PersonAccountant; onSaved: (p: ContactProfile) => void; onClose: () => void }) {
  const [form, setForm] = useState<PersonAccountant>(accountant);
  const { save, saving } = useSaveSection(base, onSaved);
  const text = (k: keyof PersonAccountant) => ({
    value: form[k] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value })),
  });
  return (
    <Modal title="Accountant" onClose={onClose}>
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Input label="Name" {...text('name')} />
          <Input label="Firm" {...text('firm')} />
          <Input label="Contact number" type="tel" {...text('phone')} />
          <Input label="Email" type="email" {...text('email')} />
        </div>
      </div>
      <Footer onClose={onClose} saving={saving} onSave={() => save('accountant', blankToNull(form), onClose)} />
    </Modal>
  );
}

/* ── Monthly income ──────────────────────────────────────────────────────── */

const INCOME_ROWS: { key: keyof PersonIncome; label: string; detail?: keyof PersonIncome; detailLabel?: string }[] = [
  { key: 'payg_net', label: 'PAYG job (net)' },
  { key: 'business_net', label: 'Business / side business (net)', detail: 'business_details', detailLabel: 'Business details' },
  { key: 'spouse_net', label: 'Spouse income', detail: 'spouse_job', detailLabel: "Spouse's job" },
  { key: 'other_net', label: 'Other income', detail: 'other_details', detailLabel: 'Details (investments, government benefits…)' },
];

export function IncomePanel({ base, profile, onSaved }: { base: string; profile: ContactProfile; onSaved: (p: ContactProfile) => void }) {
  const [editing, setEditing] = useState(false);
  const inc = profile.income;
  const v = useVoice();
  const recorded = INCOME_ROWS.filter((r) => inc[r.key] != null);
  const total = recorded.reduce((n, r) => n + ((inc[r.key] as number | null) ?? 0), 0);
  return (
    <ProfilePanel
      title="Monthly income"
      status={recorded.length ? <span className="text-[12px] text-muted-foreground tabular-nums">{money(total)}/mth</span> : <StatusChip tone="warn">Not recorded</StatusChip>}
      action={<PanelLink onClick={() => setEditing(true)}>{recorded.length ? 'Edit' : '+ Add'}</PanelLink>}
    >
      {recorded.length === 0 ? (
        <p className="text-sm text-muted-foreground">{v('Net monthly income — their job, any business on the side, their spouse’s and anything else.', 'What you earn each month after tax — your job, any business on the side, your partner’s income and anything else.')}</p>
      ) : (
        <dl className="space-y-2">
          {recorded.map((r) => (
            <div key={r.key}>
              <Row label={r.label}><span className="tabular-nums">{money(inc[r.key] as number)}</span></Row>
              {r.detail && inc[r.detail] && <div className="text-[12px] text-muted-foreground">{inc[r.detail]}</div>}
            </div>
          ))}
        </dl>
      )}
      {editing && <IncomeModal base={base} income={inc} onSaved={onSaved} onClose={() => setEditing(false)} />}
    </ProfilePanel>
  );
}

function IncomeModal({ base, income, onSaved, onClose }: { base: string; income: PersonIncome; onSaved: (p: ContactProfile) => void; onClose: () => void }) {
  const [form, setForm] = useState<PersonIncome>(income);
  const { save, saving } = useSaveSection(base, onSaved);
  return (
    <Modal title="Monthly income (net)" onClose={onClose}>
      <p className="mb-4 text-[13px] text-muted-foreground">
        After tax, per month. Record every source that applies — someone can be employed and run a business on the side.
      </p>
      <div className="space-y-4">
        {INCOME_ROWS.map((r) => (
          <div key={r.key} className="grid gap-3 sm:grid-cols-5">
            <div className="sm:col-span-2">
              <MoneyInput label={r.label} value={form[r.key] as number | null} onChange={(n) => setForm((f) => ({ ...f, [r.key]: n }))} />
            </div>
            {r.detail && (
              <div className="sm:col-span-3">
                <Input
                  label={r.detailLabel}
                  value={(form[r.detail] as string | null) ?? ''}
                  onChange={(e) => setForm((f) => ({ ...f, [r.detail!]: e.target.value }))}
                />
              </div>
            )}
          </div>
        ))}
      </div>
      <Footer onClose={onClose} saving={saving} onSave={() => save('income', blankToNull(form), onClose)} />
    </Modal>
  );
}

/* ── Personal extras (gender, marital status, dependants, licence) ───────── */

/** Read-only rows for the Personal details panel. */
export function PersonalExtrasRows({ personal }: { personal: PersonPersonal }) {
  const deps = personal.dependants;
  return (
    <>
      <Row label="Gender">{personal.gender ? GENDER_LABELS[personal.gender] : '—'}</Row>
      <Row label="Marital status">{personal.marital_status ? MARITAL_LABELS[personal.marital_status] : '—'}</Row>
      <Row label="Dependants">
        {deps.length ? (
          <>
            {deps.length}
            {deps.some((d) => d.date_of_birth) && (
              <span className="text-muted-foreground"> · born {deps.map((d) => (d.date_of_birth ? formatDate(d.date_of_birth) : '?')).join(', ')}</span>
            )}
          </>
        ) : 'None'}
      </Row>
      <Row label="Licence expiry">
        {personal.licence_expiry ? formatDate(personal.licence_expiry) : '—'}
        {personal.licence_state && <span className="text-muted-foreground"> · {personal.licence_state}</span>}
      </Row>
    </>
  );
}

/** Personal details: the contact's own fields (name, phone, date of birth,
 *  licence — and email, for staff) plus gender, marital status, dependants
 *  and licence expiry. */
export function PersonalDetailsPanel({ base, profile, onSaved, canEditEmail = false, notes }: {
  base: string; profile: ContactProfile; onSaved: (p: ContactProfile) => void; canEditEmail?: boolean; notes?: string | null;
}) {
  const [editing, setEditing] = useState(false);
  const b = profile.basics;
  const name = [b.first_name, b.middle_name, b.last_name].filter(Boolean).join(' ');
  const missing = !b.date_of_birth || !b.phone;
  return (
    <ProfilePanel
      title="Personal details"
      status={missing ? <StatusChip tone="warn">Incomplete</StatusChip> : null}
      action={<PanelLink onClick={() => setEditing(true)}>Edit</PanelLink>}
    >
      <dl className="space-y-2">
        <Row label="Full name"><span className="font-medium">{name}</span></Row>
        <Row label="Email">{b.email || '—'}</Row>
        <Row label="Phone">{b.phone || '—'}</Row>
        <Row label="Date of birth">{b.date_of_birth ? formatDate(b.date_of_birth) : '—'}</Row>
        <Row label="Driver's licence">{b.drivers_license_number || '—'}</Row>
        <PersonalExtrasRows personal={profile.personal} />
      </dl>
      {notes && (
        <div className="mt-4 pt-3 border-t border-border">
          <p className="text-[12px] text-muted-foreground">Notes</p>
          <p className="text-sm mt-1 whitespace-pre-line">{notes}</p>
        </div>
      )}
      {editing && <PersonalModal base={base} profile={profile} canEditEmail={canEditEmail} onSaved={onSaved} onClose={() => setEditing(false)} />}
    </ProfilePanel>
  );
}

function PersonalModal({ base, profile, canEditEmail, onSaved, onClose }: {
  base: string; profile: ContactProfile; canEditEmail: boolean; onSaved: (p: ContactProfile) => void; onClose: () => void;
}) {
  const { toast } = useToast();
  const [basics, setBasics] = useState<ContactBasics>(profile.basics);
  const [form, setForm] = useState<PersonPersonal>(profile.personal);
  const [saving, setSaving] = useState(false);
  const text = (k: keyof ContactBasics) => ({
    value: basics[k] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setBasics((b) => ({ ...b, [k]: e.target.value })),
  });
  const setDep = (i: number, dob: string) =>
    setForm((f) => ({ ...f, dependants: f.dependants.map((d, j) => (j === i ? { date_of_birth: dob || null } : d)) }));
  const save = async () => {
    if (!basics.first_name.trim() || !basics.last_name.trim()) { toast('Enter a first and last name', 'error'); return; }
    setSaving(true);
    try {
      const out = { ...basics } as Partial<ContactBasics>;
      if (!canEditEmail) delete out.email;
      await api.put<ContactProfile>(`${base}/basics`, blankToNull(out));
      const { data } = await api.put<ContactProfile>(`${base}/profile/personal`, blankToNull(form));
      toast('Saved', 'success');
      onSaved(data);
      onClose();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to save'), 'error');
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal title="Personal details" onClose={onClose} wide>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <Input label="First name" {...text('first_name')} />
          <Input label="Middle name" {...text('middle_name')} />
          <Input label="Last name" {...text('last_name')} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {canEditEmail
            ? <Input label="Email" type="email" {...text('email')} />
            : <Input label="Email" value={basics.email ?? ''} disabled />}
          <Input label="Mobile" type="tel" {...text('phone')} />
          <Input label="Date of birth" type="date" {...text('date_of_birth')} />
          <Select label="Gender" value={form.gender ?? ''} onChange={(e) => setForm((f) => ({ ...f, gender: (e.target.value || null) as Gender | null }))}>
            <option value="">Not specified</option>
            {Object.entries(GENDER_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </Select>
          <Select label="Marital status" value={form.marital_status ?? ''} onChange={(e) => setForm((f) => ({ ...f, marital_status: (e.target.value || null) as MaritalStatus | null }))}>
            <option value="">Not specified</option>
            {Object.entries(MARITAL_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </Select>
          <Input label="Driver's licence number" {...text('drivers_license_number')} />
          <Input label="Licence expiry" type="date" value={form.licence_expiry ?? ''} onChange={(e) => setForm((f) => ({ ...f, licence_expiry: e.target.value || null }))} />
          <Input label="Licence state" value={form.licence_state ?? ''} onChange={(e) => setForm((f) => ({ ...f, licence_state: e.target.value }))} />
        </div>
        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[13px] font-medium text-[var(--led-ink-2)]">Dependants ({form.dependants.length})</span>
            <Button variant="secondary" size="sm" onClick={() => setForm((f) => ({ ...f, dependants: [...f.dependants, { date_of_birth: null }] }))}>+ Add dependant</Button>
          </div>
          {form.dependants.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">None.</p>
          ) : (
            <div className="space-y-2">
              {form.dependants.map((d, i) => (
                <div key={i} className="flex items-end gap-3">
                  <div className="flex-1"><Input label={`Dependant ${i + 1} — date of birth`} type="date" value={d.date_of_birth ?? ''} onChange={(e) => setDep(i, e.target.value)} /></div>
                  <Button variant="ghost" size="sm" onClick={() => setForm((f) => ({ ...f, dependants: f.dependants.filter((_, j) => j !== i) }))}>Remove</Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <Footer onClose={onClose} saving={saving} onSave={save} />
    </Modal>
  );
}

/* ── Monthly expenses ────────────────────────────────────────────────────── */

export function ExpensesPanel({ base, profile, onSaved }: { base: string; profile: ContactProfile; onSaved: (p: ContactProfile) => void }) {
  const [editing, setEditing] = useState(false);
  const { amounts, notes } = profile.expenses;
  const total = expensesTotal(amounts);
  const groups = EXPENSE_GROUPS.map((g) => ({ g, total: groupTotal(amounts, g) })).filter((x) => x.total > 0);
  const has = total > 0 || !!notes;
  return (
    <ProfilePanel
      title="Monthly expenses"
      status={has ? <span className="text-[12px] text-muted-foreground tabular-nums">{money(total)}/mth</span> : <StatusChip tone="warn">Not recorded</StatusChip>}
      action={<PanelLink onClick={() => setEditing(true)}>{has ? 'Edit' : '+ Add'}</PanelLink>}
    >
      {!has ? (
        <p className="text-sm text-muted-foreground">Living costs by category — groceries, utilities, child care, insurance, transport and the rest.</p>
      ) : (
        <dl className="space-y-2">
          {groups.map(({ g, total: t }) => <Row key={g.title} label={g.title}><span className="tabular-nums">{money(t)}</span></Row>)}
          {notes && <p className="text-[12px] text-muted-foreground">{notes}</p>}
        </dl>
      )}
      {editing && <ExpensesModal base={base} expenses={profile.expenses} onSaved={onSaved} onClose={() => setEditing(false)} />}
    </ProfilePanel>
  );
}

function ExpensesModal({ base, expenses, onSaved, onClose }: { base: string; expenses: PersonExpenses; onSaved: (p: ContactProfile) => void; onClose: () => void }) {
  const [amounts, setAmounts] = useState<Record<string, number>>(expenses.amounts);
  const [notes, setNotes] = useState(expenses.notes ?? '');
  const { save, saving } = useSaveSection(base, onSaved);
  const total = expensesTotal(amounts);
  return (
    <Modal title="Monthly expenses" onClose={onClose} wide>
      <p className="mb-4 text-[13px] text-muted-foreground">Per month. Leave anything that doesn&rsquo;t apply blank.</p>
      <div className="space-y-5">
        {EXPENSE_GROUPS.map((g) => (
          <div key={g.title}>
            <div className="mb-2 flex items-center justify-between">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--led-muted)]">{g.title}</h4>
              <span className="text-[12px] text-muted-foreground tabular-nums">{money(groupTotal(amounts, g))}</span>
            </div>
            <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
              {g.items.map(([key, label]) => (
                <MoneyInput
                  key={key}
                  label={label}
                  value={amounts[key] ?? null}
                  onChange={(n) => setAmounts((a) => {
                    const next = { ...a };
                    if (n) next[key] = n; else delete next[key];
                    return next;
                  })}
                />
              ))}
            </div>
          </div>
        ))}
        <div>
          <label className="block text-[13px] font-medium text-[var(--led-ink-2)] mb-1.5">Notes</label>
          <textarea className="led-input min-h-[60px] w-full py-2 text-[14px]" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
      </div>
      <div className="mt-4 flex items-center justify-between border-t border-border pt-4">
        <span className="text-sm">Total <strong className="tabular-nums">{money(total)}</strong> per month</span>
        <div className="flex gap-3">
          <Button variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" size="md" loading={saving} onClick={() => save('expenses', { amounts, notes: notes.trim() || null }, onClose)}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}
