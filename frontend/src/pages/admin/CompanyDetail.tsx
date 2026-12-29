import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams } from 'react-router-dom';
import api from '../../api/client';
import { useToast } from '../../components/Toast';
import { useConfirm } from '../../hooks/useConfirm';
import { Card, PageHeader, Button, Badge, Input, Select, AbrResultCard, AbrNameSearchResults, Breadcrumbs, DetailSkeleton, AssetHoverIcon } from '../../components/ui';
import TrustNoAbnDialog from '../../components/TrustNoAbnDialog';
import TrustStructureSection from '../../components/TrustStructureSection';
import ArrearsSection from '../../components/arrears/ArrearsSection';
import CommitmentScheduleSection from '../../components/CommitmentScheduleSection';
import NotesHistoryModal from '../../components/notes/NotesHistoryModal';
import SharedLoanNotes from '../../components/notes/SharedLoanNotes';
import EntityGuarantorsChart from '../../components/orgchart/EntityGuarantorsChart';
import ReferrerHistory from '../../components/ReferrerHistory';
import { ClawbackHistory } from '../../components/ClawbacksPanel';
import AbnHistory from '../../components/AbnHistory';
import EntityNotes from '../../components/EntityNotes';
import { AccountantPanel, AddressHistoryPanel } from '../../components/EntityProfile';
import { PanelLink, ProfilePanel, StatusChip } from '../../components/profile/ProfileUi';
import { durationSince, formatDate, getErrorMessage } from '../../lib/utils';
import { ENTITY_TYPES, ENTITY_TYPE_CONFIG, LOAN_TYPE_LABELS, TRUST_TYPES, hasAcn } from '../../lib/constants';
import { applicantName } from '../../lib/applicantName';
import { useAbrLookup, useAbrNameSearch } from '../../hooks/useAbrLookup';
import { abnValidationError, acnFromAbn, acnValidationError, formatAcn } from '../../lib/acn';
import type { EntityType, OrganizationDetail, OrganizationContactLite, TrustType } from '../../types';

interface EditForm {
  name: string;
  entity_type: EntityType | '';
  trust_type: TrustType | '';
  abn: string;
  acn: string;
  industry: string;
}

function EditCompanyModal({ company, onClose, onSaved }: {
  company: OrganizationDetail;
  onClose: () => void;
  onSaved: (c: OrganizationDetail) => void;
}) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const [confirmingNoAbn, setConfirmingNoAbn] = useState(false);
  const [form, setForm] = useState<EditForm>({
    name: company.name,
    entity_type: company.entity_type ?? '',
    trust_type: company.trust_type ?? '',
    abn: company.abn ?? '',
    acn: company.acn ?? '',
    industry: company.industry ?? '',
  });
  const nameRef = useRef<HTMLInputElement>(null);
  const abr = useAbrLookup(form.abn);
  // Only search once the name is actually being edited and no ABN is set — otherwise
  // opening the modal on a saved company would immediately pop a list of matches.
  const [abrDismissedFor, setAbrDismissedFor] = useState('');
  const nameEdited = form.name.trim() !== (company.name || '').trim();
  const abrNames = useAbrNameSearch(!nameEdited || form.abn.trim() ? '' : form.name);
  const showAbrNames = abrNames.enabled && abrDismissedFor !== form.name.trim();

  const isTrust = form.entity_type === 'trust';
  // An ACN only exists for companies; keep it visible if one was already captured.
  // On a trust the field is still offered, because the ACN a broker has to hand is
  // the corporate trustee's — the trust itself never has one.
  const showAcn = hasAcn(form.entity_type) || isTrust || !!form.acn.trim();

  // ASIC has no per-record API to confirm these against, so the check digits and
  // the ABN/ACN relationship are the whole of what we can verify. Catching a
  // transposition here beats discovering it on a lender's contract.
  const abnError = abnValidationError(form.abn);
  const acnError = acnValidationError(form.acn, form.abn, form.entity_type || null);
  // A company's ABN ends in its ACN, so a blank ACN can be filled from the ABN.
  const derivedAcn = hasAcn(form.entity_type) && !form.acn.trim() ? acnFromAbn(form.abn) : null;

  useEffect(() => {
    nameRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const save = async (noAbnConfirmed: boolean) => {
    setSaving(true);
    try {
      const { data } = await api.patch(`/organizations/${company.id}`, {
        name: form.name.trim(),
        entity_type: form.entity_type || null,
        trust_type: isTrust ? form.trust_type || null : null,
        abn: form.abn.trim() || null,
        acn: showAcn ? form.acn.trim() || null : null,
        industry: form.industry.trim() || null,
        ...(noAbnConfirmed && { no_abn_confirmed: true }),
      });
      toast('Entity updated', 'success');
      onSaved({ ...company, ...data });
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to update entity'), 'error');
    } finally {
      setSaving(false);
      setConfirmingNoAbn(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) return;
    // The backend rejects these too; stopping here keeps the inline message on
    // the offending field rather than replacing it with a toast.
    if (abnError || acnError) return;
    // Re-confirm whenever this save would leave a trust without an ABN.
    if (isTrust && !form.abn.trim() && !company.no_abn_confirmed) {
      setConfirmingNoAbn(true);
      return;
    }
    await save(false);
  };

  const field = (k: keyof EditForm) => ({
    value: form[k],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm(f => ({ ...f, [k]: e.target.value })),
  });

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full max-w-lg rounded-2xl bg-background border border-border p-6 shadow-xl" style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}>
        <h3 className="text-[17px] font-semibold text-foreground mb-4">Edit {isTrust ? 'Trust' : 'Entity'}</h3>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="relative">
            <label className="block text-sm font-medium text-foreground mb-1">Name *</label>
            <Input ref={nameRef} required {...field('name')} />
            {showAbrNames && (
              <AbrNameSearchResults
                matches={abrNames.matches}
                loading={abrNames.loading}
                searched={abrNames.searched}
                onSelect={(r) => {
                  setForm(f => ({ ...f, name: r.name, abn: r.abn, acn: r.acn || f.acn }));
                  setAbrDismissedFor(r.name.trim());
                }}
                onDismiss={() => setAbrDismissedFor(form.name.trim())}
              />
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-foreground mb-1">Entity type</label>
              <Select
                value={form.entity_type}
                onChange={e => setForm(f => ({ ...f, entity_type: e.target.value as EntityType | '', trust_type: e.target.value === 'trust' ? f.trust_type : '' }))}
              >
                <option value="">Not specified</option>
                {ENTITY_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
              </Select>
            </div>
            {isTrust && (
              <div>
                <label className="block text-sm font-medium text-foreground mb-1">Trust type</label>
                <Select value={form.trust_type} onChange={e => setForm(f => ({ ...f, trust_type: e.target.value as TrustType | '' }))}>
                  <option value="">Not specified</option>
                  {TRUST_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                </Select>
              </div>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-foreground mb-1">ABN{isTrust ? ' (optional for a trust)' : ''}</label>
              <Input placeholder="12 345 678 901" error={abnError || undefined} {...field('abn')} />
            </div>
            {showAcn && (
              <div>
                <label className="block text-sm font-medium text-foreground mb-1">{isTrust ? 'Trustee ACN' : 'ACN'}</label>
                <Input placeholder="123 456 789" error={acnError || undefined} {...field('acn')} />
                {isTrust && !acnError && (
                  <p className="mt-1.5 text-[12px] text-muted-foreground">
                    A trust has no ACN of its own — record its corporate trustee's here.
                  </p>
                )}
                {derivedAcn && (
                  <button
                    type="button"
                    className="mt-1.5 text-[12px] font-medium text-primary hover:underline"
                    onClick={() => setForm(f => ({ ...f, acn: derivedAcn }))}
                  >
                    Use {formatAcn(derivedAcn)} from the ABN
                  </button>
                )}
              </div>
            )}
            <div>
              <label className="block text-sm font-medium text-foreground mb-1">Industry</label>
              <Input {...field('industry')} />
            </div>
          </div>
          {abr.enabled && (
            <AbrResultCard
              record={abr.record}
              loading={abr.loading}
              onApply={(r) => setForm(f => ({ ...f, name: r.name, abn: r.abn, acn: r.acn || f.acn }))}
            />
          )}
          <p className="text-[12px] text-muted-foreground">The business address and its history are edited from the Business address panel.</p>
          <div className="flex gap-3 justify-end pt-2">
            <Button type="button" variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button type="submit" variant="primary" size="md" loading={saving} disabled={!!abnError || !!acnError}>Save Changes</Button>
          </div>
        </form>
      </div>

      <TrustNoAbnDialog
        open={confirmingNoAbn}
        name={form.name}
        loading={saving}
        onConfirm={() => save(true)}
        onCancel={() => setConfirmingNoAbn(false)}
      />
    </div>,
    document.body,
  );
}

// Roles offered on the entity page, by entity type — mirror ENTITY_ROLES in
// backend/app/services/entity_parties.py. One person can hold several.
const ENTITY_ROLES: Record<string, string[]> = {
  company: ['Director', 'Secretary', 'Shareholder', 'Guarantor', 'Authorised signatory', 'Beneficial owner', 'Accountant', 'Contact'],
  trustee: ['Director', 'Secretary', 'Shareholder', 'Guarantor', 'Authorised signatory', 'Beneficial owner', 'Accountant', 'Contact'],
  trust: ['Guarantor', 'Authorised signatory', 'Beneficial owner', 'Accountant', 'Contact'],
  partnership: ['Partner', 'Guarantor', 'Authorised signatory', 'Accountant', 'Contact'],
  sole_trader: ['Owner', 'Guarantor', 'Accountant', 'Contact'],
};
const DEFAULT_ROLES = ['Director', 'Partner', 'Owner', 'Guarantor', 'Authorised signatory', 'Secretary', 'Shareholder', 'Accountant', 'Contact'];
// Mirrors is_signing_role(): these put someone on the entity's live applications.
const signs = (role: string) => {
  const r = role.trim().toLowerCase();
  return ['director', 'guarantor', 'signator'].some((w) => r.includes(w)) || ['partner', 'owner', 'sole trader', 'proprietor'].includes(r);
};
const splitRoles = (role: string | null) => (role || '').split(',').map((r) => r.trim()).filter(Boolean);

type SavedPerson = OrganizationContactLite & { added_to_applications?: number };

/** Add someone to the entity in one or more roles — an existing contact or a
 *  new person — or (with `editing`) change the roles a linked person holds.
 *  Directors, guarantors and signatories go onto the entity's live
 *  applications straight away, with their invite. */
function PersonModal({ companyId, entityType, excludeIds, editing, onClose, onSaved }: {
  companyId: string;
  entityType: string | null;
  excludeIds: Set<string>;
  editing?: OrganizationContactLite;
  onClose: () => void;
  onSaved: (person: SavedPerson, isNew: boolean) => void;
}) {
  const { toast } = useToast();
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<{ id: string; first_name: string; last_name: string; email: string | null; phone: string | null }[]>([]);
  const [picked, setPicked] = useState<typeof results[number] | null>(null);
  const [person, setPerson] = useState({ first_name: '', last_name: '', email: '', phone: '' });
  const held = splitRoles(editing?.role ?? null);
  const base = ENTITY_ROLES[entityType || ''] ?? DEFAULT_ROLES;
  // Keep any role already held that isn't in the standard list (older free text).
  const options = [...base, ...held.filter((h) => !base.some((b) => b.toLowerCase() === h.toLowerCase()))];
  const [roles, setRoles] = useState<Set<string>>(() => new Set(
    held.map((h) => options.find((o) => o.toLowerCase() === h.toLowerCase()) ?? h),
  ));
  const [otherRole, setOtherRole] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (editing || mode !== 'existing') return;
    let cancelled = false;
    const t = setTimeout(() => {
      api.get('/contacts', { params: { search: query || undefined, page: 1, per_page: 20 } })
        .then(({ data }) => {
          if (cancelled) return;
          setResults((data.items || []).filter((c: { id: string }) => !excludeIds.has(c.id)));
        })
        .catch(() => { if (!cancelled) setResults([]); });
    }, 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [query, excludeIds, mode, editing]);

  const toggleRole = (r: string) => setRoles((prev) => {
    const next = new Set(prev);
    if (next.has(r)) next.delete(r); else next.add(r);
    return next;
  });

  const chosen = [...roles, ...(otherRole.trim() ? [otherRole.trim()] : [])];
  const willSign = chosen.some(signs);

  const submit = async () => {
    if (!chosen.length) { toast('Choose at least one role', 'error'); return; }
    if (!editing && mode === 'existing' && !picked) { toast('Choose a contact', 'error'); return; }
    if (!editing && mode === 'new' && (!person.first_name.trim() || !person.last_name.trim())) {
      toast('Enter their first and last name', 'error');
      return;
    }
    setSaving(true);
    try {
      const { data } = editing
        ? await api.patch<SavedPerson>(`/organizations/${companyId}/contacts/${editing.id}`, { roles: chosen })
        : await api.post<SavedPerson>(`/organizations/${companyId}/people`, mode === 'existing'
          ? { contact_id: picked!.id, roles: chosen }
          : { ...person, email: person.email.trim() || null, phone: person.phone.trim() || null, roles: chosen });
      const n = data.added_to_applications ?? 0;
      toast(n
        ? `Saved — added to ${n} live application${n === 1 ? '' : 's'}${data.email ? ' and sent their invite' : ' (no email yet, so no invite)'}`
        : 'Saved', 'success');
      onSaved(data, !editing);
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to save'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const tabCls = (active: boolean) =>
    `flex-1 rounded-lg px-3 py-1.5 text-[13px] font-medium ${active ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl bg-background border border-border p-6 shadow-xl" style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}>
        <h3 className="text-[17px] font-semibold text-foreground mb-4">
          {editing ? `Roles — ${editing.first_name} ${editing.last_name}` : 'Add a person'}
        </h3>

        {!editing && (
          <div className="mb-4 flex gap-1 rounded-xl bg-secondary/60 p-1" role="tablist">
            <button type="button" role="tab" aria-selected={mode === 'new'} className={tabCls(mode === 'new')} onClick={() => setMode('new')}>New person</button>
            <button type="button" role="tab" aria-selected={mode === 'existing'} className={tabCls(mode === 'existing')} onClick={() => setMode('existing')}>Existing contact</button>
          </div>
        )}

        {!editing && mode === 'new' && (
          <div className="grid gap-3 sm:grid-cols-2 mb-4">
            <Input label="First name" value={person.first_name} onChange={(e) => setPerson((p) => ({ ...p, first_name: e.target.value }))} autoFocus />
            <Input label="Last name" value={person.last_name} onChange={(e) => setPerson((p) => ({ ...p, last_name: e.target.value }))} />
            <Input label="Email" type="email" value={person.email} onChange={(e) => setPerson((p) => ({ ...p, email: e.target.value }))} />
            <Input label="Mobile" value={person.phone} onChange={(e) => setPerson((p) => ({ ...p, phone: e.target.value }))} />
            <p className="sm:col-span-2 text-[12px] text-muted-foreground -mt-1">If someone in your contacts already has this email, they&rsquo;re used instead of creating a duplicate.</p>
          </div>
        )}

        {!editing && mode === 'existing' && (
          picked ? (
            <div className="mb-4 rounded-xl border border-border bg-secondary/40 px-4 py-3 flex items-center justify-between">
              <div>
                <div className="font-medium">{picked.first_name} {picked.last_name}</div>
                <div className="text-[12px] text-muted-foreground">{picked.email || '—'}</div>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setPicked(null)}>Change</Button>
            </div>
          ) : (
            <div className="mb-4">
              <Input autoFocus placeholder="Search contacts…" value={query} onChange={(e) => setQuery(e.target.value)} />
              <div className="mt-2 max-h-56 overflow-y-auto divide-y divide-border border border-border rounded-xl">
                {results.length === 0 ? (
                  <p className="px-3 py-4 text-[13px] text-muted-foreground">No matches</p>
                ) : results.map((c) => (
                  <button key={c.id} type="button" onClick={() => setPicked(c)} className="w-full text-left px-3 py-2 hover:bg-secondary/50 transition-colors">
                    <div className="font-medium">{c.first_name} {c.last_name}</div>
                    <div className="text-[12px] text-muted-foreground">{c.email || '—'}</div>
                  </button>
                ))}
              </div>
            </div>
          )
        )}

        <div>
          <p className="block text-sm font-medium text-foreground mb-2">Roles</p>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1.5">
            {options.map((r) => (
              <label key={r} className="flex items-center gap-2 text-[13px] cursor-pointer">
                <input type="checkbox" checked={roles.has(r)} onChange={() => toggleRole(r)} />
                {r}
              </label>
            ))}
          </div>
          <div className="mt-3">
            <Input placeholder="Other role (optional)" value={otherRole} onChange={(e) => setOtherRole(e.target.value)} />
          </div>
          {willSign && (
            <p className="mt-3 rounded-lg bg-primary/5 px-3 py-2 text-[12px] text-foreground">
              Signs for the entity — they&rsquo;ll be added to its live applications as a director/guarantor
              {editing ? ' (if not already on them)' : ''} and emailed their invite to complete their details.
            </p>
          )}
        </div>

        <div className="flex gap-3 justify-end pt-5">
          <Button variant="secondary" size="md" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" size="md" loading={saving} onClick={submit}>{editing ? 'Save roles' : 'Add person'}</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default function CompanyDetail() {
  const { id } = useParams<{ id: string }>();
  const { toast } = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [company, setCompany] = useState<OrganizationDetail | null>(null);
  const [showNotesHistory, setShowNotesHistory] = useState(false);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [linkingContact, setLinkingContact] = useState(false);
  const [editingPerson, setEditingPerson] = useState<OrganizationContactLite | null>(null);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [refreshingAbr, setRefreshingAbr] = useState(false);
  const patchCompany = (patch: Partial<OrganizationDetail>) =>
    setCompany(prev => prev ? { ...prev, ...patch } : prev);

  useEffect(() => {
    if (!id) return;
    api.get<OrganizationDetail>(`/organizations/${id}`)
      .then(({ data }) => setCompany(data))
      .catch(() => toast('Failed to load entity', 'error'))
      .finally(() => setLoading(false));
  }, [id]);

  const handleUnlink = async (contactId: string) => {
    if (!company) return;
    if (!(await confirm({
      title: 'Remove this person from the entity?',
      message: 'They stay in your contacts, and on any application they were already added to.',
      confirmText: 'Remove',
    }))) return;
    setUnlinkingId(contactId);
    try {
      await api.delete(`/organizations/${company.id}/contacts/${contactId}`);
      setCompany(prev => prev ? {
        ...prev,
        contacts: prev.contacts.filter(c => c.id !== contactId),
        contact_count: Math.max(0, prev.contact_count - 1),
      } : prev);
      toast('Removed from the entity', 'success');
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to unlink'), 'error');
    } finally {
      setUnlinkingId(null);
    }
  };

  // Bumped after "Refresh from ABR" so the ABN history card re-reads too.
  const [abnHistoryKey, setAbnHistoryKey] = useState(0);
  // The commitment schedule shows the arrears book's records: each reloads when the other changes one.
  const [scheduleKey, setScheduleKey] = useState(0);
  const [arrearsKey, setArrearsKey] = useState(0);

  const handleAbrRefresh = async () => {
    if (!company) return;
    setRefreshingAbr(true);
    try {
      const { data } = await api.post(`/organizations/${company.id}/abr-refresh`);
      setCompany(prev => prev ? { ...prev, ...data } : prev);
      setAbnHistoryKey((k) => k + 1);
      toast('Updated from the Australian Business Register', 'success');
    } catch (err) {
      toast(getErrorMessage(err, 'ABN Lookup failed'), 'error');
    } finally {
      setRefreshingAbr(false);
    }
  };

  const handleDelete = async () => {
    if (!company) return;
    if (!(await confirm({
      title: `Delete ${company.name}?`,
      message: 'This cannot be undone.',
      confirmText: 'Delete',
      variant: 'danger',
    }))) return;
    setDeleting(true);
    try {
      await api.delete(`/organizations/${company.id}`);
      toast('Entity deleted', 'success');
      navigate('/admin/companies');
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to delete entity'), 'error');
      setDeleting(false);
    }
  };

  if (loading) {
    return <DetailSkeleton blocks={3} />;
  }

  if (!company) return <p className="text-center py-20 text-muted-foreground">Entity not found.</p>;

  const excludeIds = new Set(company.contacts.map(c => c.id));
  const isTrust = company.entity_type === 'trust';
  const biz = company.business_details;
  // How long the ABN has been held — the register's stand-in for time trading.
  const abnAge = durationSince(company.abn_active_from);
  const abnActive = (company.abn_status || '').toLowerCase() === 'active';
  const tradingNames = company.trading_names.length
    ? company.trading_names
    : biz?.trading_name ? [biz.trading_name] : [];
  const abrLocation = [company.abr_state, company.abr_postcode].filter(Boolean).join(' ');
  const gstText = company.gst_registered != null
    ? (company.gst_registered ? `Registered${company.gst_from ? ` since ${formatDate(company.gst_from)}` : ''}` : 'Not registered')
    : biz?.gst_registered != null
      ? `${biz.gst_registered ? 'Registered' : 'Not registered'} (per application)`
      : '—';

  return (
    <div className="space-y-6">
      <Breadcrumbs items={[
        { label: 'Entities', href: '/admin/companies' },
        { label: company.name },
      ]} />
      <PageHeader
        title={company.name}
        subtitle={
          company.abn
            ? `ABN ${company.abn}`
            : isTrust
              ? (company.no_abn_confirmed ? 'Trust · no ABN (confirmed with accountant)' : 'Trust · no ABN on file')
              : 'Entity'
        }
        action={
          <div className="flex gap-2">
            <Button variant="primary" size="sm" onClick={() => setEditing(true)}>Edit</Button>
            <Button variant="danger" size="sm" loading={deleting} onClick={handleDelete}>Delete</Button>
          </div>
        }
      />

      {/* ABN Lookup — the register's current details beside its history, so
          "how long, any cancellations, GST gaps, moves" reads in one place. */}
      <Card padding="none" className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-[15px] font-semibold text-foreground">ABN Lookup</h2>
            <p className="mt-0.5 text-[12px] text-muted-foreground">
              {!company.abn
                ? 'No ABN on file'
                : company.abr_checked_at
                  ? `Australian Business Register · checked ${formatDate(company.abr_checked_at)}${company.abn_status ? '' : ' · not found on the register'}`
                  : 'Not yet checked against the Australian Business Register'}
            </p>
          </div>
          {company.abn && (
            <Button variant="secondary" size="sm" loading={refreshingAbr} onClick={handleAbrRefresh}>
              Refresh from ABR
            </Button>
          )}
        </div>
        <div className={`grid divide-y divide-border ${company.abn ? 'lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:divide-y-0 lg:divide-x' : ''}`}>
            <ProfilePanel
              title="Current details"
              status={company.abn && company.abn_status
                ? <StatusChip tone={abnActive ? 'ok' : 'warn'}>{company.abn_status}</StatusChip>
                : null}
            >
              <dl className="space-y-3 text-sm">
                <div className="flex justify-between"><dt className="text-muted-foreground">Name</dt><dd className="font-medium">{company.name}</dd></div>
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">Entity type</dt>
                  <dd className="text-right">
                    {company.entity_type
                      ? <Badge type="custom" value={ENTITY_TYPE_CONFIG[company.entity_type].label} className={ENTITY_TYPE_CONFIG[company.entity_type].className} />
                      : company.abr_entity_type_name || '—'}
                    {company.entity_type && company.abr_entity_type_name && (
                      <div className="text-[12px] text-muted-foreground">{company.abr_entity_type_name}</div>
                    )}
                  </dd>
                </div>
                {isTrust && (
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">Trust type</dt>
                    <dd>{TRUST_TYPES.find(t => t.value === company.trust_type)?.label || '—'}</dd>
                  </div>
                )}
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">ABN</dt>
                  <dd className="text-right">
                    {company.abn || '—'}
                    {!company.abn && isTrust && company.no_abn_confirmed && (
                      <div className="text-[12px] text-muted-foreground">
                        No ABN — confirmed with the accountant{company.no_abn_confirmed_at ? ` on ${formatDate(company.no_abn_confirmed_at)}` : ''}
                      </div>
                    )}
                  </dd>
                </div>
                {(company.acn || hasAcn(company.entity_type)) && (
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">{isTrust ? 'Trustee ACN' : 'ACN'}</dt>
                    <dd className="text-right tabular-nums">{company.acn ? formatAcn(company.acn) : '—'}</dd>
                  </div>
                )}
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Time trading</dt>
                  <dd className="text-right">
                    {abnAge || biz?.time_trading || '—'}
                    {abnAge && company.abn_active_from && (
                      <div className="text-[12px] text-muted-foreground tabular-nums">ABN active since {formatDate(company.abn_active_from)}</div>
                    )}
                    {abnAge && biz?.time_trading && (
                      <div className="text-[12px] text-muted-foreground">Client stated: {biz.time_trading}</div>
                    )}
                  </dd>
                </div>
                <div className="flex justify-between gap-4"><dt className="text-muted-foreground">GST</dt><dd className="text-right">{gstText}</dd></div>
                {tradingNames.length > 0 && (
                  <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Trading as</dt><dd className="text-right">{tradingNames.join(', ')}</dd></div>
                )}
                {biz?.business_structure && (
                  <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Business structure</dt><dd className="text-right">{biz.business_structure} <span className="text-[12px] text-muted-foreground">(per application)</span></dd></div>
                )}
                <div className="flex justify-between"><dt className="text-muted-foreground">Industry</dt><dd>{company.industry || '—'}</dd></div>
                {abrLocation && (
                  <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Registered location</dt><dd className="text-right">{abrLocation}</dd></div>
                )}
              </dl>
            </ProfilePanel>
            {company.abn && (
              <ProfilePanel title="History">
                <AbnHistory organizationId={company.id} abn={company.abn} refreshKey={abnHistoryKey} />
              </ProfilePanel>
            )}
        </div>
      </Card>

      {/* Entity profile — where the business has been, its accountant and its people. */}
      <Card padding="none" className="overflow-hidden">
        <div className="grid md:grid-cols-2 divide-y md:divide-y-0 divide-border">
          <div className="divide-y divide-border md:border-r md:border-border">
            <AddressHistoryPanel company={company} onSaved={patchCompany} />
            <AccountantPanel company={company} onSaved={patchCompany} />
          </div>
          <div className="divide-y divide-border">
            <ProfilePanel
              title="Contacts"
              status={<span className="text-[12px] text-muted-foreground tabular-nums">{company.contacts.length}</span>}
              action={<PanelLink onClick={() => setLinkingContact(true)}>+ Add person</PanelLink>}
            >
              {company.contacts.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Nobody added yet. Add the directors, guarantors and signatories — they go onto this entity&rsquo;s live applications automatically.
                </p>
              ) : (
                <ul className="divide-y divide-border/60 -my-2">
                  {company.contacts.map(c => (
                    <li key={c.id} className="group py-2.5 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Link to={`/admin/contacts/${c.id}`} className="text-sm font-medium hover:underline">{c.first_name} {c.last_name}</Link>
                          {splitRoles(c.role).map((r) => (
                            <Badge key={r} type="custom" value={r} className={signs(r) ? 'bg-primary/10 text-primary' : 'bg-chart-2/10 text-chart-2'} />
                          ))}
                          {!splitRoles(c.role).length && <span className="text-[12px] text-muted-foreground">No role</span>}
                        </div>
                        <div className="mt-0.5 text-[12px] text-muted-foreground break-all">
                          {[c.email, c.phone].filter(Boolean).join(' · ') || 'No email or phone'}
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <Button variant="ghost" size="sm" onClick={() => setEditingPerson(c)}>Roles</Button>
                        <Button variant="ghost" size="sm" loading={unlinkingId === c.id} onClick={() => handleUnlink(c.id)}>Remove</Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </ProfilePanel>
          </div>
        </div>
        <div className="border-t border-border bg-secondary/30 px-5 py-2.5 flex flex-wrap gap-x-5 gap-y-1 text-[12px] text-muted-foreground">
          <span>{company.application_count} application{company.application_count === 1 ? '' : 's'}</span>
          <span>Created {formatDate(company.created_at)}</span>
          <span>Last updated {formatDate(company.updated_at)}</span>
        </div>
      </Card>

      <EntityNotes organizationId={company.id} onLoanNotes={() => setShowNotesHistory(true)} />

      <SharedLoanNotes key={company.id} subjectType="organization" subjectId={company.id} />

      {isTrust && (
        <TrustStructureSection
          organizationId={company.id}
          parties={company.trust_parties || []}
          onChange={(trust_parties) => setCompany(prev => prev ? { ...prev, trust_parties } : prev)}
        />
      )}

      {/* Linked applications */}
      <Card>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold">
            Applications
            <span className="ml-2 text-sm font-normal text-muted-foreground">({company.applications.length})</span>
          </h3>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setShowNotesHistory(true)}
            title="Compliance, decline, lender, learnings and scratchpad notes from every loan — as PDF or Word"
          >
            Notes history
          </Button>
        </div>
        {showNotesHistory && id && (
          <NotesHistoryModal subject={{ type: 'organization', id }} onClose={() => setShowNotesHistory(false)} />
        )}
        {company.applications.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2">No applications linked to this entity yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="pb-3 font-medium">Type</th>
                  <th className="pb-3 font-medium">Amount</th>
                  <th className="pb-3 font-medium">Status</th>
                  <th className="pb-3 font-medium">Client</th>
                  <th className="pb-3 font-medium">Referrer</th>
                  <th className="pb-3 font-medium">Created</th>
                  <th className="pb-3 font-medium"></th>
                </tr>
              </thead>
              <tbody>
                {company.applications.map(a => (
                  <tr key={a.id} className="border-b border-border/50 hover:bg-secondary/30 transition-colors">
                    <td className="py-3 font-medium">
                      <div className="flex items-center gap-2">
                        <AssetHoverIcon
                          loanType={a.loan_type}
                          heading={LOAN_TYPE_LABELS[a.loan_type] ?? a.loan_type}
                          rows={[
                            { label: 'Amount', value: `$${Number(a.amount).toLocaleString('en-AU')}` },
                            { label: 'Client', value: applicantName(a) || '—' },
                            { label: 'Created', value: formatDate(a.created_at) },
                          ]}
                        />
                        <span className="capitalize">{a.loan_type.replace(/_/g, ' ')}</span>
                      </div>
                    </td>
                    <td className="py-3">${Number(a.amount).toLocaleString('en-AU')}</td>
                    <td className="py-3"><Badge value={a.status} /></td>
                    <td className="py-3 text-muted-foreground">{applicantName(a) || '—'}</td>
                    <td className="py-3">
                      {a.referrer ? (
                        <Link to={`/admin/referrers/${a.referrer.id}`} className="text-primary hover:underline">
                          {a.referrer.organization_name || a.referrer.full_name || 'Referrer'}
                        </Link>
                      ) : <span className="text-muted-foreground">Direct</span>}
                    </td>
                    <td className="py-3 text-muted-foreground">{formatDate(a.created_at)}</td>
                    <td className="py-3">
                      <Link to={`/admin/applications/${a.id}`}>
                        <Button variant="ghost" size="sm">Review</Button>
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Who brought each of the entity's loans in, and how that changed. */}
      <Card>
        <div className="mb-4">
          <h3 className="text-lg font-semibold">Referrers</h3>
          <p className="text-sm text-muted-foreground mt-1">
            Each application is credited to its own referrer — the entity may have come to us through different referrers over time.
            Change one from the application&rsquo;s Referrals box.
          </p>
        </div>
        <ReferrerHistory
          history={company.referrer_history ?? []}
          applicationLabel={(appId) => {
            const a = company.applications.find((x) => x.id === appId);
            return a ? `${LOAN_TYPE_LABELS[a.loan_type] ?? a.loan_type} · $${Number(a.amount).toLocaleString('en-AU')}${applicantName(a) ? ` · ${applicantName(a)}` : ''}` : 'Application';
          }}
          emptyText="None of this entity's applications has been credited to a referrer."
        />
      </Card>

      <ClawbackHistory key={`cb-${company.id}`} organizationId={company.id} />
      <CommitmentScheduleSection key={`cs-${company.id}`} holderType="organization" holderId={company.id} refreshKey={scheduleKey} onArrearsChanged={() => setArrearsKey((k) => k + 1)} />
      {/* Who guarantees this entity's loans (or signs for it as a guarantor). */}
      <EntityGuarantorsChart key={`eg-${company.id}`} organizationId={company.id} />
      <ArrearsSection organization={{ id: company.id, name: company.name }} refreshKey={arrearsKey} onChanged={() => setScheduleKey((k) => k + 1)} />

      {editing && (
        <EditCompanyModal
          company={company}
          onClose={() => setEditing(false)}
          onSaved={updated => { setCompany(updated); setEditing(false); }}
        />
      )}

      {(linkingContact || editingPerson) && (
        <PersonModal
          companyId={company.id}
          entityType={company.entity_type ?? null}
          excludeIds={excludeIds}
          editing={editingPerson ?? undefined}
          onClose={() => { setLinkingContact(false); setEditingPerson(null); }}
          onSaved={(saved) => {
            const person: OrganizationContactLite = {
              id: saved.id, first_name: saved.first_name, last_name: saved.last_name,
              email: saved.email, phone: saved.phone, role: saved.role,
            };
            setCompany(prev => {
              if (!prev) return prev;
              const exists = prev.contacts.some(c => c.id === person.id);
              return {
                ...prev,
                contacts: exists ? prev.contacts.map(c => (c.id === person.id ? person : c)) : [...prev.contacts, person],
                contact_count: exists ? prev.contact_count : prev.contact_count + 1,
              };
            });
            setLinkingContact(false);
            setEditingPerson(null);
          }}
        />
      )}
    </div>
  );
}
