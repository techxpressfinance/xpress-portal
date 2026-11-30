import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../../api/client';
import { useToast } from '../../components/Toast';
import { Breadcrumbs, Button, Card, Input, Select } from '../../components/ui';
import ReferrerPicker, { type PickedReferrer } from '../../components/ReferrerPicker';
import {
  APPLICATION_SECTIONS, ENTITY_TYPES, LOAN_CATEGORIES, isConsumerSubType, subTypeToLoanType,
} from '../../lib/constants';
import { getErrorMessage } from '../../lib/utils';
import type { EntitySearchResult, EntityType, LoanCategory } from '../../types';

/* Staff start an application with only what the file itself needs: the loan,
   who is borrowing (a person, or an entity and the people behind it), who
   referred it, and which sections to send the client. Personal and financial
   details live on each person's profile and are filled in there — by the team
   or by the client through the sections sent — never retyped per loan. */

interface PickedContact { id: string; name: string; email: string | null }
interface ContactHit { id: string; first_name: string; last_name: string; email: string | null; phone: string | null }

const DEFAULT_SECTIONS = ['personal', 'employment', 'expenses', 'financial_position', 'references', 'documents', 'declarations'];

function Step({ n, title, hint, children }: { n: number; title: string; hint?: string; children: ReactNode }) {
  return (
    <Card>
      <div className="mb-4">
        <h2 className="text-[15px] font-semibold"><span className="text-muted-foreground mr-1.5">{n}.</span>{title}</h2>
        {hint && <p className="text-[13px] text-muted-foreground mt-0.5">{hint}</p>}
      </div>
      {children}
    </Card>
  );
}

function Segmented<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="inline-flex rounded-xl bg-secondary/60 p-1" role="radiogroup">
      {options.map(([v, label]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} onClick={() => onChange(v)}
          className={`rounded-lg px-3 py-1.5 text-[13px] font-medium ${value === v ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
          {label}
        </button>
      ))}
    </div>
  );
}

const num = (s: string) => { const n = parseFloat(s.replace(/[$,\s]/g, '')); return Number.isFinite(n) && n >= 0 ? n : 0; };

export default function NewApplication() {
  const navigate = useNavigate();
  const { toast } = useToast();

  // 1. The loan
  const [category, setCategory] = useState<LoanCategory>(LOAN_CATEGORIES[0].value);
  const [subType, setSubType] = useState('');
  const [price, setPrice] = useState('');
  const [deposit, setDeposit] = useState('');
  const [tradeIn, setTradeIn] = useState('');
  const [asset, setAsset] = useState('');
  const [vendor, setVendor] = useState({ name: '', contact: '', phone: '' });
  const financed = Math.max(num(price) - num(deposit) - num(tradeIn), 0);

  // 2. Who's applying
  const [kind, setKind] = useState<'individual' | 'entity'>('individual');
  const [person, setPerson] = useState<PickedContact | null>(null);
  const [newPerson, setNewPerson] = useState<{ first_name: string; last_name: string; email: string; phone: string } | null>(null);
  const [entity, setEntity] = useState<EntitySearchResult | null>(null);
  const [newEntity, setNewEntity] = useState<{ name: string; abn: string; entity_type: EntityType | '' } | null>(null);
  const [query, setQuery] = useState('');
  const [contactHits, setContactHits] = useState<ContactHit[]>([]);
  const [entityHits, setEntityHits] = useState<EntitySearchResult[]>([]);

  // 3. Referrer, 4. sections
  const [referrer, setReferrer] = useState<PickedReferrer | null>(null);
  const [sections, setSections] = useState<string[]>(DEFAULT_SECTIONS);
  const [saving, setSaving] = useState(false);

  const types = LOAN_CATEGORIES.find((c) => c.value === category)?.types ?? [];
  const picking = kind === 'individual' ? !person && !newPerson : !entity && !newEntity;

  useEffect(() => {
    if (!picking || query.trim().length < 2) return;
    let active = true;
    const t = setTimeout(() => {
      const req = kind === 'individual'
        ? api.get('/contacts', { params: { search: query.trim(), page: 1, per_page: 8 } }).then(({ data }) => { if (active) setContactHits(data.items || []); })
        : api.get<EntitySearchResult[]>('/organizations/search', { params: { q: query.trim() } }).then(({ data }) => { if (active) setEntityHits(data); });
      req.catch(() => { /* search is a convenience */ });
    }, 200);
    return () => { active = false; clearTimeout(t); };
  }, [query, kind, picking]);

  const switchKind = (k: 'individual' | 'entity') => { setKind(k); setQuery(''); setContactHits([]); setEntityHits([]); };

  const create = async () => {
    if (!subType) { toast('Choose the type of loan', 'error'); return; }
    if (financed <= 0) { toast('Enter the amount', 'error'); return; }
    if (picking) { toast(kind === 'individual' ? 'Choose or add the person applying' : 'Choose or add the entity applying', 'error'); return; }
    if (newPerson && (!newPerson.first_name.trim() || !newPerson.last_name.trim())) { toast('Enter their first and last name', 'error'); return; }
    if (newEntity && !newEntity.name.trim()) { toast('Enter the entity name', 'error'); return; }
    setSaving(true);
    try {
      // The applicant, made first if new.
      let contactId = person?.id ?? null;
      let names = person ? person.name.split(' ') : [];
      if (newPerson) {
        const { data } = await api.post('/contacts', {
          first_name: newPerson.first_name.trim(), last_name: newPerson.last_name.trim(),
          email: newPerson.email.trim() || null, phone: newPerson.phone.trim() || null,
        });
        contactId = data.id;
        names = [newPerson.first_name.trim(), newPerson.last_name.trim()];
      }
      let org: { id: string; name: string; abn: string | null } | null = entity ? { id: entity.id, name: entity.name, abn: entity.abn } : null;
      if (newEntity) {
        const { data } = await api.post('/organizations', {
          name: newEntity.name.trim(), abn: newEntity.abn.trim() || null, entity_type: newEntity.entity_type || null,
        });
        org = { id: data.id, name: data.name, abn: data.abn };
      }

      const label = types.find((t) => t.value === subType)?.label;
      const funding = [
        asset.trim() && `Asset / purpose: ${asset.trim()}`,
        num(price) > 0 && `Price / amount needed: $${num(price).toLocaleString('en-AU')}`,
        num(deposit) > 0 && `Deposit: $${num(deposit).toLocaleString('en-AU')}`,
        num(tradeIn) > 0 && `Trade-in: $${num(tradeIn).toLocaleString('en-AU')}`,
        (vendor.name || vendor.contact || vendor.phone) && `Vendor / supplier: ${[vendor.name, vendor.contact, vendor.phone].filter(Boolean).join(', ')}`,
      ].filter(Boolean).join('\n');
      const { data: app } = await api.post('/applications', {
        loan_type: subTypeToLoanType(subType),
        amount: financed,
        notes: funding || null,
        // The form sub-type, so the card lands in the right loan category.
        lend_extra_data: JSON.stringify({ loan_type_details: { [isConsumerSubType(subType) ? 'consumer_loan_type' : 'commercial_loan_type']: { type: subType, label } } }),
        applicant_type: kind === 'entity' ? 'company' : 'individual',
        ...(kind === 'individual'
          ? { contact_id: contactId, applicant_first_name: names[0] || null, applicant_last_name: names.slice(1).join(' ') || null }
          : { business_organization_id: org!.id, business_name: org!.name, business_abn: org!.abn }),
      });
      await api.patch(`/applications/${app.id}/client-sections`, { sections });
      if (referrer) await api.put(`/applications/${app.id}/referrer`, { referrer_id: referrer.id });
      toast('Application created — invite the client when you’re ready', 'success');
      navigate(`/admin/applications/${app.id}`);
    } catch (err) {
      toast(getErrorMessage(err, 'Could not create the application'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const hitCls = 'w-full text-left px-3 py-2 hover:bg-secondary/50 transition-colors';
  return (
    <div className="space-y-6 max-w-3xl">
      <Breadcrumbs items={[{ label: 'Applications', href: '/admin/applications' }, { label: 'New application' }]} />
      <div>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em]">New application</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Just the loan and who&rsquo;s applying. Personal and financial details go on each person&rsquo;s profile — fill them in there, or send them to the client.
        </p>
      </div>

      <Step n={1} title="The loan">
        <Segmented value={category} options={LOAN_CATEGORIES.map((c) => [c.value, c.label] as [LoanCategory, string])} onChange={(v) => { setCategory(v); setSubType(''); }} />
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          {types.map((t) => (
            <button key={t.value} type="button" onClick={() => setSubType(t.value)}
              className={`rounded-xl border px-3 py-2.5 text-left text-[13px] transition-colors ${subType === t.value ? 'border-[var(--led-accent)] bg-[var(--led-accent-tint)]' : 'border-border hover:border-[var(--led-line-strong)]'}`}>
              <div className="font-medium">{t.short}</div>
              <div className="text-[12px] text-muted-foreground">{t.description}</div>
            </button>
          ))}
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <Input label="Price / amount needed" inputMode="decimal" placeholder="0" value={price} onChange={(e) => setPrice(e.target.value)} />
          <Input label="Deposit" inputMode="decimal" placeholder="0" value={deposit} onChange={(e) => setDeposit(e.target.value)} />
          <Input label="Trade-in" inputMode="decimal" placeholder="0" value={tradeIn} onChange={(e) => setTradeIn(e.target.value)} />
        </div>
        <p className="mt-2 text-[13px]">Amount to finance: <strong className="tabular-nums">${financed.toLocaleString('en-AU')}</strong></p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2"><Input label="Asset or purpose" placeholder="e.g. 2022 Toyota HiLux SR5, or working capital" value={asset} onChange={(e) => setAsset(e.target.value)} /></div>
          <Input label="Vendor / supplier" value={vendor.name} onChange={(e) => setVendor((v) => ({ ...v, name: e.target.value }))} />
          <div className="grid grid-cols-2 gap-3">
            <Input label="Contact" value={vendor.contact} onChange={(e) => setVendor((v) => ({ ...v, contact: e.target.value }))} />
            <Input label="Phone" type="tel" value={vendor.phone} onChange={(e) => setVendor((v) => ({ ...v, phone: e.target.value }))} />
          </div>
        </div>
      </Step>

      <Step n={2} title="Who's applying" hint="A person borrowing in their own name, or an entity — a company, trust, partnership or sole trader — with the people behind it.">
        <Segmented value={kind} options={[['individual', 'A person'], ['entity', 'An entity']]} onChange={switchKind} />
        <div className="mt-4">
          {kind === 'individual' && person && (
            <Picked label={person.name} sub={person.email || 'No email'} onClear={() => setPerson(null)} />
          )}
          {kind === 'entity' && entity && (
            <Picked
              label={entity.name}
              sub={[entity.abn && `ABN ${entity.abn}`, entity.director_count ? `${entity.director_count} ${entity.director_count === 1 ? 'person' : 'people'} added as parties automatically` : 'No people linked yet — add them on the application'].filter(Boolean).join(' · ')}
              onClear={() => setEntity(null)}
            />
          )}
          {kind === 'individual' && newPerson && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Input label="First name" value={newPerson.first_name} onChange={(e) => setNewPerson((p) => p && ({ ...p, first_name: e.target.value }))} autoFocus />
              <Input label="Last name" value={newPerson.last_name} onChange={(e) => setNewPerson((p) => p && ({ ...p, last_name: e.target.value }))} />
              <Input label="Email" type="email" value={newPerson.email} onChange={(e) => setNewPerson((p) => p && ({ ...p, email: e.target.value }))} />
              <Input label="Mobile" type="tel" value={newPerson.phone} onChange={(e) => setNewPerson((p) => p && ({ ...p, phone: e.target.value }))} />
              <button type="button" className="text-left text-[12px] text-primary hover:underline" onClick={() => setNewPerson(null)}>Search existing contacts instead</button>
            </div>
          )}
          {kind === 'entity' && newEntity && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2"><Input label="Entity name" value={newEntity.name} onChange={(e) => setNewEntity((x) => x && ({ ...x, name: e.target.value }))} autoFocus /></div>
              <Input label="ABN" value={newEntity.abn} onChange={(e) => setNewEntity((x) => x && ({ ...x, abn: e.target.value }))} />
              <Select label="Type" value={newEntity.entity_type} onChange={(e) => setNewEntity((x) => x && ({ ...x, entity_type: e.target.value as EntityType | '' }))}>
                <option value="">Not specified</option>
                {ENTITY_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </Select>
              <p className="sm:col-span-2 text-[12px] text-muted-foreground">The register details fill in from the ABN. Add its directors and the accountant on the entity&rsquo;s page.</p>
              <button type="button" className="text-left text-[12px] text-primary hover:underline" onClick={() => setNewEntity(null)}>Search existing entities instead</button>
            </div>
          )}
          {picking && (
            <>
              <Input placeholder={kind === 'individual' ? 'Search contacts by name or email…' : 'Search entities by name or ABN…'} value={query} onChange={(e) => setQuery(e.target.value)} />
              {query.trim().length >= 2 && (
                <div className="mt-2 max-h-60 overflow-y-auto divide-y divide-border rounded-xl border border-border">
                  {kind === 'individual'
                    ? contactHits.map((c) => (
                      <button key={c.id} type="button" className={hitCls} onClick={() => setPerson({ id: c.id, name: `${c.first_name} ${c.last_name}`, email: c.email })}>
                        <div className="font-medium text-sm">{c.first_name} {c.last_name}</div>
                        <div className="text-[12px] text-muted-foreground">{[c.email, c.phone].filter(Boolean).join(' · ') || '—'}</div>
                      </button>
                    ))
                    : entityHits.map((o) => (
                      <button key={o.id} type="button" className={hitCls} onClick={() => setEntity(o)}>
                        <div className="font-medium text-sm">{o.name}</div>
                        <div className="text-[12px] text-muted-foreground">{[o.abn && `ABN ${o.abn}`, `${o.director_count} linked`].filter(Boolean).join(' · ')}</div>
                      </button>
                    ))}
                  {(kind === 'individual' ? contactHits : entityHits).length === 0 && <p className="px-3 py-3 text-[13px] text-muted-foreground">No matches.</p>}
                </div>
              )}
              <button
                type="button"
                className="mt-2 text-[13px] font-medium text-primary hover:underline"
                onClick={() => (kind === 'individual'
                  ? setNewPerson({ first_name: '', last_name: '', email: '', phone: '' })
                  : setNewEntity({ name: query.trim(), abn: '', entity_type: '' }))}
              >
                + {kind === 'individual' ? 'New person' : 'New entity'}
              </button>
            </>
          )}
        </div>
      </Step>

      <Step n={3} title="Referred by" hint="Optional — the referrer partner credited with this loan.">
        <ReferrerPicker value={referrer} onChange={setReferrer} />
      </Step>

      <Step n={4} title="What to ask the client for" hint="Sent when you invite them. They fill these in first, then check the rest and sign.">
        <div className="grid gap-1 sm:grid-cols-2">
          {APPLICATION_SECTIONS.map((s) => (
            <label key={s.key} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-[14px] cursor-pointer hover:bg-secondary/50">
              <input type="checkbox" className="h-4 w-4 accent-primary" checked={sections.includes(s.key)}
                onChange={() => setSections((cur) => (cur.includes(s.key) ? cur.filter((k) => k !== s.key) : [...cur, s.key]))} />
              {s.label}
            </label>
          ))}
        </div>
      </Step>

      <div className="flex justify-end gap-3 pb-8">
        <Button variant="secondary" size="md" onClick={() => navigate('/admin/applications')} disabled={saving}>Cancel</Button>
        <Button size="md" loading={saving} onClick={create}>Create application</Button>
      </div>
    </div>
  );
}

function Picked({ label, sub, onClear }: { label: string; sub: string; onClear: () => void }) {
  return (
    <div className="flex items-center justify-between rounded-xl border border-border bg-secondary/40 px-4 py-3">
      <div>
        <div className="font-medium">{label}</div>
        <div className="text-[12px] text-muted-foreground">{sub}</div>
      </div>
      <Button variant="ghost" size="sm" onClick={onClear}>Change</Button>
    </div>
  );
}
