import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Building2, X } from 'lucide-react';
import api from '../../api/client';
import { useToast } from '../../components/Toast';
import DuplicateReviewModal from '../../components/DuplicateReviewModal';
import { DuplicateWarning } from '../../components/DuplicateWarning';
import TrustNoAbnDialog from '../../components/TrustNoAbnDialog';
import { useOrganizationDuplicateCheck } from '../../hooks/useDuplicateCheck';
import { useDiscardGuard } from '../../hooks/useDiscardGuard';
import { Card, PageHeader, Button, Badge, Input, Select, AbrResultCard, AbrNameSearchResults, EmptyState, TableSkeleton } from '../../components/ui';
import { formatDate, getErrorMessage } from '../../lib/utils';
import { ENTITY_TYPES, ENTITY_TYPE_CONFIG, TRUST_TYPES, hasAcn } from '../../lib/constants';
import { useAbrLookup, useAbrNameSearch } from '../../hooks/useAbrLookup';
import { abnValidationError, acnFromAbn, acnValidationError, formatAcn } from '../../lib/acn';
import type { EntityType, Organization, PaginatedResponse, TrustType } from '../../types';

interface NewCompanyForm {
  name: string;
  entity_type: EntityType | '';
  trust_type: TrustType | '';
  abn: string;
  acn: string;
  industry: string;
  address: string;
  notes: string;
}

const EMPTY: NewCompanyForm = { name: '', entity_type: '', trust_type: '', abn: '', acn: '', industry: '', address: '', notes: '' };

function NewCompanyModal({ onClose, onCreated }: { onClose: () => void; onCreated: (company: Organization) => void }) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<NewCompanyForm>(EMPTY);
  const [confirmingNoAbn, setConfirmingNoAbn] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const abr = useAbrLookup(form.abn);
  // Name search is the way in when there's no ABN yet; once one is entered the
  // ABN lookup below is authoritative, so stop searching by name.
  const [abrDismissedFor, setAbrDismissedFor] = useState('');
  const abrNames = useAbrNameSearch(form.abn.trim() ? '' : form.name);
  const showAbrNames = abrNames.enabled && abrDismissedFor !== form.name.trim();
  const possibleDuplicates = useOrganizationDuplicateCheck(form);

  const isTrust = form.entity_type === 'trust';
  // An ACN only exists for companies; keep it visible if one was already captured.
  // On a trust the field is still offered, because the ACN a broker has to hand is
  // the corporate trustee's — the trust itself never has one.
  const showAcn = hasAcn(form.entity_type) || isTrust || !!form.acn.trim();

  // ASIC has no per-record API to confirm these against, so the check digits and
  // the ABN/ACN relationship are the whole of what we can verify.
  const abnError = abnValidationError(form.abn);
  const acnError = acnValidationError(form.acn, form.abn, form.entity_type || null);
  // A company's ABN ends in its ACN, so a blank ACN can be filled from the ABN.
  const derivedAcn = hasAcn(form.entity_type) && !form.acn.trim() ? acnFromAbn(form.abn) : null;

  useEffect(() => { nameRef.current?.focus(); }, []);

  // Clicking outside, Escape, X or Cancel asks before throwing away a
  // half-filled form. Escape is left to the no-ABN prompt while it is open.
  const dirty = (Object.keys(EMPTY) as (keyof NewCompanyForm)[]).some(k => form[k].trim() !== '');
  const requestClose = useDiscardGuard(dirty, onClose, { escape: !saving && !confirmingNoAbn });

  const create = async (noAbnConfirmed: boolean) => {
    setSaving(true);
    try {
      const { data } = await api.post<Organization>('/organizations', {
        name: form.name.trim(),
        entity_type: form.entity_type || null,
        trust_type: isTrust ? form.trust_type || null : null,
        abn: form.abn.trim() || null,
        acn: showAcn ? form.acn.trim() || null : null,
        industry: form.industry.trim() || null,
        address: form.address.trim() || null,
        notes: form.notes.trim() || null,
        no_abn_confirmed: noAbnConfirmed,
      });
      toast(isTrust ? 'Trust created' : 'Entity created', 'success');
      onCreated(data);
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to create entity'), 'error');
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
    // A trust may genuinely have no ABN — confirm rather than block.
    if (isTrust && !form.abn.trim()) {
      setConfirmingNoAbn(true);
      return;
    }
    await create(false);
  };

  const field = (k: keyof NewCompanyForm) => ({
    value: form[k],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm(f => ({ ...f, [k]: e.target.value })),
  });

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="fixed inset-0 bg-black/40 backdrop-blur-sm"
        style={{ animation: 'fadeIn 0.2s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
        onClick={() => { if (!saving) void requestClose(); }}
      />
      <div
        className="relative w-full max-w-lg rounded-2xl bg-background border border-border shadow-xl overflow-hidden"
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <div className="flex items-start justify-between gap-3 border-b border-border px-6 py-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <Building2 className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-[17px] font-semibold leading-tight text-foreground">New {isTrust ? 'Trust' : 'Entity'}</h3>
              <p className="text-[13px] text-muted-foreground">
                {isTrust ? 'Add a trust — capture its structure next' : 'Add a business to your portfolio'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void requestClose()}
            aria-label="Close"
            className="-mr-1.5 -mt-1 flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
          <div className="relative">
            <label className="block text-sm font-medium text-foreground mb-1">Name *</label>
            <Input ref={nameRef} placeholder={isTrust ? 'Smith Family Trust' : 'Acme Pty Ltd'} required {...field('name')} />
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
                onChange={e => setForm(f => ({ ...f, entity_type: e.target.value as EntityType | '', trust_type: '' }))}
              >
                <option value="">Not specified</option>
                {ENTITY_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
              </Select>
            </div>
            {isTrust && (
              <div>
                <label className="block text-sm font-medium text-foreground mb-1">Trust type</label>
                <Select
                  value={form.trust_type}
                  onChange={e => setForm(f => ({ ...f, trust_type: e.target.value as TrustType | '' }))}
                >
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
              <Input placeholder="Construction" {...field('industry')} />
            </div>
          </div>
          <DuplicateWarning matches={possibleDuplicates} />
          {abr.enabled && (
            <AbrResultCard
              record={abr.record}
              loading={abr.loading}
              onApply={(r) => setForm(f => ({
                ...f,
                name: f.name.trim() ? f.name : r.name,
                abn: r.abn,
                acn: r.acn || f.acn,
              }))}
            />
          )}
          <div className="flex items-center gap-3 pt-1">
            <div className="h-px flex-1 bg-border" />
            <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Additional details</span>
            <div className="h-px flex-1 bg-border" />
          </div>
          <div>
            <label className="block text-sm font-medium text-foreground mb-1">Address</label>
            <Input placeholder="123 Example St, Suburb, NSW 2000" {...field('address')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-foreground mb-1">Notes</label>
            <textarea className="led-input w-full min-h-[60px] resize-y text-sm" placeholder="Internal notes…" {...field('notes')} />
          </div>
          <div className="flex gap-3 justify-end pt-2">
            <Button type="button" variant="secondary" size="md" onClick={() => void requestClose()} disabled={saving}>Cancel</Button>
            <Button type="submit" variant="primary" size="md" loading={saving} disabled={!!abnError || !!acnError}>Create {isTrust ? 'Trust' : 'Entity'}</Button>
          </div>
        </form>
      </div>

      <TrustNoAbnDialog
        open={confirmingNoAbn}
        name={form.name}
        loading={saving}
        onConfirm={() => create(true)}
        onCancel={() => setConfirmingNoAbn(false)}
      />
    </div>,
    document.body,
  );
}

// The list's type filters. Companies include corporate trustees; "Not set"
// finds entities whose structure was never picked (fix them from the entity).
type TypeFilter = '' | 'sole_trader' | 'company' | 'trust' | 'partnership' | 'none';
const TYPE_FILTERS: { value: TypeFilter; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'sole_trader', label: 'Sole traders' },
  { value: 'company', label: 'Companies' },
  { value: 'trust', label: 'Trusts' },
  { value: 'partnership', label: 'Partnerships' },
  { value: 'none', label: 'Not set' },
];

export default function Companies() {
  const { toast } = useToast();
  const navigate = useNavigate();
  const [companies, setCompanies] = useState<Organization[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [showNew, setShowNew] = useState(false);
  const [showDedupe, setShowDedupe] = useState(false);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('');
  const [typeCounts, setTypeCounts] = useState<Partial<Record<TypeFilter | 'all', number>>>({});
  const perPage = 20;

  // What the list shows: the submitted search, the type filter and the page.
  // Changing any of them (or bumping reloadKey) fetches again.
  const [query, setQuery] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({ page: String(page), per_page: String(perPage) });
    if (query) params.set('search', query);
    if (typeFilter) params.set('entity_type', typeFilter);
    api.get<PaginatedResponse<Organization> & { type_counts?: Record<string, number> }>(`/organizations?${params}`)
      .then(({ data }) => {
        if (cancelled) return;
        setCompanies(data.items);
        setTotal(data.total);
        setTypeCounts(data.type_counts ?? {});
      })
      .catch(() => { if (!cancelled) toast('Failed to load entities', 'error'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [page, query, typeFilter, reloadKey, toast]);

  const refetch = (changes: { page?: number; query?: string; type?: TypeFilter } = {}) => {
    setLoading(true);
    if (changes.page !== undefined) setPage(changes.page);
    if (changes.query !== undefined) setQuery(changes.query);
    if (changes.type !== undefined) setTypeFilter(changes.type);
    setReloadKey((k) => k + 1);
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    refetch({ page: 1, query: search.trim() });
  };

  const chooseType = (t: TypeFilter) => refetch({ page: 1, type: t });

  const totalPages = Math.ceil(total / perPage);
  const filterLabel = TYPE_FILTERS.find((f) => f.value === typeFilter)?.label.toLowerCase();

  return (
    <div className="space-y-6">
      <PageHeader
        title="Entities"
        subtitle={`${total} entit${total === 1 ? 'y' : 'ies'}`}
        action={
          <div className="flex gap-2">
            <Button onClick={() => setShowDedupe(true)} variant="secondary" size="sm">Find Duplicates</Button>
            <Button onClick={() => setShowNew(true)} variant="primary" size="sm">New Entity</Button>
          </div>
        }
      />

      <Card>
        <form onSubmit={handleSearch} className="flex items-center gap-3 mb-4">
          <Input
            placeholder="Search by name or ABN…"
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="flex-1"
          />
          <Button type="submit" size="sm">Search</Button>
        </form>

        <div className="flex flex-wrap gap-1.5 mb-4" role="radiogroup" aria-label="Entity type">
          {TYPE_FILTERS.filter((f) => f.value !== 'none' || (typeCounts.none ?? 0) > 0 || typeFilter === 'none').map((f) => {
            const count = typeCounts[f.value || 'all'];
            const on = typeFilter === f.value;
            return (
              <button
                key={f.value || 'all'}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => chooseType(f.value)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors ${on ? 'border-foreground bg-foreground text-background' : 'border-border text-muted-foreground hover:text-foreground hover:border-foreground/40'}`}
              >
                {f.label}
                {count != null && <span className={`tabular-nums ${on ? 'opacity-80' : 'opacity-70'}`}>{count}</span>}
              </button>
            );
          })}
        </div>

        {loading ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <tbody>
                <TableSkeleton rows={8} widths={[160, 90, 110, 100, 40, 40, 90]} />
              </tbody>
            </table>
          </div>
        ) : companies.length === 0 ? (
          query || typeFilter ? (
            <p className="text-center py-12 text-muted-foreground">
              {typeFilter === 'none' ? 'Every entity has its structure set.' : `No ${filterLabel ?? 'entities'}${query ? ' match your search' : ' yet'}.`}
            </p>
          ) : (
            <EmptyState title="No entities yet" description='Click "New Entity" to add one.' />
          )
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-muted-foreground">
                    <th className="pb-3 font-medium">Name</th>
                    <th className="pb-3 font-medium">Type</th>
                    <th className="pb-3 font-medium">ABN</th>
                    <th className="pb-3 font-medium">Industry</th>
                    <th className="pb-3 font-medium">Contacts</th>
                    <th className="pb-3 font-medium">Applications</th>
                    <th className="pb-3 font-medium">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {companies.map(c => (
                    <tr
                      key={c.id}
                      className="border-b border-border/50 hover:bg-secondary/30 transition-colors cursor-pointer"
                      onClick={() => navigate(`/admin/companies/${c.id}`)}
                    >
                      <td className="py-3 font-medium">{c.name}</td>
                      <td className="py-3">
                        {c.entity_type
                          ? <Badge type="custom" value={ENTITY_TYPE_CONFIG[c.entity_type].label} className={ENTITY_TYPE_CONFIG[c.entity_type].className} />
                          : <span className="text-muted-foreground">—</span>}
                      </td>
                      <td className="py-3 text-muted-foreground">
                        {c.abn || (c.entity_type === 'trust' && c.no_abn_confirmed ? 'No ABN (confirmed)' : '—')}
                      </td>
                      <td className="py-3 text-muted-foreground">{c.industry || '—'}</td>
                      <td className="py-3">
                        <Badge type="custom" value={String(c.contact_count)} className="bg-chart-2/10 text-chart-2" />
                      </td>
                      <td className="py-3">
                        <Badge type="custom" value={String(c.application_count)} className="bg-blue-500/10 text-blue-600 dark:text-blue-400" />
                      </td>
                      <td className="py-3 text-muted-foreground">{formatDate(c.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div className="flex items-center justify-between mt-4">
                <p className="text-sm text-muted-foreground">Page {page} of {totalPages}</p>
                <div className="flex gap-2">
                  <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => refetch({ page: page - 1 })}>Previous</Button>
                  <Button size="sm" variant="secondary" disabled={page >= totalPages} onClick={() => refetch({ page: page + 1 })}>Next</Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>

      {showDedupe && (
        <DuplicateReviewModal
          kind="organizations"
          onClose={() => setShowDedupe(false)}
          onChanged={() => refetch({ page: 1 })}
        />
      )}

      {showNew && (
        <NewCompanyModal
          onClose={() => setShowNew(false)}
          onCreated={(company) => { setShowNew(false); navigate(`/admin/companies/${company.id}`); }}
        />
      )}
    </div>
  );
}
