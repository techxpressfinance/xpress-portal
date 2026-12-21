import { useCallback, useEffect, useState } from 'react';
import { ArrowDownTrayIcon, ShieldCheckIcon } from '@heroicons/react/24/outline';
import api from '../../api/client';
import { useToast } from '../Toast';
import { Button, Card } from '../ui';
import { getErrorMessage } from '../../lib/utils';
import { LOAN_TYPE_LABELS } from '../../lib/constants';
import { downloadElementPdf } from '../../lib/pdfExport';
import type { ApplicationStructure as Structure } from '../../types';
import OrgChart, { type TreeItem } from './OrgChart';
import { nodeTree } from './tree';
import { money } from './format';
import { StructurePrint } from './OrgChartPrint';
import PersonGuaranteesDrawer from './PersonGuaranteesDrawer';

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-muted-foreground">
      <span className="inline-flex items-center gap-1.5"><span className="h-3 w-4 rounded-sm border border-[var(--led-line-strong)] bg-[var(--led-surface)]" />Party to this loan</span>
      <span className="inline-flex items-center gap-1.5"><span className="h-3 w-4 rounded-sm border border-dashed border-[var(--led-line-strong)]" />On the entity's record only</span>
      <span className="inline-flex items-center gap-1.5"><span className="h-1 w-4 rounded-full bg-[var(--led-accent)]" />Borrower</span>
      <span className="inline-flex items-center gap-1.5"><span className="h-1 w-4 rounded-full bg-[var(--led-violet)]" />Guarantor</span>
    </div>
  );
}

/**
 * The loan's org chart: the borrower (with an entity's people and a trust's
 * structure) and its guarantors (individuals, and guaranteeing companies or
 * trusts with their signatories). Staff only.
 */
export default function ApplicationStructure({ applicationId }: { applicationId: string }) {
  const { toast } = useToast();
  const [data, setData] = useState<Structure | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const [downloading, setDownloading] = useState(false);
  const printId = `loan-structure-${applicationId}`;

  useEffect(() => {
    let live = true;
    api.get<Structure>(`/applications/${applicationId}/structure`)
      .then(({ data }) => { if (live) setData(data); })
      .catch((err) => { if (live) setError(getErrorMessage(err, 'Could not load the loan structure')); });
    return () => { live = false; };
  }, [applicationId]);

  const openPerson = useCallback((id: string, name: string) => setPerson({ id, name }), []);
  const closePerson = useCallback(() => setPerson(null), []);

  if (error) return <Card><p className="text-sm text-[var(--led-danger)]">{error}</p></Card>;
  if (!data) return <Card><div className="h-48 rounded-xl shimmer" /></Card>;

  const { loan } = data;
  const guarantorsItem: TreeItem = {
    key: 'guarantors',
    content: (
      <div className={`w-[210px] rounded-xl border px-3 py-2 text-left ${data.guarantors.length ? 'border-[var(--led-violet)] bg-[var(--led-violet-tint)]' : 'border-dashed border-[var(--led-line-strong)]'}`}>
        <div className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--led-violet)]">
          <ShieldCheckIcon className="h-3.5 w-3.5" strokeWidth={2} />Guarantors
        </div>
        <div className="mt-0.5 text-[13px] font-semibold">
          {data.guarantors.length ? `${data.guarantors.length} guarantor${data.guarantors.length === 1 ? '' : 's'}` : 'No guarantors on this loan'}
        </div>
      </div>
    ),
    children: data.guarantors.map((g) => nodeTree(g, 'guarantor', openPerson)),
  };
  const root: TreeItem = {
    key: 'loan',
    content: (
      <div className="w-[240px] rounded-xl bg-[var(--led-ink)] px-3.5 py-2.5 text-left text-[var(--led-surface)] shadow-[var(--led-shadow-md)]">
        <div className="text-[10.5px] font-semibold uppercase tracking-wide opacity-70">{LOAN_TYPE_LABELS[loan.loan_type] ?? 'Loan'}</div>
        <div className="text-[17px] font-semibold tabular-nums">{money(loan.amount)}</div>
        <div className="text-[11.5px] opacity-80">{[loan.lender_name, loan.status_label].filter(Boolean).join(' · ')}</div>
      </div>
    ),
    children: [nodeTree(data.borrower, 'borrower', openPerson), guarantorsItem],
  };

  const download = async () => {
    setDownloading(true);
    try {
      const safe = data.borrower.name.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') || 'loan';
      await downloadElementPdf(printId, `Loan-Structure-${safe}.pdf`, 'portrait');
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
          <h2 className="text-[15px] font-semibold text-foreground">Loan structure</h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Who borrows and who guarantees. Click a person to see what else they guarantee.
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5 text-[12px]">
            <span className="rounded-full bg-secondary px-2 py-0.5 font-medium">
              {data.counts.guarantors} guarantor{data.counts.guarantors === 1 ? '' : 's'}
            </span>
            {data.counts.unsigned > 0 && (
              <span className="rounded-full bg-[var(--led-warning-tint)] px-2 py-0.5 font-semibold text-[var(--led-warning)]">
                {data.counts.unsigned} part{data.counts.unsigned === 1 ? 'y' : 'ies'} not signed
              </span>
            )}
          </div>
        </div>
        <Button variant="secondary" size="sm" onClick={() => void download()} loading={downloading}>
          <ArrowDownTrayIcon className="mr-1.5 h-4 w-4" />PDF
        </Button>
      </div>
      <div className="px-4 py-5">
        <OrgChart roots={[root]} label="Loan structure" />
      </div>
      <div className="border-t border-border px-6 py-3"><Legend /></div>
      <StructurePrint id={printId} data={data} borrowerName={data.borrower.name} />
      {person && <PersonGuaranteesDrawer contactId={person.id} name={person.name} onClose={closePerson} />}
    </Card>
  );
}
