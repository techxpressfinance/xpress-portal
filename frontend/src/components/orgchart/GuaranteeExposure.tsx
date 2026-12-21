import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownTrayIcon, UserIcon } from '@heroicons/react/24/outline';
import api from '../../api/client';
import { useToast } from '../Toast';
import { Button, Card } from '../ui';
import { getErrorMessage } from '../../lib/utils';
import { saveBlob } from '../../lib/arrears';
import { downloadElementPdf } from '../../lib/pdfExport';
import type { ExposureGroup, GuaranteeExposure as Exposure } from '../../types';
import OrgChart, { NodeIcon, type TreeItem } from './OrgChart';
import ExposureFilters from './ExposureFilters';
import { BUCKET_LABEL, DEFAULT_FILTER, activeGuaranteed, filterGroups, money, recordHref, type ExposureFilter } from './format';
import { LoanLine } from './LoanLines';
import { ExposurePrint } from './OrgChartPrint';

/** One borrower under the person: how they're linked, the loans, the subtotal. */
function GroupCard({ group, wide = false }: { group: ExposureGroup; wide?: boolean }) {
  const href = recordHref(group.record_type, group.record_id);
  const subtotal = activeGuaranteed(group.loans);
  return (
    <div className={`${wide ? 'w-full' : 'w-[260px]'} rounded-xl border border-[var(--led-line-strong)] bg-[var(--led-surface)] px-3 pb-2.5 pt-2 text-left shadow-[var(--led-shadow-sm)]`}>
      <div className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--led-muted)]">
        <NodeIcon kind={group.record_type === 'organization' ? 'entity' : 'person'} entityType={group.entity_type} className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{group.detail ?? 'Borrower'}</span>
      </div>
      <div className="mt-0.5 text-[13.5px] font-semibold leading-snug">
        {href ? <Link to={href} className="hover:text-[var(--led-info)] hover:underline">{group.name}</Link> : group.name}
      </div>
      {group.links.length > 0 && (
        <div className="mt-0.5 text-[11.5px] text-[var(--led-muted)]">{group.links.join(' · ')}</div>
      )}
      <div className="mt-1.5 space-y-1.5">
        {group.loans.length === 0
          ? <p className="border-t border-[var(--led-line)] pt-1.5 text-[11.5px] italic text-[var(--led-muted)]">No guarantees shown</p>
          : group.loans.map((l) => <LoanLine key={l.key} loan={l} />)}
      </div>
      {subtotal > 0 && (
        <div className="mt-1.5 flex justify-between border-t border-[var(--led-line)] pt-1.5 text-[12px] font-semibold">
          <span>Active guaranteed</span><span className="tabular-nums">{money(subtotal)}</span>
        </div>
      )}
    </div>
  );
}

/**
 * A person's guarantee chart: every entity they're linked to and how, and under
 * each borrower the loans they guarantee — ours and held elsewhere — with
 * lender, amount, start and expiry. Staff only.
 */
export default function GuaranteeExposure({ contactId }: { contactId: string }) {
  const { toast } = useToast();
  const [data, setData] = useState<Exposure | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ExposureFilter>(DEFAULT_FILTER);
  const [view, setView] = useState<'chart' | 'list'>('chart');
  const [busy, setBusy] = useState<'pdf' | 'xlsx' | null>(null);
  const printId = `guarantees-${contactId}`;

  useEffect(() => {
    let live = true;
    api.get<Exposure>(`/contacts/${contactId}/guarantee-exposure`)
      .then(({ data }) => { if (live) setData(data); })
      .catch((err) => { if (live) setError(getErrorMessage(err, 'Could not load their guarantees')); });
    return () => { live = false; };
  }, [contactId]);

  const groups = useMemo(
    () => (data ? filterGroups(data.groups, filter).filter((g) => g.loans.length || g.links.length) : []),
    [data, filter],
  );
  const shownLoans = groups.flatMap((g) => g.loans);
  const total = activeGuaranteed(shownLoans);
  const noExpiry = shownLoans.filter((l) => l.no_end_date && l.guaranteed).length;
  const scope = filter.buckets.map((b) => BUCKET_LABEL[b]).join(', ') + (filter.includeParty ? ' · incl. director / co-applicant loans' : '');

  const download = async (format: 'pdf' | 'xlsx') => {
    if (!data) return;
    setBusy(format);
    const safe = data.person.name.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') || 'person';
    try {
      if (format === 'xlsx') {
        const { data: blob } = await api.get<Blob>(`/contacts/${contactId}/guarantee-exposure/xlsx`, {
          params: { stages: filter.buckets.join(','), include_party: filter.includeParty || undefined },
          responseType: 'blob',
        });
        saveBlob(blob, `Guarantees-${safe}.xlsx`);
      } else {
        await downloadElementPdf(printId, `Guarantees-${safe}.pdf`, 'landscape');
      }
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to download'), 'error');
    } finally {
      setBusy(null);
    }
  };

  if (error) return <Card><p className="text-sm text-[var(--led-danger)]">{error}</p></Card>;
  if (!data) return <Card><div className="h-32 rounded-xl shimmer" /></Card>;

  const root: TreeItem = {
    key: 'person',
    content: (
      <div className="w-[240px] rounded-xl bg-[var(--led-ink)] px-3.5 py-2.5 text-left text-[var(--led-surface)] shadow-[var(--led-shadow-md)]">
        <div className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wide opacity-70">
          <UserIcon className="h-3.5 w-3.5" strokeWidth={2} />Guarantor
        </div>
        <div className="text-[15px] font-semibold">{data.person.name}</div>
        <div className="text-[11.5px] opacity-80">{money(total)} active guaranteed</div>
      </div>
    ),
    children: groups.map((g) => ({ key: g.key, content: <GroupCard group={g} />, children: [] })),
  };

  return (
    <Card padding="none">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-6 py-4">
        <div>
          <h3 className="text-lg font-semibold">Guarantees</h3>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            The entities {data.person.name} is linked to, and the loans they guarantee — ours and held elsewhere.
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5 text-[12px]">
            <span className="rounded-full bg-secondary px-2 py-0.5 font-semibold tabular-nums">{money(total)} active guaranteed</span>
            <span className="rounded-full bg-secondary px-2 py-0.5 font-medium">
              {shownLoans.filter((l) => l.guaranteed).length} guarantee{shownLoans.filter((l) => l.guaranteed).length === 1 ? '' : 's'} shown
            </span>
            {noExpiry > 0 && (
              <span className="rounded-full bg-[var(--led-warning-tint)] px-2 py-0.5 font-semibold text-[var(--led-warning)]">
                {noExpiry} with no expiry date
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <div className="inline-flex rounded-lg border border-border p-0.5" role="group" aria-label="View">
            {(['chart', 'list'] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => setView(v)}
                className={`rounded-md px-2.5 py-1 text-[12px] font-medium ${view === v ? 'bg-[var(--led-ink)] text-[var(--led-surface)]' : 'text-muted-foreground hover:text-foreground'}`}
              >
                {v === 'chart' ? 'Chart' : 'List'}
              </button>
            ))}
          </div>
          <Button variant="secondary" size="sm" onClick={() => void download('pdf')} loading={busy === 'pdf'} disabled={!!busy}>
            <ArrowDownTrayIcon className="mr-1.5 h-4 w-4" />PDF
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void download('xlsx')} loading={busy === 'xlsx'} disabled={!!busy}>
            <ArrowDownTrayIcon className="mr-1.5 h-4 w-4" />Excel
          </Button>
        </div>
      </div>
      <div className="border-b border-border px-6 py-3">
        <ExposureFilters value={filter} onChange={setFilter} />
      </div>
      <div className="px-4 py-5">
        {groups.length === 0 ? (
          <p className="px-2 text-sm text-muted-foreground">No entities or guarantees on file for the stages chosen.</p>
        ) : view === 'chart' ? (
          <OrgChart roots={[root]} label={`${data.person.name}'s guarantees`} />
        ) : (
          <div className="grid gap-3 px-2 sm:grid-cols-2 xl:grid-cols-3">
            {groups.map((g) => <GroupCard key={g.key} group={g} wide />)}
          </div>
        )}
      </div>
      <ExposurePrint id={printId} name={data.person.name} groups={groups} scope={scope} />
    </Card>
  );
}
