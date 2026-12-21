import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDownTrayIcon, UserIcon } from '@heroicons/react/24/outline';
import api from '../../api/client';
import { useToast } from '../Toast';
import { Button, Card } from '../ui';
import { getErrorMessage } from '../../lib/utils';
import { downloadElementPdf } from '../../lib/pdfExport';
import type { EntityGuarantors } from '../../types';
import OrgChart, { NodeIcon, type TreeItem } from './OrgChart';
import ExposureFilters from './ExposureFilters';
import { DEFAULT_FILTER, activeGuaranteed, loanShown, money, type ExposureFilter } from './format';
import { LoanLine } from './LoanLines';
import { EntityGuarantorsPrint } from './OrgChartPrint';
import PersonGuaranteesDrawer from './PersonGuaranteesDrawer';

/**
 * An entity's guarantors: the people guaranteeing its loans (or signing for it
 * when it guarantees someone else's), each with the loans concerned. Staff only.
 */
export default function EntityGuarantorsChart({ organizationId }: { organizationId: string }) {
  const { toast } = useToast();
  const [data, setData] = useState<EntityGuarantors | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ExposureFilter>(DEFAULT_FILTER);
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const [downloading, setDownloading] = useState(false);
  const printId = `entity-guarantors-${organizationId}`;

  useEffect(() => {
    let live = true;
    api.get<EntityGuarantors>(`/organizations/${organizationId}/guarantors`)
      .then(({ data }) => { if (live) setData(data); })
      .catch((err) => { if (live) setError(getErrorMessage(err, 'Could not load the guarantors')); });
    return () => { live = false; };
  }, [organizationId]);

  const closePerson = useCallback(() => setPerson(null), []);
  const people = useMemo(
    () => (data?.people ?? [])
      .map((p) => ({ ...p, loans: p.loans.filter((l) => loanShown(l, filter)) }))
      .filter((p) => p.loans.length),
    [data, filter],
  );

  if (error) return <Card><p className="text-sm text-[var(--led-danger)]">{error}</p></Card>;
  if (!data) return null;

  const root: TreeItem = {
    key: 'entity',
    content: (
      <div className="w-[240px] rounded-xl bg-[var(--led-ink)] px-3.5 py-2.5 text-left text-[var(--led-surface)] shadow-[var(--led-shadow-md)]">
        <div className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wide opacity-70">
          <NodeIcon kind="entity" entityType={data.entity.entity_type} />{data.entity.detail}
        </div>
        <div className="text-[15px] font-semibold">{data.entity.name}</div>
      </div>
    ),
    children: people.map((p) => ({
      key: p.person.id,
      content: (
        <div className="w-[260px] rounded-xl border border-[var(--led-line-strong)] bg-[var(--led-surface)] px-3 pb-2.5 pt-2 text-left shadow-[var(--led-shadow-sm)]">
          <div className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--led-violet)]">
            <UserIcon className="h-3.5 w-3.5" strokeWidth={2} />Guarantor
          </div>
          <button
            type="button"
            onClick={() => setPerson({ id: p.person.id, name: p.person.name })}
            className="mt-0.5 text-left text-[13.5px] font-semibold hover:text-[var(--led-info)] hover:underline"
            title="See everything they guarantee"
          >
            {p.person.name}
          </button>
          <div className="mt-1.5 space-y-1.5">
            {p.loans.map((l) => <LoanLine key={l.key} loan={l} showBorrower={l.borrower_name !== data.entity.name} />)}
          </div>
          {activeGuaranteed(p.loans) > 0 && (
            <div className="mt-1.5 flex justify-between border-t border-[var(--led-line)] pt-1.5 text-[12px] font-semibold">
              <span>Active guaranteed</span><span className="tabular-nums">{money(activeGuaranteed(p.loans))}</span>
            </div>
          )}
        </div>
      ),
      children: [],
    })),
  };

  const download = async () => {
    setDownloading(true);
    try {
      const safe = data.entity.name.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') || 'entity';
      await downloadElementPdf(printId, `Guarantors-${safe}.pdf`, 'landscape');
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to download the chart'), 'error');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Card padding="none">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-6 py-4">
        <div>
          <h3 className="text-lg font-semibold">Guarantors</h3>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Who guarantees this entity's loans, or signs for it when it guarantees someone else's. Click a person for everything they guarantee.
          </p>
        </div>
        {people.length > 0 && (
          <Button variant="secondary" size="sm" onClick={() => void download()} loading={downloading}>
            <ArrowDownTrayIcon className="mr-1.5 h-4 w-4" />PDF
          </Button>
        )}
      </div>
      {data.people.length > 0 && (
        <div className="border-b border-border px-6 py-3">
          <ExposureFilters value={filter} onChange={setFilter} partyToggle={false} />
        </div>
      )}
      <div className="px-4 py-5">
        {people.length === 0
          ? <p className="px-2 text-sm text-muted-foreground">No guarantors recorded on this entity's loans{data.people.length ? ' for the stages chosen' : ''}.</p>
          : <OrgChart roots={[root]} label={`Guarantors of ${data.entity.name}`} />}
      </div>
      {people.length > 0 && (
        <EntityGuarantorsPrint id={printId} entityName={data.entity.name} detail={data.entity.detail} people={people} />
      )}
      {person && <PersonGuaranteesDrawer contactId={person.id} name={person.name} onClose={closePerson} />}
    </Card>
  );
}
