import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api/client';
import { useToast } from '../Toast';
import { formatDate, getErrorMessage } from '../../lib/utils';
import { saveBlob } from '../../lib/arrears';
import { Badge, Card } from '../ui';
import { applicantDisplayName, applicantKind } from '../../lib/applicantName';
import { ENTITY_TYPE_CONFIG } from '../../lib/constants';
import PersonProfileBoard, { type ProfilePerson } from '../profile/PersonProfileBoard';
import { AccountantPanel, AddressHistoryPanel } from '../EntityProfile';
import type { EntityType, LoanApplication, OrganizationDetail } from '../../types';

/* Staff application page: who is borrowing (an entity or a person), who
   else is on the file, and each one's profile — kept on the contact or the
   entity and shared by every loan, rather than retyped per application. */

interface Party {
  key: string;
  contactId: string | null;
  name: string;
  role: string;
  /** When they signed (a frozen copy of their profile was kept then). */
  signedAt: string | null;
}

const ROLE_LABELS: Record<string, string> = {
  director: 'Director', guarantor: 'Guarantor', co_applicant: 'Co-applicant', signatory: 'Signatory',
  partner: 'Partner', trustee: 'Trustee', applicant: 'Applicant',
};
const roleLabel = (r: string | null | undefined) => (r ? ROLE_LABELS[r] ?? r.replace(/_/g, ' ') : 'Party');

function partiesOf(app: LoanApplication): Party[] {
  const kind = applicantKind(app);
  const out: Party[] = [];
  const inlineName = [app.applicant_first_name, app.applicant_last_name].filter(Boolean).join(' ');
  if (app.contact_id || inlineName) {
    out.push({
      key: app.contact_id || 'primary',
      contactId: app.contact_id,
      name: inlineName || 'Primary contact',
      role: kind.kind === 'entity' ? 'Director' : 'Applicant',
      signedAt: app.client_signed_at ?? null,
    });
  }
  for (const p of app.additional_applicants || []) {
    const name = [p.applicant_first_name, p.applicant_last_name].filter(Boolean).join(' ') || p.applicant_email || p.invite_email || 'Invited party';
    if (p.contact_id && out.some((o) => o.contactId === p.contact_id)) continue;
    out.push({ key: p.id, contactId: p.contact_id, name, role: roleLabel(p.role), signedAt: p.signed_at ?? null });
  }
  return out;
}

export default function ApplicationParties({ application }: { application: LoanApplication }) {
  const kind = applicantKind(application);
  const parties = partiesOf(application);
  const entityId = application.business_organization_id;
  const entityType = application.business_entity?.entity_type as EntityType | undefined;
  const tabs = [
    ...(kind.kind === 'entity' && entityId ? [{ key: `org:${entityId}`, label: application.business_entity?.name || application.business_name || 'Entity' }] : []),
    ...parties.filter((p) => p.contactId).map((p) => ({ key: `contact:${p.contactId}`, label: p.name })),
  ];
  const [tab, setTab] = useState<string | null>(tabs[0]?.key ?? null);
  // Problems across people — e.g. a jointly owned home on both spouses' statements.
  const [checks, setChecks] = useState<{ message: string; resolved: boolean }[]>([]);
  const [checking, setChecking] = useState(0);
  useEffect(() => {
    let active = true;
    api.get<{ warnings: { message: string; resolved: boolean }[] }>(`/applications/${application.id}/profile-checks`)
      .then(({ data }) => { if (active) setChecks(data.warnings); })
      .catch(() => { /* advisory only */ });
    return () => { active = false; };
  }, [application.id, checking, tab]);
  useEffect(() => {
    if (!tabs.some((t) => t.key === tab)) setTab(tabs[0]?.key ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs.map((t) => t.key).join('|')]);

  return (
    <>
      <Card padding="none" className="overflow-hidden">
        <div className="px-5 pt-4 pb-3 border-b border-border">
          <p className={`text-[11px] font-semibold uppercase tracking-[0.14em] ${kind.kind === 'entity' ? 'text-[var(--led-violet)]' : 'text-[var(--led-info)]'}`}>
            Who&rsquo;s applying
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <span className="text-[18px] font-semibold tracking-[-0.01em]">{applicantDisplayName(application) || '—'}</span>
            <Badge
              type="custom"
              value={kind.kind === 'entity' ? `Entity · ${kind.detail}` : `Individual · ${kind.detail}`}
              className={kind.kind === 'entity'
                ? (entityType && ENTITY_TYPE_CONFIG[entityType]?.className) || 'bg-[var(--led-violet-tint)] text-[var(--led-violet)]'
                : 'bg-[var(--led-info-tint)] text-[var(--led-info)]'}
            />
            {kind.kind === 'entity' && application.business_entity?.abn && (
              <span className="text-[13px] text-muted-foreground tabular-nums">ABN {application.business_entity.abn}</span>
            )}
            {kind.kind === 'entity' && entityId && (
              <Link to={`/admin/companies/${entityId}`} className="text-[13px] font-medium text-primary hover:underline">Entity profile</Link>
            )}
            {kind.kind === 'individual' && application.contact_id && (
              <Link to={`/admin/contacts/${application.contact_id}`} className="text-[13px] font-medium text-primary hover:underline">Profile</Link>
            )}
          </div>
          {kind.kind === 'individual' && (application.business_name || application.business_entity) && (
            <p className="mt-1 text-[13px] text-muted-foreground">
              Borrowing in their own name for{' '}
              {entityId
                ? <Link to={`/admin/companies/${entityId}`} className="text-primary hover:underline">{application.business_entity?.name || application.business_name}</Link>
                : application.business_name}
            </p>
          )}
        </div>
        <div className="px-5 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--led-muted)] mb-2">
            {kind.kind === 'entity' ? 'People behind the entity' : 'People on this application'}
          </p>
          {parties.length === 0 && !(application.corporate_guarantors || []).length ? (
            <p className="text-sm text-muted-foreground">Nobody added yet.</p>
          ) : (
            <ul className="flex flex-wrap gap-2">
              {parties.map((p) => (
                <li key={p.key} className="flex items-center gap-2 rounded-xl border border-border px-3 py-1.5 text-sm">
                  <span className="font-medium">{p.name}</span>
                  <span className="text-[12px] text-muted-foreground">{p.role}</span>
                  {p.signedAt
                    ? <span className="rounded-full bg-[var(--led-success-tint)] px-2 py-0.5 text-[11px] font-medium text-[var(--led-success)]">Signed {formatDate(p.signedAt)}</span>
                    : <span className="rounded-full bg-[var(--led-neutral-tint)] px-2 py-0.5 text-[11px] font-medium text-[var(--led-muted)]">Not signed</span>}
                  {p.contactId
                    ? <button type="button" className="text-[12px] font-medium text-primary hover:underline" onClick={() => { setTab(`contact:${p.contactId}`); document.getElementById('application-profiles')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}>Profile</button>
                    : <span className="text-[12px] text-muted-foreground">no profile yet</span>}
                </li>
              ))}
              {(application.corporate_guarantors || []).map((g) => (
                <li key={g.id} className="flex items-center gap-2 rounded-xl border border-border px-3 py-1.5 text-sm">
                  <span className="font-medium">{g.organization_name}</span>
                  <span className="text-[12px] text-muted-foreground">Corporate guarantor</span>
                  <Link to={`/admin/companies/${g.organization_id}`} className="text-[12px] font-medium text-primary hover:underline">Entity</Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      {checks.length > 0 && (
        <div className="space-y-2">
          {checks.map((c, i) => (
            <div key={i} className={`flex items-start justify-between gap-3 rounded-xl px-4 py-2.5 text-[13px] ${c.resolved ? 'bg-secondary/50 text-muted-foreground' : 'bg-[var(--led-warning-tint)] text-[var(--led-warning)]'}`}>
              <span><strong className="font-semibold">{c.resolved ? 'Shared property' : 'Counted twice?'}</strong> {c.message}</span>
              <button type="button" className="shrink-0 text-[12px] font-medium underline" onClick={() => setChecking((n) => n + 1)}>Re-check</button>
            </div>
          ))}
        </div>
      )}

      {tabs.length > 0 && (
        <section id="application-profiles" className="scroll-mt-24 space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-[15px] font-semibold">Profiles</h2>
              <p className="text-[13px] text-muted-foreground">Kept on each person and entity, and shared by all their loans — edit here or on their profile.</p>
            </div>
            {tabs.length > 1 && (
              <div className="inline-flex flex-wrap rounded-xl bg-secondary/60 p-1" role="tablist">
                {tabs.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={tab === t.key}
                    onClick={() => setTab(t.key)}
                    className={`rounded-lg px-3 py-1.5 text-[13px] font-medium ${tab === t.key ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          {/* Keyed by tab, so switching person remounts and loads afresh. */}
          {tab?.startsWith('contact:') && (
            <ContactProfileTab
              key={tab}
              contactId={tab.slice(8)}
              applicationId={application.id}
              signedAt={parties.find((p) => p.contactId === tab.slice(8))?.signedAt ?? null}
            />
          )}
          {tab?.startsWith('org:') && <EntityProfileTab key={tab} organizationId={tab.slice(4)} />}
        </section>
      )}
    </>
  );
}

function ContactProfileTab({ contactId, applicationId, signedAt }: { contactId: string; applicationId: string; signedAt: string | null }) {
  const { toast } = useToast();
  const [downloading, setDownloading] = useState(false);
  const downloadSigned = async () => {
    setDownloading(true);
    try {
      const { data } = await api.get<Blob>(`/applications/${applicationId}/people/${contactId}/signed/financial-position/xlsx`, { responseType: 'blob' });
      saveBlob(data, 'Signed-Financial-Position.xlsx');
    } catch (err) {
      toast(getErrorMessage(err, 'No signed copy for this person yet'), 'error');
    } finally {
      setDownloading(false);
    }
  };
  const [person, setPerson] = useState<ProfilePerson | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    api.get<ProfilePerson>(`/contacts/${contactId}`)
      .then(({ data }) => { if (active) setPerson(data); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [contactId]);
  if (failed) return <Card><p className="text-sm text-muted-foreground">Couldn&rsquo;t load this person.</p></Card>;
  if (!person) return <Card><p className="text-sm text-muted-foreground">Loading…</p></Card>;
  return (
    <PersonProfileBoard
      key={person.id}
      person={person}
      applicationId={applicationId}
      header={(
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <Link to={`/admin/contacts/${person.id}`} className="font-medium text-primary hover:underline">Open {person.first_name}&rsquo;s full profile</Link>
          {signedAt && (
            <span className="text-muted-foreground">
              Signed {formatDate(signedAt)} — the lender copy is frozen then.{' '}
              <button type="button" disabled={downloading} onClick={downloadSigned} className="font-medium text-primary hover:underline disabled:opacity-50">
                {downloading ? 'Downloading…' : 'Signed statement (Excel)'}
              </button>
            </span>
          )}
        </div>
      )}
      onAddressChanged={(a) => setPerson((p) => (p ? { ...p, ...a } : p))}
    />
  );
}

function EntityProfileTab({ organizationId }: { organizationId: string }) {
  const [org, setOrg] = useState<OrganizationDetail | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    api.get<OrganizationDetail>(`/organizations/${organizationId}`)
      .then(({ data }) => { if (active) setOrg(data); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [organizationId]);
  if (failed) return <Card><p className="text-sm text-muted-foreground">Couldn&rsquo;t load this entity.</p></Card>;
  if (!org) return <Card><p className="text-sm text-muted-foreground">Loading…</p></Card>;
  const patch = (p: Partial<OrganizationDetail>) => setOrg((o) => (o ? { ...o, ...p } : o));
  const type = org.entity_type ? ENTITY_TYPE_CONFIG[org.entity_type]?.label : org.abr_entity_type_name;
  return (
    <Card padding="none" className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
        <div className="text-sm">
          <span className="font-medium">{org.name}</span>
          <span className="text-muted-foreground">{[type, org.abn && `ABN ${org.abn}`, org.abn_status].filter(Boolean).map((x) => ` · ${x}`).join('')}</span>
        </div>
        <Link to={`/admin/companies/${org.id}`} className="text-sm font-medium text-primary hover:underline">Open entity profile</Link>
      </div>
      <div className="grid md:grid-cols-2 divide-y md:divide-y-0 divide-border">
        <div className="md:border-r md:border-border"><AddressHistoryPanel company={org} onSaved={patch} /></div>
        <div><AccountantPanel company={org} onSaved={patch} /></div>
      </div>
    </Card>
  );
}
