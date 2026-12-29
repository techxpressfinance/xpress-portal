import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useParams, Link } from 'react-router-dom';
import api from '../../api/client';
import { useToast } from '../../components/Toast';
import { useDiscardGuard } from '../../hooks/useDiscardGuard';
import { useConfirm } from '../../hooks/useConfirm';
import { duplicateEmailOwner, useContactEmailCheck, type EmailOwner } from '../../hooks/useContactEmailCheck';
import { Card, PageHeader, Button, Badge, Input, Select, Breadcrumbs, DatePicker, DetailSkeleton } from '../../components/ui';
import { formatDate, getErrorMessage, toLocalDateInput, todayIso } from '../../lib/utils';
import { APPLICATION_STATUSES } from '../../types';
import TrustNoAbnDialog from '../../components/TrustNoAbnDialog';
import SettlementChecklistDialog from '../../components/SettlementChecklistDialog';
import ArrearsSection from '../../components/arrears/ArrearsSection';
import CommitmentScheduleSection, { ContractClosureDialog, type ContractClosureAnswer, type ContractStatus } from '../../components/CommitmentScheduleSection';
import PortalAccess from '../../components/clients/PortalAccess';
import ContactLendingHistory from '../../components/clients/ContactLendingHistory';
import GuarantorsField from '../../components/clients/GuarantorsField';
import ReferrerHistory from '../../components/ReferrerHistory';
import { ClawbackHistory } from '../../components/ClawbacksPanel';
import StartContactApplication from '../../components/clients/StartContactApplication';
import NotesHistoryModal from '../../components/notes/NotesHistoryModal';
import SharedLoanNotes from '../../components/notes/SharedLoanNotes';
import GuaranteeExposure from '../../components/orgchart/GuaranteeExposure';
import PersonProfileBoard from '../../components/profile/PersonProfileBoard';
import { clearsApproval, LOAN_TYPE_LABELS, loanTypeOptions, ENTITY_TYPES, ENTITY_TYPE_CONFIG, TRUST_TYPES, LOAN_CATEGORIES, findLoanSubType } from '../../lib/constants';
import type { ContactDetail as ContactDetailType, ContactApplication, EntityType, GuarantorRef, LendingHistoryEntry, RepaymentFrequency, TrustType } from '../../types';

const REPAYMENT_FREQUENCIES: { value: RepaymentFrequency; label: string; short: string }[] = [
  { value: 'weekly', label: 'Weekly', short: 'wk' },
  { value: 'fortnightly', label: 'Fortnightly', short: 'fn' },
  { value: 'monthly', label: 'Monthly', short: 'mo' },
];

const LABEL = 'block text-sm font-medium text-foreground mb-1';

interface EditForm {
  first_name: string;
  last_name: string;
  middle_name: string;
  email: string;
  phone: string;
  date_of_birth: string;
  drivers_license_number: string;
}

function EditContactModal({ contact, onClose, onSaved }: {
  contact: ContactDetailType;
  onClose: () => void;
  onSaved: (c: ContactDetailType) => void;
}) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const firstRef = useRef<HTMLInputElement>(null);
  const [form, setForm] = useState<EditForm>({
    first_name: contact.first_name ?? '',
    last_name: contact.last_name ?? '',
    middle_name: contact.middle_name ?? '',
    email: contact.email ?? '',
    phone: contact.phone ?? '',
    date_of_birth: contact.date_of_birth ?? '',
    drivers_license_number: contact.drivers_license_number ?? '',
  });
  // One email, one client — a changed email is checked as it's typed.
  const emailChanged = form.email.trim().toLowerCase() !== (contact.email ?? '').trim().toLowerCase();
  const liveEmailOwner = useContactEmailCheck(emailChanged ? form.email : '', contact.id);
  const [serverEmailOwner, setServerEmailOwner] = useState<{ email: string; owner: EmailOwner } | null>(null);
  const emailOwner = !emailChanged ? null : liveEmailOwner
    ?? (serverEmailOwner && serverEmailOwner.email === form.email.trim().toLowerCase() ? serverEmailOwner.owner : null);

  useEffect(() => {
    firstRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const field = (key: keyof EditForm) => ({
    value: form[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
      setForm(f => ({ ...f, [key]: e.target.value })),
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.first_name.trim() || !form.last_name.trim()) return;
    if (emailOwner) return;
    setSaving(true);
    try {
      const payload: Record<string, string | null> = {};
      (Object.keys(form) as (keyof EditForm)[]).forEach(k => {
        payload[k] = form[k].trim() || null;
      });
      const { data } = await api.patch<ContactDetailType>(`/contacts/${contact.id}`, payload);
      toast('Contact updated', 'success');
      onSaved({ ...contact, ...data });
    } catch (err) {
      const owner = duplicateEmailOwner(err);
      if (owner) setServerEmailOwner({ email: form.email.trim().toLowerCase(), owner });
      else toast(getErrorMessage(err, 'Failed to update contact'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div
        className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-background border border-border p-6 shadow-xl"
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <h3 className="text-[17px] font-semibold text-foreground mb-5">Edit Contact</h3>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={LABEL}>First Name *</label>
              <Input ref={firstRef} placeholder="First name" required {...field('first_name')} />
            </div>
            <div>
              <label className={LABEL}>Middle Name</label>
              <Input placeholder="Middle name" {...field('middle_name')} />
            </div>
            <div>
              <label className={LABEL}>Last Name *</label>
              <Input placeholder="Last name" required {...field('last_name')} />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Email</label>
              <Input type="email" placeholder="email@example.com" {...field('email')} className={emailOwner ? '!border-[var(--led-danger)] !shadow-[0_0_0_3px_var(--led-danger-tint)]' : ''} aria-invalid={Boolean(emailOwner)} />
              {emailOwner && (
                <p role="alert" className="mt-1 text-[12px] font-medium text-[var(--led-danger)]">
                  This email is already used by{' '}
                  <Link to={`/admin/contacts/${emailOwner.id}`} target="_blank" rel="noreferrer" className="underline">{emailOwner.name}</Link>.
                  {' '}Each client needs their own email.
                </p>
              )}
            </div>
            <div>
              <label className={LABEL}>Phone</label>
              <Input type="tel" placeholder="04XX XXX XXX" {...field('phone')} />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <DatePicker label="Date of Birth" value={form.date_of_birth} onChange={(v) => setForm(f => ({ ...f, date_of_birth: v }))} />
            </div>
            <div>
              <label className={LABEL}>Driver's License</label>
              <Input placeholder="License number" {...field('drivers_license_number')} />
            </div>
          </div>

          <p className="text-[12px] text-muted-foreground">Their address and its history are edited from the Address history panel.</p>

          <div className="flex gap-3 justify-end pt-2">
            <Button type="button" variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button type="submit" variant="primary" size="md" loading={saving} disabled={Boolean(emailOwner)}>Save Changes</Button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

interface EditLendingForm {
  loan_type: string;
  amount: string;
  status: string;
  business_name: string;
  business_abn: string;
}

function EditLendingEntryModal({ app, onClose, onSaved }: {
  app: ContactApplication;
  onClose: () => void;
  onSaved: (updated: ContactApplication) => void;
}) {
  const { toast } = useToast();
  const confirm = useConfirm();
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<EditLendingForm>({
    loan_type: app.loan_type,
    amount: String(app.amount),
    status: app.status,
    business_name: app.business_name ?? '',
    business_abn: app.business_abn ?? '',
  });

  // Moving to Settled needs the deal's loan settled checklist first.
  const [checklistOpen, setChecklistOpen] = useState(false);

  useEffect(() => {
    // The checklist on top handles its own Escape.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !checklistOpen) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, checklistOpen]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (form.status === 'settled' && app.status !== 'settled') {
      setChecklistOpen(true);
      return;
    }
    void save();
  };

  const save = async () => {
    // Going back from Approval deletes the lender and approval conditions.
    const clearApproval = form.status !== app.status && clearsApproval(app.status, form.status);
    if (clearApproval && !(await confirm({
      title: 'Delete the approval?',
      message: 'Moving back from Approval permanently deletes the approving lender and every approval condition, including their tick-offs and the brokers\' approval-conditions tasks.',
      confirmText: 'Delete approval & save',
      variant: 'danger',
    }))) return;
    setSaving(true);
    try {
      if (form.status !== app.status) {
        await api.patch(`/applications/${app.id}/status`, null, {
          params: { status: form.status, ...(clearApproval ? { clear_approval: true } : {}) },
        });
      }
      await api.patch(`/applications/${app.id}`, {
        loan_type: form.loan_type,
        amount: parseFloat(form.amount),
        business_name: form.business_name.trim() || null,
        business_abn: form.business_abn.trim() || null,
      });
      toast('Application updated', 'success');
      onSaved({
        ...app,
        loan_type: form.loan_type as ContactApplication['loan_type'],
        amount: parseFloat(form.amount),
        status: form.status as ContactApplication['status'],
        business_name: form.business_name.trim() || null,
        business_abn: form.business_abn.trim() || null,
      });
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to update application'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div
        className="relative w-full max-w-lg rounded-2xl bg-background border border-border p-6 shadow-xl"
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <h3 className="text-[17px] font-semibold text-foreground mb-5">Edit Lending Entry</h3>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Loan Type</label>
              <Select value={form.loan_type} onChange={e => setForm(f => ({ ...f, loan_type: e.target.value }))}>
                {loanTypeOptions(app.loan_type).map(t => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </Select>
            </div>
            <div>
              <label className={LABEL}>Amount ($)</label>
              <Input
                type="number"
                min="0"
                step="0.01"
                required
                value={form.amount}
                onChange={e => setForm(f => ({ ...f, amount: e.target.value }))}
              />
            </div>
          </div>

          <div>
            <label className={LABEL}>Status</label>
            <Select value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))}>
              {APPLICATION_STATUSES.map(s => (
                <option key={s} value={s}>{s.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}</option>
              ))}
            </Select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Business Name</label>
              <Input
                placeholder="Business name"
                value={form.business_name}
                onChange={e => setForm(f => ({ ...f, business_name: e.target.value }))}
              />
            </div>
            <div>
              <label className={LABEL}>Business ABN</label>
              <Input
                placeholder="ABN"
                value={form.business_abn}
                onChange={e => setForm(f => ({ ...f, business_abn: e.target.value }))}
              />
            </div>
          </div>

          <div className="flex gap-3 justify-end pt-2">
            <Button type="button" variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button type="submit" variant="primary" size="md" loading={saving}>Save Changes</Button>
          </div>
        </form>
      </div>
      <SettlementChecklistDialog
        open={checklistOpen}
        applicationId={app.id}
        purpose="loan_settled"
        continueLabel="Save & settle"
        onCancel={() => setChecklistOpen(false)}
        onComplete={() => {
          setChecklistOpen(false);
          void save();
        }}
      />
    </div>,
    document.body,
  );
}

type EntityCandidate = { id: string; name: string; entity_type: EntityType | null; abn: string | null; industry: string | null };

/** Add an entity to a contact: pick a legal structure, then link an existing
 *  entity or create a new one of that type. */
function AddEntityModal({ contactId, excludeIds, onClose, onLinked }: {
  contactId: string;
  excludeIds: Set<string>;
  onClose: () => void;
  onLinked: (org: EntityCandidate & { role: string | null }) => void;
}) {
  const { toast } = useToast();
  const [entityType, setEntityType] = useState<EntityType | null>(null);
  const [mode, setMode] = useState<'search' | 'create'>('search');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<EntityCandidate[]>([]);
  const [role, setRole] = useState('');
  const [picked, setPicked] = useState<EntityCandidate | null>(null);
  const [form, setForm] = useState<{ name: string; abn: string; industry: string; address: string; trust_type: TrustType | '' }>(
    { name: '', abn: '', industry: '', address: '', trust_type: '' },
  );
  const [saving, setSaving] = useState(false);
  const [confirmingNoAbn, setConfirmingNoAbn] = useState(false);

  const typeLabel = entityType ? ENTITY_TYPE_CONFIG[entityType].label : 'Entity';

  // Clicking outside, Escape or Cancel asks before throwing away a picked
  // entity or a half-filled form. Escape is left to the no-ABN prompt while open.
  const dirty = !!picked || !!role.trim() || Object.values(form).some(v => v.trim() !== '');
  const requestClose = useDiscardGuard(dirty, onClose, { escape: !saving && !confirmingNoAbn });

  // Search across all entities regardless of stored type — entities created
  // before typing existed have entity_type null and must stay linkable. The
  // chosen type is surfaced by sorting its matches first.
  useEffect(() => {
    if (!entityType || mode !== 'search' || picked) return;
    let cancelled = false;
    const t = setTimeout(() => {
      api.get('/organizations', { params: { search: query || undefined, page: 1, per_page: 20 } })
        .then(({ data }) => {
          if (cancelled) return;
          const items: EntityCandidate[] = (data.items || []).filter((o: { id: string }) => !excludeIds.has(o.id));
          setResults(items.sort((a, b) => Number(b.entity_type === entityType) - Number(a.entity_type === entityType)));
        })
        .catch(() => { if (!cancelled) setResults([]); });
    }, 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [query, excludeIds, entityType, mode, picked]);

  const linkExisting = async () => {
    if (!picked) return;
    setSaving(true);
    try {
      await api.post(`/contacts/${contactId}/organizations`, {
        organization_id: picked.id,
        role: role.trim() || null,
      });
      toast('Entity linked', 'success');
      onLinked({ ...picked, role: role.trim() || null });
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to link entity'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const createAndLink = async (noAbnConfirmed = false) => {
    if (!form.name.trim() || !entityType) return;
    // A trust may genuinely have no ABN — confirm before creating one without.
    if (entityType === 'trust' && !form.abn.trim() && !noAbnConfirmed) {
      setConfirmingNoAbn(true);
      return;
    }
    setSaving(true);
    try {
      const { data: org } = await api.post('/organizations', {
        name: form.name.trim(),
        entity_type: entityType,
        trust_type: entityType === 'trust' ? form.trust_type || null : null,
        abn: form.abn.trim() || null,
        industry: form.industry.trim() || null,
        address: form.address.trim() || null,
        no_abn_confirmed: noAbnConfirmed,
      });
      await api.post(`/contacts/${contactId}/organizations`, {
        organization_id: org.id,
        role: role.trim() || null,
      });
      toast(`${typeLabel} created and linked`, 'success');
      onLinked({
        id: org.id,
        name: org.name,
        entity_type: org.entity_type,
        abn: org.abn,
        industry: org.industry,
        role: role.trim() || null,
      });
    } catch (err) {
      toast(getErrorMessage(err, `Failed to create ${typeLabel.toLowerCase()}`), 'error');
    } finally {
      setSaving(false);
      setConfirmingNoAbn(false);
    }
  };

  const back = () => {
    if (picked) { setPicked(null); return; }
    if (mode === 'create') { setMode('search'); return; }
    setEntityType(null);
    setQuery('');
    setResults([]);
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={() => { if (!saving) void requestClose(); }} />
      <div className="relative w-full max-w-lg rounded-2xl bg-background border border-border p-6 shadow-xl" style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}>
        <div className="flex items-center gap-2 mb-4">
          {entityType && (
            <button type="button" onClick={back} className="text-muted-foreground hover:text-foreground transition-colors text-[13px]" aria-label="Back">←</button>
          )}
          <h3 className="text-[17px] font-semibold text-foreground">
            {entityType ? `Add ${typeLabel}` : 'Add an Entity'}
          </h3>
        </div>

        {/* Step 1 — pick the legal structure */}
        {!entityType && (
          <>
            <p className="text-[13px] text-muted-foreground mb-3">What kind of entity are you adding?</p>
            <div className="space-y-2">
              {ENTITY_TYPES.map(t => (
                <button
                  key={t.value}
                  type="button"
                  onClick={() => setEntityType(t.value)}
                  className="w-full text-left px-4 py-3 rounded-xl border border-border hover:bg-secondary/50 hover:border-primary/40 transition-colors"
                >
                  <div className="font-medium">{t.label}</div>
                  <div className="text-[12px] text-muted-foreground">{t.description}</div>
                </button>
              ))}
            </div>
            <div className="flex gap-3 justify-end pt-4">
              <Button variant="secondary" size="md" onClick={() => void requestClose()}>Cancel</Button>
            </div>
          </>
        )}

        {/* Step 3 — confirm role on the entity picked from search */}
        {entityType && picked && (
          <div className="space-y-4">
            <div className="rounded-xl border border-border bg-secondary/40 px-4 py-3 flex items-center justify-between">
              <div>
                <div className="font-medium">{picked.name}</div>
                <div className="text-[12px] text-muted-foreground">{picked.abn || 'No ABN on file'}</div>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setPicked(null)}>Change</Button>
            </div>
            <div>
              <label className={LABEL}>Role (optional)</label>
              <Input placeholder="e.g. director, trustee, guarantor" value={role} onChange={e => setRole(e.target.value)} />
            </div>
            <div className="flex gap-3 justify-end pt-2">
              <Button variant="secondary" size="md" onClick={() => void requestClose()} disabled={saving}>Cancel</Button>
              <Button variant="primary" size="md" loading={saving} onClick={linkExisting}>Link Entity</Button>
            </div>
          </div>
        )}

        {/* Step 2a — search existing entities */}
        {entityType && !picked && mode === 'search' && (
          <>
            <Input autoFocus placeholder={`Search entities by name or ABN…`} value={query} onChange={e => setQuery(e.target.value)} />
            <div className="mt-3 max-h-64 overflow-y-auto divide-y divide-border border border-border rounded-xl">
              {results.length === 0 ? (
                <p className="px-3 py-4 text-[13px] text-muted-foreground">
                  {query ? 'No matches — create a new one below.' : 'No entities yet — create one below.'}
                </p>
              ) : (
                results.map(o => (
                  <button
                    key={o.id}
                    type="button"
                    onClick={() => setPicked(o)}
                    className="w-full text-left px-3 py-2 hover:bg-secondary/50 transition-colors"
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{o.name}</span>
                      {o.entity_type && (
                        <Badge type="custom" value={ENTITY_TYPE_CONFIG[o.entity_type].label} className={ENTITY_TYPE_CONFIG[o.entity_type].className} />
                      )}
                    </div>
                    <div className="text-[12px] text-muted-foreground">{o.abn || 'No ABN'} {o.industry ? `· ${o.industry}` : ''}</div>
                  </button>
                ))
              )}
            </div>
            <div className="flex gap-3 justify-between pt-4">
              <Button variant="secondary" size="md" onClick={() => { setForm(f => ({ ...f, name: query })); setMode('create'); }}>
                + Create new {typeLabel.toLowerCase()}
              </Button>
              <Button variant="secondary" size="md" onClick={() => void requestClose()}>Cancel</Button>
            </div>
          </>
        )}

        {/* Step 2b — create a new entity of the chosen type */}
        {entityType && !picked && mode === 'create' && (
          <div className="space-y-4">
            <div>
              <label className={LABEL}>{typeLabel} name</label>
              <Input autoFocus placeholder={entityType === 'trust' ? 'e.g. Smith Family Trust' : 'Registered name'} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={LABEL}>ABN (optional)</label>
                <Input placeholder="11 222 333 444" value={form.abn} onChange={e => setForm({ ...form, abn: e.target.value })} />
              </div>
              <div>
                <label className={LABEL}>Industry (optional)</label>
                <Input placeholder="e.g. Construction" value={form.industry} onChange={e => setForm({ ...form, industry: e.target.value })} />
              </div>
            </div>
            {entityType === 'trust' && (
              <div>
                <label className={LABEL}>Trust type (optional)</label>
                <Select value={form.trust_type} onChange={e => setForm({ ...form, trust_type: e.target.value as TrustType | '' })}>
                  <option value="">Not specified</option>
                  {TRUST_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                </Select>
              </div>
            )}
            <div>
              <label className={LABEL}>Address (optional)</label>
              <Input placeholder="Registered address" value={form.address} onChange={e => setForm({ ...form, address: e.target.value })} />
            </div>
            <div>
              <label className={LABEL}>Role (optional)</label>
              <Input placeholder="e.g. director, trustee, guarantor" value={role} onChange={e => setRole(e.target.value)} />
            </div>
            <div className="flex gap-3 justify-end pt-2">
              <Button variant="secondary" size="md" onClick={() => void requestClose()} disabled={saving}>Cancel</Button>
              <Button variant="primary" size="md" loading={saving} disabled={!form.name.trim()} onClick={() => createAndLink()}>
                Create &amp; Link
              </Button>
            </div>
          </div>
        )}
      </div>

      <TrustNoAbnDialog
        open={confirmingNoAbn}
        name={form.name}
        loading={saving}
        onConfirm={() => createAndLink(true)}
        onCancel={() => setConfirmingNoAbn(false)}
      />
    </div>,
    document.body,
  );
}

interface LendingEntryForm {
  lender_name: string;
  amount: string;
  balloon: string;
  other_broker_name: string;
  repayment_amount: string;
  repayment_frequency: '' | RepaymentFrequency;
  start_date: string;
  identifier: string;
  guarantors: GuarantorRef[];
  notes: string;
  /** Running, or how it ended — and the day it ended (required then). */
  contract_status: ContractStatus;
  ended_on: string;
}

const EMPTY_LENDING_FORM: LendingEntryForm = {
  lender_name: '', amount: '', balloon: '', other_broker_name: '',
  repayment_amount: '', repayment_frequency: '', start_date: '',
  identifier: '', guarantors: [], notes: '',
  contract_status: 'running', ended_on: '',
};

const LENDING_STATUS_OPTIONS: { value: ContractStatus; label: string }[] = [
  { value: 'running', label: 'Running' },
  { value: 'paid_off', label: 'Paid off' },
  { value: 'sold', label: 'Sold' },
  { value: 'refinanced', label: 'Refinanced' },
];

function LendingEntryModal({ contactId, entry, onClose, onSaved }: {
  contactId: string;
  entry: LendingHistoryEntry | null;
  onClose: () => void;
  onSaved: (entry: LendingHistoryEntry, mode: 'create' | 'update') => void;
}) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const isEdit = !!entry;
  const [form, setForm] = useState<LendingEntryForm>(() => entry ? {
    lender_name: entry.lender_name,
    amount: String(entry.amount),
    balloon: entry.balloon != null ? String(entry.balloon) : '',
    other_broker_name: entry.other_broker_name ?? '',
    repayment_amount: entry.repayment_amount != null ? String(entry.repayment_amount) : '',
    repayment_frequency: entry.repayment_frequency ?? '',
    start_date: entry.start_date ?? '',
    identifier: entry.identifier ?? '',
    guarantors: entry.guarantors ?? [],
    notes: entry.notes ?? '',
    contract_status: entry.closure_status ?? 'running',
    ended_on: toLocalDateInput(entry.closed_at),
  } : EMPTY_LENDING_FORM);
  const initialEndedOn = entry ? toLocalDateInput(entry.closed_at) : '';
  const closed = form.contract_status !== 'running';

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const update = <K extends keyof LendingEntryForm>(key: K, value: LendingEntryForm[K]) =>
    setForm(f => ({ ...f, [key]: value }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.lender_name.trim() || !form.amount) return;
    // Closing a running loan needs its date; an older closed one may stay "date not set".
    if (closed && !form.ended_on && !entry?.closure_status) {
      toast('Choose the date the loan was paid off, sold or refinanced', 'error');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        lender_name: form.lender_name.trim(),
        amount: parseFloat(form.amount),
        balloon: form.balloon ? parseFloat(form.balloon) : null,
        other_broker_name: form.other_broker_name.trim() || null,
        repayment_amount: form.repayment_amount ? parseFloat(form.repayment_amount) : null,
        repayment_frequency: form.repayment_frequency || null,
        start_date: form.start_date || null,
        identifier: form.identifier.trim() || null,
        guarantor_contact_ids: form.guarantors.map(g => g.id),
        notes: form.notes.trim() || null,
        contract_status: form.contract_status,
        // Only a date the desk entered or changed is sent.
        ...(closed && form.ended_on && form.ended_on !== initialEndedOn ? { ended_on: form.ended_on } : {}),
      };
      const { data } = isEdit && entry
        ? await api.patch<LendingHistoryEntry>(`/contacts/${contactId}/lending-history/${entry.id}`, payload)
        : await api.post<LendingHistoryEntry>(`/contacts/${contactId}/lending-history`, payload);
      toast(isEdit ? 'Lending entry updated' : 'Lending entry added', 'success');
      onSaved(data, isEdit ? 'update' : 'create');
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to save lending entry'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div
        className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-background border border-border p-6 shadow-xl"
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <h3 className="text-[17px] font-semibold text-foreground mb-5">{isEdit ? 'Edit Lending Entry' : 'Add Lending Entry'}</h3>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Lender Name *</label>
              <Input placeholder="e.g. Westpac" required value={form.lender_name} onChange={e => update('lender_name', e.target.value)} />
            </div>
            <div>
              <label className={LABEL}>Amount ($) *</label>
              <Input type="number" min="0" step="0.01" required value={form.amount} onChange={e => update('amount', e.target.value)} />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Balloon ($)</label>
              <Input type="number" min="0" step="0.01" value={form.balloon} onChange={e => update('balloon', e.target.value)} />
            </div>
            <div>
              <label className={LABEL}>Other Broker (if any)</label>
              <Input placeholder="Other broker's name" value={form.other_broker_name} onChange={e => update('other_broker_name', e.target.value)} />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={LABEL}>Repayment Amount ($)</label>
              <Input type="number" min="0" step="0.01" value={form.repayment_amount} onChange={e => update('repayment_amount', e.target.value)} />
            </div>
            <div>
              <label className={LABEL}>Frequency</label>
              <Select value={form.repayment_frequency} onChange={e => update('repayment_frequency', e.target.value as LendingEntryForm['repayment_frequency'])}>
                <option value="">—</option>
                {REPAYMENT_FREQUENCIES.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
              </Select>
            </div>
            <div>
              <DatePicker label="Start Date" value={form.start_date} onChange={(v) => update('start_date', v)} />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Status</label>
              <Select value={form.contract_status} onChange={e => update('contract_status', e.target.value as ContractStatus)}>
                {LENDING_STATUS_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </div>
            {closed && (
              <div>
                <DatePicker
                  label="Date ended *"
                  value={form.ended_on}
                  max={todayIso()}
                  min={form.start_date || undefined}
                  placeholder={entry?.closure_status && !entry.closed_at ? 'Date not set' : 'DD/MM/YYYY'}
                  onChange={(v) => update('ended_on', v)}
                />
                <p className="mt-1 text-[11.5px] text-muted-foreground">When it was paid off, sold or refinanced.</p>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Identifier</label>
              <Input placeholder="Contract / account number" value={form.identifier} onChange={e => update('identifier', e.target.value)} />
            </div>
            <div>
              <label className={LABEL}>Guaranteed by</label>
              <GuarantorsField
                value={form.guarantors}
                excludeContactIds={[contactId]}
                onChange={(next) => update('guarantors', next)}
              />
            </div>
          </div>

          <div>
            <label className={LABEL}>Notes</label>
            <textarea
              className="led-input w-full min-h-[70px] resize-y text-sm"
              placeholder="Optional notes"
              value={form.notes}
              onChange={e => update('notes', e.target.value)}
            />
          </div>

          <div className="flex gap-3 justify-end pt-2">
            <Button type="button" variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button type="submit" variant="primary" size="md" loading={saving}>{isEdit ? 'Save Changes' : 'Add Entry'}</Button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

/** The contact's internal notes, shown on the page and edited in place.
 *  Staff-only: this page is never shown to clients or referrers. */
function ContactNotesCard({ contactId, notes, onSaved }: {
  contactId: string;
  notes: string | null;
  onSaved: (notes: string | null) => void;
}) {
  const { toast } = useToast();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(notes ?? '');
  const [saving, setSaving] = useState(false);

  const startEdit = () => { setDraft(notes ?? ''); setEditing(true); };

  const save = async () => {
    const value = draft.trim() || null;
    if (value === (notes?.trim() || null)) { setEditing(false); return; }
    setSaving(true);
    try {
      const { data } = await api.patch<ContactDetailType>(`/contacts/${contactId}`, { notes: value });
      onSaved(data.notes ?? null);
      setEditing(false);
      toast('Notes saved', 'success');
    } catch (err) {
      toast(getErrorMessage(err, 'Could not save notes'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-lg font-semibold">Notes</h3>
        {!editing && (
          <Button variant="ghost" size="sm" onClick={startEdit}>{notes?.trim() ? 'Edit' : '+ Add'}</Button>
        )}
      </div>
      {editing ? (
        <div className="space-y-3">
          <textarea
            className="led-input w-full min-h-[140px] resize-y text-sm"
            placeholder="Internal notes about this client — only the team sees these."
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') setEditing(false);
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(); }
            }}
            autoFocus
            disabled={saving}
          />
          <div className="flex gap-2 justify-end">
            <Button variant="secondary" size="sm" onClick={() => setEditing(false)} disabled={saving}>Cancel</Button>
            <Button size="sm" onClick={save} loading={saving}>Save notes</Button>
          </div>
        </div>
      ) : notes?.trim() ? (
        <p className="text-sm whitespace-pre-wrap break-words">{notes}</p>
      ) : (
        <p className="text-sm text-muted-foreground">No notes yet. Only the team sees these.</p>
      )}
    </Card>
  );
}

export default function ContactDetail() {
  const { id } = useParams<{ id: string }>();
  const { toast } = useToast();
  const confirm = useConfirm();
  const [contact, setContact] = useState<ContactDetailType | null>(null);
  const [startingApplication, setStartingApplication] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [showNotesHistory, setShowNotesHistory] = useState(false);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [editingApp, setEditingApp] = useState<ContactApplication | null>(null);
  const [lendingModal, setLendingModal] = useState<{ entry: LendingHistoryEntry | null } | null>(null);
  const [deletingEntryId, setDeletingEntryId] = useState<string | null>(null);
  // Lending history and the commitment schedule show the same loans: bumping
  // this reloads the schedule after a change made in lending history.
  const [scheduleKey, setScheduleKey] = useState(0);
  const [arrearsKey, setArrearsKey] = useState(0);
  const refreshSchedule = () => setScheduleKey(k => k + 1);
  const [closingLoan, setClosingLoan] = useState<{ entry: LendingHistoryEntry; status: ContractStatus } | null>(null);
  const [closingLoanBusy, setClosingLoanBusy] = useState(false);
  const [addingEntity, setAddingEntity] = useState(false);
  const [unlinkingOrgId, setUnlinkingOrgId] = useState<string | null>(null);

  const handleUnlinkCompany = async (orgId: string) => {
    if (!contact) return;
    if (!(await confirm({
      title: 'Unlink this company from the contact?',
      confirmText: 'Unlink',
    }))) return;
    setUnlinkingOrgId(orgId);
    try {
      await api.delete(`/contacts/${contact.id}/organizations/${orgId}`);
      setContact(prev => prev ? { ...prev, organizations: prev.organizations.filter(o => o.id !== orgId) } : prev);
      toast('Entity unlinked', 'success');
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to unlink'), 'error');
    } finally {
      setUnlinkingOrgId(null);
    }
  };

  const handleDeleteLendingEntry = async (entryId: string) => {
    if (!contact) return;
    if (!(await confirm({
      title: 'Delete this lending entry?',
      message: 'This cannot be undone.',
      confirmText: 'Delete',
      variant: 'danger',
    }))) return;
    setDeletingEntryId(entryId);
    try {
      await api.delete(`/contacts/${contact.id}/lending-history/${entryId}`);
      setContact(prev => prev ? { ...prev, lending_history: prev.lending_history.filter(e => e.id !== entryId) } : prev);
      refreshSchedule();
      toast('Lending entry deleted', 'success');
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to delete entry'), 'error');
    } finally {
      setDeletingEntryId(null);
    }
  };

  const reload = useCallback(async () => {
    const { data } = await api.get<ContactDetailType>(`/contacts/${id}`);
    setContact(data);
  }, [id]);

  // Running ↔ paid off / sold / refinanced, from the lending history table.
  // Closing a running loan asks for notes first (same dialog as the schedule).
  const handleLoanStatus = async (entry: LendingHistoryEntry, next: ContractStatus) => {
    const current: ContractStatus = entry.closure_status ?? 'running';
    if (next === current) return;
    if (current === 'running') { setClosingLoan({ entry, status: next }); return; }
    if (next === 'running' && !(await confirm({
      title: 'Reopen this loan?',
      message: `${entry.lender_name} — $${entry.amount.toLocaleString('en-AU')} goes back on the commitment schedule as an active commitment.`,
      confirmText: 'Reopen',
    }))) return;
    try {
      if (next === 'running') await api.post(`/commitment-schedules/contracts/${entry.id}/reopen`);
      // Closed → another closed outcome keeps its notes.
      else await api.patch(`/commitment-schedules/contact/${entry.contact_id}/lines/${entry.id}`, { contract_status: next });
      await reload();
      refreshSchedule();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to change the status'), 'error');
    }
  };

  const closeLoan = async (answers: ContractClosureAnswer[]) => {
    setClosingLoanBusy(true);
    try {
      for (const a of answers) {
        await api.post(`/commitment-schedules/contracts/${a.line_id}/close`, { status: a.status, notes: a.notes || null, ended_on: a.ended_on });
      }
      setClosingLoan(null);
      toast('Loan closed', 'success');
      await reload();
      refreshSchedule();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to close the loan'), 'error');
    } finally {
      setClosingLoanBusy(false);
    }
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    setContact(null);
    setLoadError(false);
    setStartingApplication(false);
    api.get<ContactDetailType>(`/contacts/${id}`)
      .then(({ data }) => { if (active) setContact(data); })
      .catch(() => { if (active) setLoadError(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id]);

  if (loading) {
    return <DetailSkeleton blocks={3} />;
  }

  if (!contact) {
    return <div className="text-center py-20 space-y-4" role="alert"><p>{loadError ? 'Could not load this profile.' : 'Contact not found.'}</p><Button variant="secondary" onClick={() => reload().catch(() => toast('Could not load this profile', 'error'))}>Retry</Button><Link className="block text-primary" to="/admin/contacts">Back to directory</Link></div>;
  }

  return (
    <div className="space-y-6">
      <Breadcrumbs items={[
        { label: 'Clients & Contacts', href: '/admin/contacts' },
        { label: `${contact.first_name} ${contact.last_name}` },
      ]} />
      <PageHeader
        title={`${contact.first_name} ${contact.last_name}`}
        subtitle={contact.organizations.length
          ? `Linked to ${contact.organizations.map((o) => o.role ? `${o.name} (${o.role})` : o.name).join(', ')}`
          : 'Consumer'}
        action={
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>Edit details</Button>
            <Button size="sm" onClick={() => setStartingApplication(!startingApplication)}>Start application</Button>
          </div>
        }
      />

      {contact.needs_identity_review && <Card><p className="text-sm">This account may match another contact. Review possible duplicates before combining their histories.</p><Link to="/admin/contacts" className="text-sm text-primary hover:underline">Open directory and Find Duplicates</Link><Button variant="secondary" size="sm" className="ml-3" onClick={async () => {
        if (!(await confirm({ title: 'Confirm this is a separate person?', message: 'This clears the review flag without merging any records.' }))) return;
        try { await api.patch(`/contacts/${contact.id}`, { needs_identity_review: false }); await reload(); }
        catch (error) { toast(getErrorMessage(error, 'Could not resolve review'), 'error'); }
      }}>Keep as separate person</Button></Card>}
      {startingApplication && <StartContactApplication contactId={contact.id} onClose={() => setStartingApplication(false)} />}
      <nav className="flex flex-wrap gap-5 border-b border-border pb-3 text-sm" aria-label="Profile sections">
        <a href="#overview" className="hover:text-primary">Overview</a><a href="#notes" className="hover:text-primary">Notes</a><a href="#financial-position" className="hover:text-primary">Financial position</a><a href="#lending-history" className="hover:text-primary">Lending history</a><a href="#guarantees" className="hover:text-primary">Guarantees</a><a href="#referrers" className="hover:text-primary">Referrers</a><a href="#entities" className="hover:text-primary">Entities</a><a href="#portal-access" className="hover:text-primary">Portal access</a>
      </nav>
      <div className="grid gap-4 sm:grid-cols-3">
        <Card><p className="text-sm text-muted-foreground">Applications & settlements</p><p className="text-2xl font-semibold mt-1">{contact.applications.length}</p></Card>
        <Card><p className="text-sm text-muted-foreground">Settled applications</p><p className="text-2xl font-semibold mt-1">{contact.applications.filter(a => a.status === 'settled').length}</p></Card>
        <Card><p className="text-sm text-muted-foreground">Other loan records</p><p className="text-2xl font-semibold mt-1">{contact.lending_history.length}</p></Card>
      </div>
      {/* Profile — what lenders ask for about this person, kept here and
          reused by every loan. */}
      <section id="overview" className="scroll-mt-6">
        <PersonProfileBoard
          person={contact}
          onAddressChanged={(a) => setContact((prev) => (prev ? { ...prev, ...a } : prev))}
        />
      </section>

      <section id="notes" className="scroll-mt-6">
        <ContactNotesCard
          key={contact.id}
          contactId={contact.id}
          notes={contact.notes ?? null}
          onSaved={(notes) => setContact((prev) => (prev ? { ...prev, notes } : prev))}
        />
      </section>

      <SharedLoanNotes key={contact.id} subjectType="contact" subjectId={contact.id} />

      <section id="lending-history" className="scroll-mt-6">
        <ContactLendingHistory key={contact.id} contact={contact} onAdd={() => setLendingModal({ entry: null })} onNotes={() => setShowNotesHistory(true)} onEditLoan={entry => setLendingModal({ entry })} onDeleteLoan={handleDeleteLendingEntry} onChangeLoanStatus={(entry, next) => void handleLoanStatus(entry, next)} onEditApplication={setEditingApp} deletingId={deletingEntryId} />
      </section>
      {/* Every entity they're linked to and the loans they guarantee. */}
      <section id="guarantees" className="scroll-mt-6">
        <GuaranteeExposure key={`ge-${contact.id}-${scheduleKey}-${contact.lending_history.map(e => e.updated_at).join()}`} contactId={contact.id} />
      </section>
      <ClawbackHistory key={`cb-${contact.id}`} contactId={contact.id} />
      {/* Who brought each of this client's loans in, and how that changed. */}
      <section id="referrers" className="scroll-mt-6"><Card>
        <div className="mb-4">
          <h3 className="text-lg font-semibold">Referrers</h3>
          <p className="text-sm text-muted-foreground mt-1">
            Each application is credited to its own referrer, so a client can come to us through different referrers over time.
            Change one from the application&rsquo;s Referrals box.
          </p>
        </div>
        <p className="text-sm mb-4">
          <span className="text-muted-foreground">Introduced by: </span>
          {contact.introduced_by ? (
            <Link to={`/admin/referrers/${contact.introduced_by.id}`} className="font-medium text-primary hover:underline">
              {contact.introduced_by.organization_name || contact.introduced_by.full_name || 'Referrer'}
            </Link>
          ) : <span className="text-muted-foreground">nobody — came to us directly</span>}
          <span className="text-muted-foreground"> · the default for their new applications</span>
        </p>
        <ReferrerHistory
          history={contact.referrer_history ?? []}
          applicationLabel={(appId) => {
            const a = contact.applications.find((x) => x.id === appId);
            return a ? `${LOAN_TYPE_LABELS[a.loan_type] || a.loan_type} · $${a.amount.toLocaleString('en-AU')}` : 'Application';
          }}
          emptyText="None of this client's applications has been credited to a referrer."
        />
      </Card></section>
      <CommitmentScheduleSection key={`cs-${contact.id}`} holderType="contact" holderId={contact.id} refreshKey={scheduleKey} onChanged={() => { reload().catch(() => {}); }} onArrearsChanged={() => setArrearsKey((k) => k + 1)} />
      {showNotesHistory && id && <NotesHistoryModal subject={{ type: 'contact', id }} onClose={() => setShowNotesHistory(false)} />}
      {/* Companies */}
      <section id="entities" className="scroll-mt-6"><Card>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold">
            Entities
            <span className="ml-2 text-sm font-normal text-muted-foreground">({contact.organizations.length})</span>
          </h3>
          <Button variant="primary" size="sm" onClick={() => setAddingEntity(true)}>+ Add Entity</Button>
        </div>
        {contact.organizations.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2">No entities linked yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="pb-3 font-medium">Name</th>
                  <th className="pb-3 font-medium">Type</th>
                  <th className="pb-3 font-medium">ABN</th>
                  <th className="pb-3 font-medium">Industry</th>
                  <th className="pb-3 font-medium">Role</th>
                  <th className="pb-3 font-medium"></th>
                </tr>
              </thead>
              <tbody>
                {contact.organizations.map(org => (
                  <tr key={org.id} className="border-b border-border/50 hover:bg-secondary/30 transition-colors">
                    <td className="py-3 font-medium">
                      <Link to={`/admin/companies/${org.id}`} className="hover:underline">{org.name}</Link>
                    </td>
                    <td className="py-3">
                      {org.entity_type ? (
                        <Badge type="custom" value={ENTITY_TYPE_CONFIG[org.entity_type].label} className={ENTITY_TYPE_CONFIG[org.entity_type].className} />
                      ) : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className="py-3 text-muted-foreground">{org.abn || '—'}</td>
                    <td className="py-3 text-muted-foreground">{org.industry || '—'}</td>
                    <td className="py-3">
                      {org.role ? (
                        <Badge type="custom" value={org.role} className="bg-chart-2/10 text-chart-2" />
                      ) : '—'}
                    </td>
                    <td className="py-3">
                      <Button
                        variant="ghost"
                        size="sm"
                        loading={unlinkingOrgId === org.id}
                        onClick={() => handleUnlinkCompany(org.id)}
                      >
                        Unlink
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card></section>

      <section id="portal-access" className="scroll-mt-6"><PortalAccess key={contact.id} contact={contact} onChanged={reload} /></section>

      {/* The inquiries this contact came from — contacts are only created when a
          lead converts, so this is where the original ask is kept. */}
      {contact.leads.length > 0 && (
        <Card>
          <h3 className="text-lg font-semibold mb-4">
            Lead Inquiries
            <span className="ml-2 text-sm font-normal text-muted-foreground">({contact.leads.length})</span>
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="pb-3 font-medium">Inquiry</th>
                  <th className="pb-3 font-medium">Looking for</th>
                  <th className="pb-3 font-medium">Amount</th>
                  <th className="pb-3 font-medium">Source</th>
                  <th className="pb-3 font-medium">Notes</th>
                  <th className="pb-3 font-medium"></th>
                </tr>
              </thead>
              <tbody>
                {contact.leads.map(lead => (
                  <tr key={lead.id} className="border-b border-border/50 align-top">
                    <td className="py-3 text-muted-foreground whitespace-nowrap">
                      {formatDate(lead.created_at)}
                      {lead.converted_at && <div className="text-[12px]">Converted {formatDate(lead.converted_at)}</div>}
                    </td>
                    <td className="py-3">
                      {LOAN_CATEGORIES.find(c => c.value === lead.loan_category)?.label ?? lead.loan_category}
                      {lead.sub_type && (
                        <div className="text-[12px] text-muted-foreground">{findLoanSubType(lead.sub_type)?.short ?? lead.sub_type}</div>
                      )}
                    </td>
                    <td className="py-3">{lead.amount != null ? `$${Number(lead.amount).toLocaleString('en-AU')}` : '—'}</td>
                    <td className="py-3 text-muted-foreground">{lead.source || '—'}</td>
                    <td className="py-3 text-muted-foreground whitespace-pre-wrap max-w-md">{lead.notes || '—'}</td>
                    <td className="py-3">
                      {lead.converted_application_id && (
                        <Link to={`/admin/applications/${lead.converted_application_id}`}>
                          <Button variant="ghost" size="sm">Application</Button>
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <ArrearsSection contact={{ id: contact.id, name: [contact.first_name, contact.last_name].filter(Boolean).join(' ') }} refreshKey={arrearsKey} onChanged={() => setScheduleKey((k) => k + 1)} />

      {editing && (
        <EditContactModal
          contact={contact}
          onClose={() => setEditing(false)}
          onSaved={updated => { setContact(updated); setEditing(false); }}
        />
      )}

      {editingApp && (
        <EditLendingEntryModal
          app={editingApp}
          onClose={() => setEditingApp(null)}
          onSaved={updated => {
            setContact(prev => prev ? {
              ...prev,
              applications: prev.applications.map(a => a.id === updated.id ? updated : a),
            } : prev);
            setEditingApp(null);
          }}
        />
      )}

      {addingEntity && contact && (
        <AddEntityModal
          contactId={contact.id}
          excludeIds={new Set(contact.organizations.map(o => o.id))}
          onClose={() => setAddingEntity(false)}
          onLinked={(org) => {
            setContact(prev => prev ? {
              ...prev,
              organizations: [
                ...prev.organizations,
                {
                  id: org.id,
                  name: org.name,
                  entity_type: org.entity_type,
                  abn: org.abn,
                  industry: org.industry,
                  address: null,
                  notes: null,
                  role: org.role,
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                },
              ],
            } : prev);
            setAddingEntity(false);
          }}
        />
      )}

      {closingLoan && (
        <ContractClosureDialog
          mode="close"
          contracts={[{
            id: closingLoan.entry.id, holder_type: 'contact', holder_id: closingLoan.entry.contact_id,
            holder_name: contact ? `${contact.first_name} ${contact.last_name}`.trim() : '',
            lender_name: closingLoan.entry.lender_name, contract_number: closingLoan.entry.identifier,
            settled_date: closingLoan.entry.start_date, amount: closingLoan.entry.amount, ours: !!closingLoan.entry.arranged_by_us, matched: [],
          }]}
          initialStatus={closingLoan.status === 'running' ? undefined : closingLoan.status}
          busy={closingLoanBusy}
          onCancel={() => setClosingLoan(null)}
          onConfirm={(answers) => void closeLoan(answers)}
        />
      )}

      {lendingModal && contact && (
        <LendingEntryModal
          contactId={contact.id}
          entry={lendingModal.entry}
          onClose={() => setLendingModal(null)}
          onSaved={(saved, mode) => {
            setContact(prev => prev ? {
              ...prev,
              lending_history: mode === 'create'
                ? [saved, ...prev.lending_history]
                : prev.lending_history.map(e => e.id === saved.id ? saved : e),
            } : prev);
            setLendingModal(null);
            refreshSchedule();
          }}
        />
      )}
    </div>
  );
}
