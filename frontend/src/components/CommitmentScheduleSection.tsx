import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import api from '../api/client';
import { useToast } from './Toast';
import { useConfirm } from '../hooks/useConfirm';
import { Button, Card, DatePicker, Input, Select } from './ui';
import { formatDate, getErrorMessage, toLocalDateInput, todayIso } from '../lib/utils';
import { bucketClass, bucketLabel, saveBlob } from '../lib/arrears';
import { SHARE_STATUS_LABEL } from '../lib/ledger';
import { ASSET_NOTES_PLACEHOLDER, ASSET_NOTES_REQUIRED, vinLinesError } from '../lib/vin';
import { downloadElementPdf } from '../lib/pdfExport';
import { A4_PRINT_WIDTH_PX, PRINT_INSET } from '../lib/printPage';
import XpressPrintHeader from './print/XpressPrintHeader';
import VinMatchWarning from './VinMatchWarning';
import GuarantorsField from './clients/GuarantorsField';
import LoanSheetImportModal from './LoanSheetImportModal';
import PpsrImportModal from './PpsrImportModal';
import IdentifierFields from './IdentifierFields';
import AssetReleaseDialog, { assetsOf } from './AssetReleaseDialog';
import ArrearsDetailPanel from './arrears/ArrearsDetailPanel';
import ArrearsRecordModal, { type ArrearsPrefill } from './arrears/ArrearsRecordModal';
import { sameGuarantors } from '../lib/guarantors';
import { BROKERAGE_NAME } from '../lib/constants';
import type {
  ArrearsRecord,
  AssetRelease,
  CommitmentColumn,
  CommitmentContractRef,
  CommitmentHolderType,
  CommitmentRow,
  CommitmentSchedule,
  CommitmentTotals,
  CommitmentView,
  ContractClosureStatus,
  GuarantorRef,
  RepaymentFrequency,
  ScheduleArrears,
  ScheduleCommissions,
} from '../types';

type Format = 'xlsx' | 'pdf';
type SectionKey = 'ours' | 'other';
// Ours in navy, elsewhere in amber — the two must never read as one list.
const SECTION_TONE: Record<SectionKey, { band: string; tint: string; screen: string }> = {
  ours: { band: '#1f2a44', tint: '#e3e8f2', screen: 'border-l-[#1f2a44] bg-[#1f2a44]/[0.04]' },
  other: { band: '#7a5a12', tint: '#f6eedc', screen: 'border-l-[#b8860b] bg-[#b8860b]/[0.06]' },
};
const TOTALLED = new Set(['amount', 'monthly_repayment', 'balloon', 'arrears_amount']);
// Offered only to someone the private ledger lets see referrer commission; the
// figures come from the ledger's own endpoint, never with the schedule.
const COMMISSION_COLUMN: CommitmentColumn = {
  key: 'referrer_commission', label: 'Referrer commission', kind: 'text', group: 'referrer', default: true, download: 'never',
};
const COLUMN_GROUPS = [
  ['Loan details', 'loan'],
  ['PPSR & tax', 'ppsr'],
  ['Arrears — downloaded only if ticked', 'arrears'],
  ['Referrer — on screen only', 'referrer'],
] as const;
// One view, column choice (per view) and format for the desk, remembered across holders.
const COLUMNS_KEY: Record<CommitmentView, string> = {
  schedule: 'commitment-schedule-columns',
  ppsr: 'commitment-schedule-columns-ppsr',
};
const VIEW_KEY = 'commitment-schedule-view';
const FORMAT_KEY = 'commitment-schedule-format';
const CLOSED_KEY = 'commitment-schedule-include-closed';
const VIEW_COPY: Record<CommitmentView, { heading: string; blurb: string; file: string }> = {
  schedule: {
    heading: 'Business commitment schedule',
    blurb: 'Loans we arranged, then commitments held elsewhere. Who arranged an outside loan never prints.',
    file: 'Commitment-Schedule',
  },
  ppsr: {
    heading: 'PPSR schedule',
    blurb: 'The same lines as PPSR registrations — charge and change numbers, assets, tax invoice and GST claimed.',
    file: 'PPSR-Schedule',
  },
};
const closureText = (row: CommitmentRow) =>
  `${row.closure?.label ?? 'Closed'} ${row.closure?.closed_at ? formatDate(row.closure.closed_at) : '— date not set'}`;
const SANS = "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

const money = (n: number | null | undefined) =>
  n == null ? '' : `$${n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function cellText(col: CommitmentColumn, row: CommitmentRow): string {
  const v = row[col.key as keyof CommitmentRow] as string | number | null;
  if (v == null || v === '') return '';
  switch (col.kind) {
    case 'money': return money(v as number);
    case 'percent': return `${(v as number).toFixed(2)}%`;
    case 'term': return `${v} months`;
    case 'date': return formatDate(v as string);
    default: return String(v);
  }
}

function readStored<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function writeStored(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private window — not remembered */ }
}

/** The business commitment schedule for one person or entity: loans we
 *  arranged under our own name, then commitments held elsewhere — same columns,
 *  and who arranged an outside loan is never shown. The desk picks the columns
 *  and downloads it as Excel or PDF. Mounted on the contact and entity pages. */
export default function CommitmentScheduleSection({ holderType, holderId, refreshKey = 0, onChanged, onArrearsChanged }: {
  holderType: CommitmentHolderType;
  holderId: string;
  /** Bump to reload — the page changed these same loans elsewhere (lending history). */
  refreshKey?: number;
  /** A line was added, edited, removed, closed or reopened here. */
  onChanged?: () => void;
  /** An arrears record was added, changed or tied to a loan here. */
  onArrearsChanged?: () => void;
}) {
  const { toast } = useToast();
  const confirm = useConfirm();
  const [data, setData] = useState<CommitmentSchedule | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<CommitmentView>(() => readStored<CommitmentView>(VIEW_KEY) === 'ppsr' ? 'ppsr' : 'schedule');
  const [chosenByView, setChosenByView] = useState<Record<CommitmentView, string[] | null>>(() => ({
    schedule: readStored<string[]>(COLUMNS_KEY.schedule),
    ppsr: readStored<string[]>(COLUMNS_KEY.ppsr),
  }));
  const chosen = chosenByView[view];
  const [format, setFormat] = useState<Format>(() => readStored<Format>(FORMAT_KEY) === 'pdf' ? 'pdf' : 'xlsx');
  // Paid-off loans in the download (both views), in their own sections after the totals.
  const [includeClosed, setIncludeClosed] = useState(() => readStored<boolean>(CLOSED_KEY) === true);
  // Arrears in the download. Deliberately not remembered: a schedule goes to
  // lenders, so it is a choice each time, never left on from the last client.
  const [includeArrears, setIncludeArrears] = useState(false);
  const [commissions, setCommissions] = useState<ScheduleCommissions | null>(null);
  const [openArrears, setOpenArrears] = useState<string | null>(null);
  const [arrearsForm, setArrearsForm] = useState<{ record: ArrearsRecord | null; prefill?: ArrearsPrefill } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [editing, setEditing] = useState<{ row: CommitmentRow | null; section: SectionKey } | null>(null);
  // Closing contracts outside the edit form: resolving a flagged duplicate, or by hand.
  const [closing, setClosing] = useState<{ mode: 'resolve' | 'close'; contracts: CommitmentContractRef[]; status?: ContractClosureStatus } | null>(null);
  const [closingBusy, setClosingBusy] = useState(false);
  const [striking, setStriking] = useState<CommitmentRow | null>(null);
  const [importing, setImporting] = useState(false);
  const [importingPpsr, setImportingPpsr] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const pickerMenuRef = useRef<HTMLDivElement>(null);
  // The card clips overflow, so the column list floats in a portal pinned to
  // the button, opening up or down to whichever side has room, and scrolls
  // within the window height rather than running off the page.
  const [pickerPos, setPickerPos] = useState<{ top?: number; bottom?: number; right: number; maxHeight: number } | null>(null);
  const base = `/commitment-schedules/${holderType}/${holderId}`;
  const printId = `commitment-schedule-${holderId}`;

  const load = useCallback(async () => {
    try {
      const { data } = await api.get<CommitmentSchedule>(base);
      setData(data);
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to load the commitment schedule'), 'error');
    } finally {
      setLoading(false);
    }
  }, [base, toast]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  // After the schedule, which is what creates the lines for newly settled deals.
  useEffect(() => {
    if (!data) return;
    let stale = false;
    api.get<ScheduleCommissions>(`/ledger/commitment-schedule/${holderType}/${holderId}`)
      .then(({ data: next }) => { if (!stale) setCommissions(next); })
      .catch(() => { if (!stale) setCommissions(null); });
    return () => { stale = true; };
  }, [data, holderType, holderId]);

  const arrearsChanged = () => { void load(); onArrearsChanged?.(); };

  const tieArrears = async (recordId: string, lineId: string) => {
    try {
      await api.patch(`/arrears/${recordId}`, { schedule_line_id: lineId });
      toast('Arrears tied to the loan', 'success');
      arrearsChanged();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to tie the arrears to that loan'), 'error');
    }
  };

  useEffect(() => {
    if (!pickerOpen) return;
    const place = () => {
      const rect = pickerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const gap = 4, margin = 12;
      const below = window.innerHeight - rect.bottom - gap - margin;
      const above = rect.top - gap - margin;
      const right = Math.max(margin, window.innerWidth - rect.right);
      setPickerPos(below >= 320 || below >= above
        ? { top: rect.bottom + gap, right, maxHeight: below }
        : { bottom: window.innerHeight - rect.top + gap, right, maxHeight: above });
    };
    place();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (pickerRef.current?.contains(t) || pickerMenuRef.current?.contains(t)) return;
      setPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPickerOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', place);
    // Capture: the page scrolls inside <main>, not the window.
    window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [pickerOpen]);

  const allColumns = useMemo(
    () => (data ? [...data.columns, ...(commissions?.access ? [COMMISSION_COLUMN] : [])] : []),
    [data, commissions],
  );
  const viewSpec = data?.views?.find((v) => v.key === view);
  const viewDefaults = useMemo(
    () => viewSpec
      ? [...viewSpec.columns, ...(commissions?.access && viewSpec.columns.includes('referrer_name') ? [COMMISSION_COLUMN.key] : [])]
      : allColumns.filter((c) => c.default).map((c) => c.key),
    [viewSpec, allColumns, commissions],
  );
  // Display order: the view's own columns in its order, then any extras the
  // desk ticks, in the schedule's natural order.
  const ordered = useMemo(() => {
    const byKey = new Map(allColumns.map((c) => [c.key, c]));
    const lead = viewDefaults.map((k) => byKey.get(k)).filter((c): c is CommitmentColumn => !!c);
    return [...lead, ...allColumns.filter((c) => !viewDefaults.includes(c.key))];
  }, [allColumns, viewDefaults]);
  const visibleKeys = useMemo(() => {
    const known = new Set(allColumns.map((c) => c.key));
    const picked = chosen?.filter((k) => known.has(k));
    return picked?.length ? picked : viewDefaults;
  }, [allColumns, chosen, viewDefaults]);
  const visible = ordered.filter((c) => visibleKeys.includes(c.key));
  // What a download prints. The server holds Excel to the same rule.
  const printable = visible.filter((c) => !c.download || (c.download === 'arrears' && includeArrears));
  const showsArrears = visible.some((c) => c.group === 'arrears');

  const toggleColumn = (key: string) => {
    const next = visibleKeys.includes(key) ? visibleKeys.filter((k) => k !== key) : [...visibleKeys, key];
    if (!next.length) return;
    setChosenByView((prev) => ({ ...prev, [view]: next }));
    writeStored(COLUMNS_KEY[view], next);
  };
  const resetColumns = () => {
    setChosenByView((prev) => ({ ...prev, [view]: null }));
    try { localStorage.removeItem(COLUMNS_KEY[view]); } catch { /* ignore */ }
  };
  const pickView = (v: CommitmentView) => { setView(v); writeStored(VIEW_KEY, v); };
  const copy = VIEW_COPY[view];
  const pickFormat = (f: Format) => { setFormat(f); writeStored(FORMAT_KEY, f); };
  const pickIncludeClosed = (on: boolean) => { setIncludeClosed(on); writeStored(CLOSED_KEY, on); };

  const download = async () => {
    if (!data) return;
    if (!printable.length) {
      toast('None of the columns showing can be downloaded — add one under Columns', 'error');
      return;
    }
    setDownloading(true);
    const safeName = data.holder.name.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') || 'schedule';
    try {
      if (format === 'xlsx') {
        const { data: blob } = await api.get<Blob>(`${base}/xlsx`, {
          params: {
            view,
            columns: printable.map((c) => c.key).join(','),
            include_closed: includeClosed || undefined,
            include_arrears: includeArrears || undefined,
          },
          responseType: 'blob',
        });
        saveBlob(blob, `${copy.file}-${safeName}.xlsx`);
      } else {
        await downloadElementPdf(printId, `${copy.file}-${safeName}.pdf`, 'landscape');
      }
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to download the schedule'), 'error');
    } finally {
      setDownloading(false);
    }
  };

  const removeLine = async (row: CommitmentRow) => {
    if (!(await confirm({
      title: 'Remove this commitment?',
      message: `${row.lender_name} — ${money(row.amount)} comes off the schedule.`,
      confirmText: 'Remove',
      variant: 'danger',
    }))) return;
    try {
      const { data } = await api.delete<CommitmentSchedule>(`${base}/lines/${row.id}`);
      setData(data);
      onChanged?.();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to remove the commitment'), 'error');
    }
  };

  const lineCount = data?.sections.reduce((n, s) => n + s.rows.length, 0) ?? 0;

  const asRef = (row: CommitmentRow): CommitmentContractRef => ({
    id: row.id, holder_type: holderType, holder_id: holderId, holder_name: data?.holder.name ?? '',
    lender_name: row.lender_name, contract_number: row.contract_number, settled_date: row.settled_date,
    amount: row.amount, ours: row.ours, matched: [],
  });

  const closeContracts = async (answers: ContractClosureAnswer[]) => {
    setClosingBusy(true);
    try {
      for (const a of answers) {
        await api.post(`/commitment-schedules/contracts/${a.line_id}/close`, { status: a.status, notes: a.notes || null, ended_on: a.ended_on });
      }
      toast(answers.length === 1 ? 'Contract closed' : `${answers.length} contracts closed`, 'success');
      setClosing(null);
      await load();
      onChanged?.();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to close the contract'), 'error');
    } finally {
      setClosingBusy(false);
    }
  };

  // A closed contract switched to another closed outcome keeps its notes.
  const changeClosedStatus = async (row: CommitmentRow, status: ContractStatus) => {
    if (status === 'running') { await reopenContract(row); return; }
    try {
      const { data } = await api.patch<CommitmentSchedule>(`${base}/lines/${row.id}`, { contract_status: status });
      setData(data);
      onChanged?.();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to change the status'), 'error');
    }
  };

  const putBack = async (row: CommitmentRow, release: AssetRelease) => {
    if (!(await confirm({
      title: 'Put this asset back on the loan?',
      message: `${release.identifier} goes back on the ${row.lender_name} loan. Its record is deleted: ${release.label.toLowerCase()} ${formatDate(release.released_on)}, ${money(release.amount_received)} received${release.notes ? ', and the notes' : ''}.`,
      confirmText: 'Put back',
    }))) return;
    try {
      const { data } = await api.delete<CommitmentSchedule>(`${base}/lines/${row.id}/releases/${release.id}`);
      setData(data);
      onChanged?.();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to put the asset back'), 'error');
    }
  };

  // Moves the loan to the other section; everything else on it stays.
  const changeArranger = async (row: CommitmentRow, ours: boolean) => {
    try {
      const { data } = await api.patch<CommitmentSchedule>(`${base}/lines/${row.id}`, { arranged_by_us: ours });
      setData(data);
      toast(`${row.lender_name} moved to ${data.sections.find((s) => s.key === (ours ? 'ours' : 'other'))?.title ?? 'the other section'}`, 'success');
      onChanged?.();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to move the loan'), 'error');
    }
  };

  const reopenContract = async (row: CommitmentRow) => {
    if (!(await confirm({
      title: 'Reopen this contract?',
      message: `${row.lender_name} — ${money(row.amount)} goes back on the schedule as an active commitment.`,
      confirmText: 'Reopen',
    }))) return;
    try {
      await api.post(`/commitment-schedules/contracts/${row.id}/reopen`);
      await load();
      onChanged?.();
    } catch (err) {
      toast(getErrorMessage(err, 'Failed to reopen the contract'), 'error');
    }
  };

  return (
    <section id="commitment-schedule" className="scroll-mt-6">
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <h3 className="text-lg font-semibold">
                {copy.heading} <span className="text-sm font-normal text-muted-foreground">({lineCount})</span>
              </h3>
              <div className="inline-flex rounded-lg border border-border p-0.5" role="radiogroup" aria-label="Schedule view">
                {(['schedule', 'ppsr'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={view === v}
                    onClick={() => pickView(v)}
                    className={`rounded-md px-2.5 py-1 text-[12px] font-medium ${view === v ? 'bg-[var(--led-ink)] text-[var(--led-surface)]' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    {data?.views?.find((s) => s.key === v)?.label ?? (v === 'ppsr' ? 'PPSR' : 'Commitment schedule')}
                  </button>
                ))}
              </div>
            </div>
            <p className="text-sm text-muted-foreground mt-1">{copy.blurb}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative" ref={pickerRef}>
              <Button variant="secondary" size="sm" onClick={() => setPickerOpen((o) => !o)} aria-expanded={pickerOpen}>
                Columns ({visible.length})
              </Button>
              {pickerOpen && pickerPos && createPortal(
                <div
                  ref={pickerMenuRef}
                  role="dialog"
                  aria-label="Choose columns"
                  className="fixed w-64 overflow-y-auto overscroll-contain rounded-lg border border-border bg-background p-3 shadow-lg"
                  style={{ top: pickerPos.top, bottom: pickerPos.bottom, right: pickerPos.right, maxHeight: pickerPos.maxHeight, zIndex: 'var(--z-modal)' }}
                >
                  {COLUMN_GROUPS.map(([title, group]) => (
                    <div key={group} className="mb-2">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">{title}</div>
                      {allColumns.filter((c) => c.group === group).map((c) => (
                        <label key={c.key} className="flex items-center gap-2 py-0.5 text-[13px] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={visibleKeys.includes(c.key)}
                            onChange={() => toggleColumn(c.key)}
                            className="h-3.5 w-3.5 accent-[var(--led-ink)]"
                          />
                          {c.label}
                        </label>
                      ))}
                    </div>
                  ))}
                  <button type="button" onClick={resetColumns} className="text-[12px] text-muted-foreground hover:text-foreground underline">
                    Reset to default
                  </button>
                </div>,
                document.body,
              )}
            </div>
            <div className="inline-flex rounded-lg border border-border p-0.5" role="radiogroup" aria-label="Download format">
              {(['xlsx', 'pdf'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  role="radio"
                  aria-checked={format === f}
                  onClick={() => pickFormat(f)}
                  className={`rounded-md px-2.5 py-1 text-[12px] font-medium ${format === f ? 'bg-[var(--led-ink)] text-[var(--led-surface)]' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {f === 'xlsx' ? 'Excel' : 'PDF'}
                </button>
              ))}
            </div>
            <label
              className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground cursor-pointer"
              title="Adds paid off, sold and refinanced loans after the totals, in two sections: ours, and other brokers / direct. They are never in the totals."
            >
              <input
                type="checkbox"
                checked={includeClosed}
                onChange={(e) => pickIncludeClosed(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--led-ink)]"
              />
              Include paid-off loans{data?.closed.length ? ` (${data.closed.length})` : ''}
            </label>
            {showsArrears && (
              <label
                className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground cursor-pointer"
                title="Puts the arrears columns showing below in the download. Off each time you open the page, because a schedule usually goes to a lender."
              >
                <input
                  type="checkbox"
                  checked={includeArrears}
                  onChange={(e) => setIncludeArrears(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--led-ink)]"
                />
                Include arrears
              </label>
            )}
            {view === 'ppsr' && <Button size="sm" variant="secondary" onClick={() => setImportingPpsr(true)} disabled={!data}>Import PPSR certificates</Button>}
            <Button size="sm" variant="secondary" onClick={() => setImporting(true)} disabled={!data}>Import from Excel</Button>
            <Button size="sm" onClick={download} loading={downloading} disabled={!data}>Download</Button>
          </div>
        </div>

        {loading || !data ? (
          <p className="py-8 text-center text-sm text-muted-foreground">Loading…</p>
        ) : (
          <>
            {data.sections.map((section) => (
              <div key={section.key} className={`mb-6 rounded-r-lg border-l-4 py-3 pl-4 pr-2 ${SECTION_TONE[section.key].screen}`}>
                <div className="flex items-center justify-between mb-2">
                  <h4 className="text-[13px] font-bold uppercase tracking-wider">{section.title}</h4>
                  <Button variant="secondary" size="sm" onClick={() => setEditing({ row: null, section: section.key })}>+ Add commitment</Button>
                </div>
                {!section.rows.length ? (
                  <p className="py-3 text-sm text-muted-foreground">
                    {section.key === 'ours' ? 'No loans with us yet.' : 'None recorded.'}
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm text-left">
                      <thead>
                        <tr className="border-b border-border text-muted-foreground">
                          {visible.map((c) => (
                            <th key={c.key} className={`pb-2 pr-3 font-medium whitespace-nowrap ${c.kind === 'money' ? 'text-right' : ''}`}>{c.label}</th>
                          ))}
                          <th className="pb-2" />
                        </tr>
                      </thead>
                      <tbody>
                        {section.rows.map((row) => (
                          <tr key={row.id} className="border-b border-border/50 align-top">
                            {visible.map((c) => (
                              <td key={c.key} className={`py-2 pr-3 ${c.kind === 'money' ? 'text-right tabular-nums whitespace-nowrap' : ''} ${c.kind === 'multiline' ? 'whitespace-pre-line min-w-[160px]' : ''} ${c.kind === 'term' || c.kind === 'date' ? 'whitespace-nowrap' : ''}`}>
                                {c.key === 'lender_name' && row.application_id ? (
                                  <Link to={`/admin/applications/${row.application_id}`} className="hover:underline">{row.lender_name}</Link>
                                ) : c.key === 'payments_missed' ? (
                                  <MissedCell row={row} onOpen={setOpenArrears} onRecord={() => setArrearsForm({ record: null, prefill: prefillFrom(row) })} />
                                ) : c.key === 'referrer_commission' ? (
                                  <CommissionCell row={row} commissions={commissions} />
                                ) : c.key === 'referrer_name' ? (
                                  row.referrer_name || ledgerNames(row, commissions) || <span className="text-muted-foreground">—</span>
                                ) : cellText(c, row) || <span className="text-muted-foreground">—</span>}
                                {c.key === 'vin' && <StruckOff releases={row.releases} onUndo={(r) => void putBack(row, r)} />}
                                {/* The last asset goes with the loan: that is its status. */}
                                {c.key === 'vin' && assetsOf(row).length > 1 && (
                                  <button type="button" onClick={() => setStriking(row)} className="mt-1.5 block text-[12px] text-muted-foreground underline hover:text-foreground">Strike one off</button>
                                )}
                              </td>
                            ))}
                            <td className="py-2 whitespace-nowrap text-right">
                              {row.duplicates.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => setClosing({ mode: 'resolve', contracts: row.duplicates })}
                                  className="mr-2 rounded bg-[var(--led-danger-tint,#fde8e8)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--led-danger,#b42318)] hover:underline"
                                  title={row.duplicates.map((d) => `${d.matched.join(', ')} — ${d.holder_name} · ${d.lender_name}`).join('\n')}
                                >
                                  Duplicate {row.duplicates.flatMap((d) => d.matched).some((m) => m.startsWith('PPSR')) ? (row.duplicates.flatMap((d) => d.matched).some((m) => m.startsWith('VIN')) ? 'VIN & PPSR' : 'PPSR') : 'VIN'}
                                </button>
                              )}
                              {row.arrears[0] && !row.arrears[0].resolved && (
                                <button
                                  type="button"
                                  onClick={() => setOpenArrears(row.arrears[0].id)}
                                  className={`mr-2 rounded px-1.5 py-0.5 text-[11px] font-medium hover:underline ${bucketClass(row.arrears[0].bucket)}`}
                                  title={arrearsTitle(row.arrears[0])}
                                >
                                  In arrears{row.payments_missed ? ` · ${row.payments_missed} missed` : ''}
                                </button>
                              )}
                              {row.missing.length > 0 && (
                                <span className="mr-2 rounded bg-[var(--led-warning-tint)] px-1.5 py-0.5 text-[11px] text-[var(--led-warning)]" title={`Missing: ${row.missing.join(', ')}`}>
                                  Missing {row.missing.length}
                                </span>
                              )}
                              <ContractStatusSelect
                                value="running"
                                onChange={(next) => { if (next !== 'running') setClosing({ mode: 'close', contracts: [asRef(row)], status: next }); }}
                              />
                              {/* A settled deal's loan is ours whatever anyone picks. */}
                              {!row.application_id && (
                                <select
                                  aria-label="Who arranged this loan"
                                  className="led-input !h-7 !w-auto mr-1 !py-0 text-[12px] font-medium"
                                  value={row.ours ? 'ours' : 'other'}
                                  onChange={(e) => void changeArranger(row, e.target.value === 'ours')}
                                >
                                  <option value="ours">{BROKERAGE_NAME}</option>
                                  <option value="other">Other broker / direct</option>
                                </select>
                              )}
                              <Button variant="ghost" size="sm" onClick={() => setEditing({ row, section: section.key })}>Edit</Button>
                              {/* Normally under the VINs; here when that column is switched off. */}
                              {!visibleKeys.includes('vin') && assetsOf(row).length > 1 && (
                                <Button variant="ghost" size="sm" onClick={() => setStriking(row)}>Strike one off</Button>
                              )}
                              {/* A loan from a settled deal would only come back. */}
                              {!row.application_id && (
                                <Button variant="ghost" size="sm" onClick={() => removeLine(row)}>Remove</Button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot><TotalsRow label="Subtotal" totals={section.totals} visible={visible} trailing /></tfoot>
                    </table>
                  </div>
                )}
              </div>
            ))}
            <div className="flex flex-wrap gap-x-6 gap-y-1 rounded-lg bg-secondary/50 px-4 py-3 text-sm">
              <span className="font-semibold">Total</span>
              <span>Financed <strong className="tabular-nums">{money(data.totals.amount)}</strong></span>
              <span>Monthly <strong className="tabular-nums">{money(data.totals.monthly_repayment)}</strong></span>
              <span>Annual <strong className="tabular-nums">{money(data.totals.annual_repayment)}</strong></span>
              <span>Balloons <strong className="tabular-nums">{money(data.totals.balloon)}</strong></span>
              {data.totals.arrears_amount > 0 && (
                <span className="text-[var(--led-danger,#b42318)]">Overdue <strong className="tabular-nums">{money(data.totals.arrears_amount)}</strong></span>
              )}
            </div>
            {data.arrears_untied.length > 0 && (
              <UntiedArrears
                records={data.arrears_untied}
                rows={[...data.sections.flatMap((s) => s.rows), ...data.closed]}
                onOpen={setOpenArrears}
                onTie={tieArrears}
              />
            )}
            {data.closed.length > 0 && (
              <div className="mt-5 rounded-lg border border-border">
                <button
                  type="button"
                  onClick={() => setShowClosed((o) => !o)}
                  aria-expanded={showClosed}
                  className="flex w-full items-center justify-between px-4 py-2.5 text-left text-[13px] font-semibold"
                >
                  <span>Paid off loans <span className="font-normal text-muted-foreground">({data.closed.length}) · paid off, sold or refinanced — not in the totals{includeClosed ? '; included in the download' : '; tick “Include paid-off loans” to download them'}</span></span>
                  <span aria-hidden className="text-muted-foreground">{showClosed ? '−' : '+'}</span>
                </button>
                {showClosed && (
                  <div className="overflow-x-auto border-t border-border px-4 pb-3">
                    <table className="w-full text-sm text-left">
                      <thead>
                        <tr className="border-b border-border text-muted-foreground">
                          {['Status', 'Lender', 'Contract no.', 'Amount', 'VIN / serial', 'PPSR charge', 'Closed', 'Notes'].map((h) => (
                            <th key={h} className={`py-2 pr-3 font-medium whitespace-nowrap ${h === 'Amount' ? 'text-right' : ''}`}>{h}</th>
                          ))}
                          <th />
                        </tr>
                      </thead>
                      {([
                        ['ours', `With ${data.arranger}`],
                        ['other', 'Other brokers / direct'],
                      ] as const).map(([key, heading]) => {
                        const rows = data.closed.filter((r) => (key === 'ours') === r.ours);
                        if (!rows.length) return null;
                        return (
                      <tbody key={key}>
                        <tr><td colSpan={9} className="pt-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-foreground">Paid off — {heading} ({rows.length})</td></tr>
                        {rows.map((row) => (
                          <tr key={row.id} className="border-b border-border/50 align-top text-muted-foreground">
                            <td className="py-2 pr-3 whitespace-nowrap">
                              <ContractStatusSelect
                                value={row.closure?.status ?? 'running'}
                                onChange={(next) => void changeClosedStatus(row, next)}
                              />
                            </td>
                            <td className="py-2 pr-3">{row.lender_name}</td>
                            <td className="py-2 pr-3">{row.contract_number || '—'}</td>
                            <td className="py-2 pr-3 text-right tabular-nums whitespace-nowrap">{money(row.amount)}</td>
                            <td className="py-2 pr-3 whitespace-pre-line">{row.vin || '—'}<StruckOff releases={row.releases} /></td>
                            <td className="py-2 pr-3">{row.ppsr_charge_number || '—'}</td>
                            <td className="py-2 pr-3 whitespace-nowrap">{row.closure?.closed_at ? formatDate(row.closure.closed_at) : <span className="font-semibold text-[var(--led-warning)]">Date not set</span>}</td>
                            <td className="py-2 pr-3 min-w-[180px]">
                              {row.closure?.notes || '—'}
                              {row.closure?.superseded_by && (
                                <div className="mt-0.5 text-[12px]">
                                  Replaced by{' '}
                                  {holderHref(row.closure.superseded_by) ? (
                                    <Link to={holderHref(row.closure.superseded_by)!} className="underline">{row.closure.superseded_by.holder_name}</Link>
                                  ) : row.closure.superseded_by.holder_name}
                                  {' · '}{row.closure.superseded_by.lender_name}
                                  {row.closure.superseded_by.contract_number ? ` · ${row.closure.superseded_by.contract_number}` : ''}
                                </div>
                              )}
                            </td>
                            <td className="py-2 text-right">
                              <Button variant="ghost" size="sm" onClick={() => reopenContract(row)}>Reopen</Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                        );
                      })}
                    </table>
                  </div>
                )}
              </div>
            )}
            <PrintableSchedule id={printId} data={data} visible={printable} eyebrow={copy.heading} includeClosed={includeClosed} />
          </>
        )}
      </Card>
      {editing && (
        <CommitmentLineModal
          base={base}
          holderType={holderType}
          holderId={holderId}
          row={editing.row}
          startsOurs={editing.section === 'ours'}
          statuses={data?.closure_statuses}
          onClose={() => setEditing(null)}
          onSaved={(next) => { setData(next); setEditing(null); onChanged?.(); }}
        />
      )}
      {openArrears && (
        <ArrearsDetailPanel
          recordId={openArrears}
          onClose={() => setOpenArrears(null)}
          onChanged={arrearsChanged}
          onEdit={(record) => { setOpenArrears(null); setArrearsForm({ record }); }}
        />
      )}
      {arrearsForm && data && (
        <ArrearsRecordModal
          record={arrearsForm.record}
          prefill={arrearsForm.prefill}
          fixedContact={holderType === 'contact' ? { id: holderId, name: data.holder.name } : null}
          fixedOrganization={holderType === 'organization' ? { id: holderId, name: data.holder.name } : null}
          onClose={() => setArrearsForm(null)}
          onSaved={() => { setArrearsForm(null); arrearsChanged(); }}
        />
      )}
      {striking && (
        <AssetReleaseDialog
          base={base}
          row={striking}
          onClose={() => setStriking(null)}
          onSaved={(next, asset) => {
            setData(next);
            setStriking(null);
            toast(`${asset.identifier} struck off`, 'success');
            onChanged?.();
          }}
        />
      )}
      {importingPpsr && data && (
        <PpsrImportModal
          base={base}
          holderName={data.holder.name}
          schedule={data}
          onClose={() => setImportingPpsr(false)}
          onImported={(next, added, updated) => {
            setData(next);
            setImportingPpsr(false);
            const parts = [updated && `${updated} loan${updated === 1 ? '' : 's'} updated`, added && `${added} added`].filter(Boolean);
            toast(parts.length ? `PPSR: ${parts.join(', ')}` : 'Those registrations were already on the schedule', 'success');
            onChanged?.();
          }}
        />
      )}
      {importing && data && (
        <LoanSheetImportModal
          base={base}
          holderType={holderType}
          holderId={holderId}
          holderName={data.holder.name}
          onClose={() => setImporting(false)}
          onImported={(next, added, updated) => {
            setData(next);
            setImporting(false);
            const parts = [added && `${added} loan${added === 1 ? '' : 's'} imported`, updated && `${updated} loan${updated === 1 ? '' : 's'} updated`].filter(Boolean);
            toast(parts.join(', '), 'success');
            onChanged?.();
          }}
        />
      )}
      {closing && (
        <ContractClosureDialog
          mode={closing.mode}
          contracts={closing.contracts}
          initialStatus={closing.status}
          statuses={data?.closure_statuses}
          busy={closingBusy}
          onCancel={() => setClosing(null)}
          onConfirm={closeContracts}
        />
      )}
    </section>
  );
}

const arrearsTitle = (a: ScheduleArrears) => [
  `${bucketLabel(a.bucket)} · in arrears since ${formatDate(a.in_arrears_since)}`,
  a.arrears_amount != null ? `${money(a.arrears_amount)} overdue` : null,
  a.missed_basis === 'amount' ? 'Payments missed estimated: amount overdue ÷ repayment' : null,
  a.missed_basis === 'dates' ? 'Payments missed estimated from the dates, as if none has been paid since' : null,
  a.matched_by ? `Tied to this loan: ${a.matched_by}` : null,
].filter(Boolean).join('\n');

/** A new arrears record starts from what the loan already says. A loan over
 *  several assets starts with the first; the form takes one. */
function prefillFrom(row: CommitmentRow): ArrearsPrefill {
  const first = (v: string | null) => v?.split('\n').map((x) => x.trim()).find(Boolean) ?? null;
  return {
    schedule_line_id: row.id,
    lender_name: row.lender_name, contract_number: row.contract_number,
    vin: first(row.edit.vin), serial_number: first(row.edit.serial_numbers), identifier_notes: row.edit.identifier_notes,
    asset_details: row.asset_description,
    repayment_amount: row.edit.repayment_amount, repayment_frequency: row.edit.repayment_frequency,
  };
}

function MissedCell({ row, onOpen, onRecord }: { row: CommitmentRow; onOpen: (id: string) => void; onRecord: () => void }) {
  if (!row.arrears.length) {
    return <button type="button" onClick={onRecord} className="text-[12px] text-muted-foreground underline hover:text-foreground whitespace-nowrap">Record arrears</button>;
  }
  return (
    <button type="button" onClick={() => onOpen(row.arrears[0].id)} title={arrearsTitle(row.arrears[0])} className="font-medium underline whitespace-nowrap">
      {row.payments_missed ?? 'Not known'}
    </button>
  );
}

const ledgerNames = (row: CommitmentRow, commissions: ScheduleCommissions | null) =>
  commissions?.lines[row.id]?.shares.map((s) => s.payee_name || 'Unnamed').join(' & ') || '';

/** What the ledger says the referrer is paid on this loan; whether and when it
 *  was paid only when the server sent it (the ledger's owner). */
function CommissionCell({ row, commissions }: { row: CommitmentRow; commissions: ScheduleCommissions | null }) {
  const line = commissions?.lines[row.id];
  if (!line) return <span className="text-muted-foreground">—</span>;
  return (
    <ul className="space-y-1.5 min-w-[150px]">
      {line.shares.map((s) => {
        const when = s.status === 'paid' ? s.paid_on : s.status === 'scheduled' ? s.scheduled_on : null;
        return (
          <li key={s.payee_key}>
            {/* Named when it isn't simply the referrer in the next column. */}
            {(line.shares.length > 1 || (row.referrer_name && s.payee_name !== row.referrer_name)) && (
              <span className="block text-[12px]">{s.payee_name || 'Unnamed'}</span>
            )}
            {s.comms_ex_gst
              ? <span className="tabular-nums whitespace-nowrap">{money(s.comms_ex_gst)}{s.comms_gst ? ` + ${money(s.comms_gst)} GST` : ''}</span>
              : <span className="text-muted-foreground">No amount entered</span>}
            {s.status && (s.comms_ex_gst || s.status !== 'unpaid') && (
              <span className="block text-[12px] text-muted-foreground" title={s.payment_notes || undefined}>
                {SHARE_STATUS_LABEL[s.status]}{when ? ` ${formatDate(when)}` : ''}
                {[s.payment_method, s.payment_reference].filter(Boolean).map((x) => ` · ${x}`).join('')}
              </span>
            )}
          </li>
        );
      })}
      {line.ledger_only && (
        <li className="text-[11px] text-muted-foreground" title="This loan has no application in the portal. The ledger deal has the same client name and amount, and settled within a month of it.">Matched to a ledger deal</li>
      )}
    </ul>
  );
}

/** Arrears records of this client's that match none of the loans, or more than
 *  one: the desk says which loan each is about. */
function UntiedArrears({ records, rows, onOpen, onTie }: {
  records: ScheduleArrears[]; rows: CommitmentRow[]; onOpen: (id: string) => void; onTie: (recordId: string, lineId: string) => void;
}) {
  return (
    <div className="mt-4 rounded-lg border border-[var(--led-warning)]/40 bg-[var(--led-warning-tint)] px-4 py-3 text-sm">
      <p className="font-semibold">{records.length === 1 ? 'An arrears record isn’t' : `${records.length} arrears records aren’t`} on a loan yet</p>
      <p className="text-[12.5px] text-muted-foreground">The contract number, VIN and lender didn’t point to one loan. Choose the loan, and its missed payments show above.</p>
      <ul className="mt-2 space-y-2">
        {records.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <button type="button" onClick={() => onOpen(r.id)} className="text-left underline">
              {[r.lender_name, r.contract_number, r.vin].filter(Boolean).join(' · ')}
            </button>
            <span className="text-[12.5px] text-muted-foreground">
              {r.resolved ? 'rectified' : `${r.days_in_arrears} days`}{r.arrears_amount != null ? ` · ${money(r.arrears_amount)}` : ''}
            </span>
            <select
              aria-label={`Loan the ${r.lender_name} arrears are on`}
              className="led-input !h-8 !w-auto max-w-full !py-0 text-[12.5px]"
              value=""
              disabled={!rows.length}
              onChange={(e) => { if (e.target.value) onTie(r.id, e.target.value); }}
            >
              <option value="">{rows.length ? 'Choose the loan…' : 'No loans on the schedule'}</option>
              {rows.map((row) => (
                <option key={row.id} value={row.id}>
                  {[row.lender_name, row.contract_number, money(row.amount), row.closure?.label].filter(Boolean).join(' · ')}
                </option>
              ))}
            </select>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Assets sold off a loan, under the ones still on it — on screen only; a
 *  download lists them in the "Assets sold off" column. */
function StruckOff({ releases, onUndo }: { releases: AssetRelease[]; onUndo?: (release: AssetRelease) => void }) {
  if (!releases.length) return null;
  return (
    <ul className="mt-1.5 space-y-1.5 whitespace-normal text-[12px] text-muted-foreground">
      {releases.map((r) => (
        <li key={r.id} title={[r.asset_description, r.notes].filter(Boolean).join(' — ') || undefined}>
          <s>{r.identifier}</s>
          <span className="block">
            {r.label} {formatDate(r.released_on)} · {money(r.amount_received)} received
            {onUndo && (
              <button type="button" onClick={() => onUndo(r)} aria-label={`Undo striking off ${r.identifier}`} className="ml-1.5 underline hover:text-foreground">Undo</button>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

function TotalsRow({ label, totals, visible, trailing = false }: {
  label: string;
  totals: CommitmentTotals;
  visible: CommitmentColumn[];
  trailing?: boolean;
}) {
  const labelAt = visible.findIndex((c) => !TOTALLED.has(c.key));
  return (
    <tr className="font-semibold">
      {visible.map((c, i) => (
        <td key={c.key} className={`pt-2 pr-3 ${c.kind === 'money' ? 'text-right tabular-nums whitespace-nowrap' : ''}`}>
          {TOTALLED.has(c.key) ? money(totals[c.key as keyof CommitmentTotals]) : i === labelAt ? label : ''}
        </td>
      ))}
      {trailing && <td />}
    </tr>
  );
}

/** Off-screen A4 landscape layout that the PDF is drawn from — the chosen
 *  columns only, nothing the desk uses internally. */
function PrintableSchedule({ id, data, visible, eyebrow, includeClosed }: {
  id: string; data: CommitmentSchedule; visible: CommitmentColumn[]; eyebrow: string; includeClosed: boolean;
}) {
  const th: React.CSSProperties = { color: '#111827', padding: '5px 6px', textAlign: 'left', fontWeight: 700, fontSize: 9 };
  const td: React.CSSProperties = { borderBottom: '1px solid #d9dde5', padding: '4px 6px', fontSize: 9, verticalAlign: 'top', whiteSpace: 'pre-line', wordBreak: 'break-word' };
  const labelAt = visible.findIndex((c) => !TOTALLED.has(c.key));
  const totalsCells = (totals: CommitmentTotals, label: string) => visible.map((c, i) => (
    <td key={c.key} style={{ ...td, fontWeight: 700, textAlign: c.kind === 'money' ? 'right' : 'left', borderBottom: 'none' }}>
      {TOTALLED.has(c.key) ? money(totals[c.key as keyof CommitmentTotals]) : i === labelAt ? label : ''}
    </td>
  ));
  return (
    <div style={{ position: 'absolute', left: -10000, top: 0 }} aria-hidden>
      <div id={id} style={{ width: A4_PRINT_WIDTH_PX.landscape, overflow: 'hidden', background: '#fff', color: '#111827', fontFamily: SANS, fontSize: 10, lineHeight: 1.35 }}>
        <XpressPrintHeader
          eyebrow={eyebrow}
          title={data.holder.name}
          subtitle={data.holder.abn ? `ABN ${data.holder.abn}` : undefined}
        />
        <div style={{ padding: `0 ${PRINT_INSET}px 16px` }}>
          {data.sections.map((section) => (
            <div key={section.key} style={{ marginBottom: 16 }}>
              <div style={{ background: SECTION_TONE[section.key].band, color: '#fff', fontSize: 11, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase', padding: '6px 8px', margin: '4px 0 0' }}>{section.title}</div>
              {!section.rows.length ? (
                <div style={{ fontSize: 9, color: '#6b7280', fontStyle: 'italic' }}>None recorded.</div>
              ) : (
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>{visible.map((c) => <th key={c.key} style={{ ...th, background: SECTION_TONE[section.key].tint, textAlign: c.kind === 'money' ? 'right' : 'left' }}>{c.label}</th>)}</tr>
                  </thead>
                  <tbody>
                    {section.rows.map((row) => (
                      <tr key={row.id}>
                        {visible.map((c) => (
                          <td key={c.key} style={{ ...td, textAlign: c.kind === 'money' ? 'right' : 'left' }}>{cellText(c, row)}</td>
                        ))}
                      </tr>
                    ))}
                    <tr>{totalsCells(section.totals, 'Subtotal')}</tr>
                  </tbody>
                </table>
              )}
            </div>
          ))}
          <table className="break-inside-avoid" style={{ width: '100%', borderCollapse: 'collapse', background: '#eef1f6' }}>
            <tbody>
              <tr>
                <td style={{ padding: '6px 8px', fontWeight: 700, fontSize: 10 }}>TOTAL</td>
                <td style={{ padding: '6px 8px', fontSize: 10 }}>Amount financed <strong>{money(data.totals.amount)}</strong></td>
                <td style={{ padding: '6px 8px', fontSize: 10 }}>Monthly repayments <strong>{money(data.totals.monthly_repayment)}</strong></td>
                <td style={{ padding: '6px 8px', fontSize: 10 }}>Annual repayments <strong>{money(data.totals.annual_repayment)}</strong></td>
                <td style={{ padding: '6px 8px', fontSize: 10 }}>Balloons <strong>{money(data.totals.balloon)}</strong></td>
              </tr>
            </tbody>
          </table>
          {includeClosed && (data.closed_sections ?? []).length > 0 && (
            <div style={{ marginTop: 22 }}>
              <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 6 }}>Paid off loans — not included in the totals above</div>
              {data.closed_sections.map((section) => (
                <div key={section.key} style={{ marginBottom: 16 }}>
                  <div style={{ background: '#5b6472', color: '#fff', fontSize: 11, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase', padding: '6px 8px', margin: '4px 0 0' }}>{section.title}</div>
                  {!section.rows.length ? (
                    <div style={{ fontSize: 9, color: '#6b7280', fontStyle: 'italic' }}>None recorded.</div>
                  ) : (
                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                      <thead>
                        <tr>
                          {visible.map((c) => <th key={c.key} style={{ ...th, background: '#ecedef', textAlign: c.kind === 'money' ? 'right' : 'left' }}>{c.label}</th>)}
                          <th style={{ ...th, background: '#ecedef' }}>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {section.rows.map((row) => (
                          <tr key={row.id}>
                            {visible.map((c) => (
                              <td key={c.key} style={{ ...td, textAlign: c.kind === 'money' ? 'right' : 'left' }}>{cellText(c, row)}</td>
                            ))}
                            <td style={td}>{closureText(row)}</td>
                          </tr>
                        ))}
                        <tr>{totalsCells(section.totals, 'Subtotal')}<td style={{ ...td, borderBottom: 'none' }} /></tr>
                      </tbody>
                    </table>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

type FormState = Record<string, string>;

const FIELD_GROUPS: { title: string; fields: { key: string; label: string; type?: 'number' | 'date' | 'textarea' }[] }[] = [
  { title: 'Loan', fields: [
    { key: 'lender_name', label: 'Lender' },
    { key: 'identifier', label: 'Application id / Contract no.' },
    { key: 'amount', label: 'Amount financed ($)', type: 'number' },
    { key: 'start_date', label: 'Settled date', type: 'date' },
    { key: 'term_months', label: 'Term (months)', type: 'number' },
    { key: 'end_date', label: 'End date', type: 'date' },
    { key: 'balloon', label: 'Balloon ($)', type: 'number' },
    { key: 'interest_rate', label: 'Rate (% p.a.)', type: 'number' },
    { key: 'brokerage_amount', label: 'Brokerage amount ($)', type: 'number' },
  ] },
  { title: 'Asset', fields: [
    { key: 'asset_description', label: 'Asset details (one per line)', type: 'textarea' },
    { key: 'vin', label: 'VIN — 17 characters each', type: 'textarea' },
    // Boats, trailers, equipment — anything without a VIN.
    { key: 'serial_numbers', label: 'Serial / hull no.', type: 'textarea' },
    { key: 'identifier_notes', label: 'Asset notes — required with a serial no.: what it is and where it came from (private sale / dealer)', type: 'textarea' },
  ] },
  { title: 'PPSR & tax', fields: [
    { key: 'ppsr_charge_number', label: 'PPSR charge no.' },
    { key: 'ppsr_change_number', label: 'PPSR change no.' },
    { key: 'ppsr_organisation_identifier', label: 'Organisation identifier' },
    { key: 'asset_price_ex_gst', label: 'Asset price ex GST ($)', type: 'number' },
    { key: 'gst_claimed', label: 'GST claimed ($)', type: 'number' },
    { key: 'tax_invoice_date', label: 'Tax invoice date', type: 'date' },
  ] },
];
const NUMERIC = new Set(['amount', 'brokerage_amount', 'term_months', 'balloon', 'interest_rate', 'asset_price_ex_gst', 'gst_claimed', 'repayment_amount']);
const LABEL = 'block text-[11px] font-semibold text-muted-foreground uppercase tracking-wider mb-1';

function initialForm(row: CommitmentRow | null): FormState {
  const s = (v: unknown) => (v == null ? '' : String(v));
  if (!row) return { repayment_frequency: 'monthly', contract_status: 'running', ended_on: '' };
  return {
    lender_name: s(row.lender_name), identifier: s(row.contract_number), amount: s(row.amount), start_date: s(row.settled_date),
    term_months: s(row.term_months), end_date: s(row.end_date), balloon: s(row.balloon),
    interest_rate: s(row.interest_rate), brokerage_amount: s(row.brokerage_amount), asset_description: s(row.asset_description), vin: s(row.edit.vin),
    serial_numbers: s(row.edit.serial_numbers), identifier_notes: s(row.edit.identifier_notes),
    ppsr_charge_number: s(row.ppsr_charge_number), ppsr_change_number: s(row.ppsr_change_number),
    ppsr_organisation_identifier: s(row.ppsr_organisation_identifier), asset_price_ex_gst: s(row.asset_price_ex_gst),
    gst_claimed: s(row.gst_claimed), tax_invoice_date: s(row.tax_invoice_date),
    repayment_amount: s(row.edit.repayment_amount), repayment_frequency: row.edit.repayment_frequency || 'monthly',
    other_broker_name: s(row.edit.other_broker_name), notes: s(row.edit.notes),
    contract_status: row.closure?.status ?? 'running',
    // The day it ended (paid off / sold / refinanced), editable.
    ended_on: toLocalDateInput(row.closure?.closed_at),
  };
}

function CommitmentLineModal({ base, holderType, holderId, row, startsOurs, statuses, onClose, onSaved }: {
  base: string;
  holderType: CommitmentHolderType;
  holderId: string;
  row: CommitmentRow | null;
  /** A new loan added from our own section starts as ours. */
  startsOurs: boolean;
  /** Our own name, as the schedule prints it. */
  statuses?: { value: ContractClosureStatus; label: string }[];
  onClose: () => void;
  onSaved: (schedule: CommitmentSchedule) => void;
}) {
  const { toast } = useToast();
  const [form, setForm] = useState<FormState>(() => initialForm(row));
  const [guarantors, setGuarantors] = useState<GuarantorRef[]>(() => row?.guarantors ?? []);
  // Ours through its settled deal, or because the desk says we arranged it.
  const fromDeal = !!row?.application_id;
  const [isOurs, setIsOurs] = useState(() => row?.ours ?? startsOurs);
  const [saving, setSaving] = useState(false);
  // Active contracts already carrying the VIN/PPSR just entered (from the 409).
  const [conflicts, setConflicts] = useState<CommitmentContractRef[] | null>(null);
  const set = (key: string, value: string) => setForm((f) => ({ ...f, [key]: value }));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !conflicts) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, conflicts]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void save();
  };

  const save = async (answer?: { close_previous?: ContractClosureAnswer[]; keep_duplicates?: boolean }) => {
    if (!form.lender_name?.trim() || !form.amount) {
      toast('Lender and amount are required', 'error');
      return;
    }
    const badVin = vinLinesError(form.vin);
    if (badVin) {
      toast(badVin, 'error');
      return;
    }
    if (form.serial_numbers?.trim() && !form.identifier_notes?.trim()) {
      toast(ASSET_NOTES_REQUIRED, 'error');
      return;
    }
    // Closing a running loan needs its date; an older closed one may stay "date not set".
    const wasRunning = (initialForm(row).contract_status ?? 'running') === 'running';
    if (form.contract_status && form.contract_status !== 'running' && wasRunning && !form.ended_on) {
      toast('Choose the date the loan was paid off, sold or refinanced', 'error');
      return;
    }
    // Blank clears a field; numbers go as numbers.
    const body: Record<string, string | number | null> = {};
    for (const [k, v] of Object.entries(form)) {
      if (isOurs && k === 'other_broker_name') continue;
      body[k] = v.trim() === '' ? null : NUMERIC.has(k) ? Number(v) : v;
    }
    body.repayment_frequency = (form.repayment_frequency || 'monthly') as RepaymentFrequency;
    // Only a date the desk changed is sent, so re-saving never restamps it.
    if ((form.ended_on ?? '') === (initialForm(row).ended_on ?? '')) delete body.ended_on;
    const payload = {
      ...body,
      // Only a changed list is sent, so re-saving never touches it.
      ...(fromDeal ? {} : { arranged_by_us: isOurs }),
      ...(sameGuarantors(guarantors, row?.guarantors ?? []) ? {} : { guarantor_contact_ids: guarantors.map((g) => g.id) }),
      ...(answer ?? {}),
    };
    setSaving(true);
    try {
      const { data } = row
        ? await api.patch<CommitmentSchedule>(`${base}/lines/${row.id}`, payload)
        : await api.post<CommitmentSchedule>(`${base}/lines`, payload);
      setConflicts(null);
      onSaved(data);
    } catch (err) {
      const detail = (err as { response?: { status?: number; data?: { detail?: { code?: string; conflicts?: CommitmentContractRef[] } } } })
        .response?.data?.detail;
      if (detail && typeof detail === 'object' && detail.code === 'duplicate_contract' && detail.conflicts?.length) {
        setConflicts(detail.conflicts);
      } else {
        toast(getErrorMessage(err, 'Failed to save'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 flex items-end sm:items-center justify-center sm:p-4" style={{ zIndex: 'var(--z-modal)' }}>
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <form
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        className="relative w-full max-w-[720px] max-h-[90vh] overflow-y-auto rounded-t-[10px] sm:rounded-[10px] bg-background border border-border p-6 shadow-xl"
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <h3 className="text-[17px] font-semibold text-foreground">
          {row ? (isOurs ? 'Loan we arranged' : 'Edit commitment') : 'Add commitment'}
        </h3>
        <p className="text-[12.5px] text-muted-foreground mt-0.5 mb-4">
          {fromDeal
            ? 'Filled in from the settled deal — correct anything the lender\'s documents say differently.'
            : isOurs
              ? 'A loan we arranged that has no application in the portal.'
              : 'A loan held elsewhere. Who arranged it stays internal and never prints.'}
        </p>
        {!fromDeal && (
          <div className="mb-4">
            <span className={LABEL}>Who arranged this loan?</span>
            <div className="inline-flex rounded-lg border border-border p-0.5" role="radiogroup" aria-label="Who arranged this loan?">
              {([[true, BROKERAGE_NAME], [false, 'Other broker / direct']] as const).map(([ours, label]) => (
                <button
                  key={String(ours)}
                  type="button"
                  role="radio"
                  aria-checked={isOurs === ours}
                  onClick={() => setIsOurs(ours)}
                  className={`rounded-md px-3 py-1.5 text-[12.5px] font-medium ${isOurs === ours ? 'bg-[var(--led-ink)] text-[var(--led-surface)]' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
        {FIELD_GROUPS.map((group) => (
          <fieldset key={group.title} className="mb-4">
            <legend className="text-[12px] font-semibold text-foreground mb-2">{group.title}</legend>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {group.fields.map((f) => (
                <div key={f.key} className={f.type === 'textarea' ? 'sm:col-span-3' : ''}>
                  <label className={LABEL} htmlFor={`cl-${f.key}`}>{f.label}</label>
                  {f.type === 'textarea' ? (
                    <>
                      {f.key === 'vin' || f.key === 'serial_numbers' ? (
                        <IdentifierFields
                          id={`cl-${f.key}`}
                          kind={f.key === 'vin' ? 'vin' : 'serial'}
                          value={form[f.key] ?? ''}
                          onChange={(v) => set(f.key, v)}
                        />
                      ) : (
                        <textarea
                          id={`cl-${f.key}`}
                          className="led-input w-full min-h-[60px] resize-y text-sm"
                          placeholder={f.key === 'identifier_notes' ? ASSET_NOTES_PLACEHOLDER : undefined}
                          value={form[f.key] ?? ''}
                          onChange={(e) => set(f.key, e.target.value)}
                        />
                      )}
                      {f.key === 'serial_numbers' && row && !row.closure && assetsOf(row).length > 1 && (
                        <p className="mt-1.5 text-[12px] text-muted-foreground">Sold one of these? Close this and use “Strike one off” under the loan’s VINs, so the payment is recorded.</p>
                      )}
                      {f.key === 'vin' && [...new Set((form.vin ?? '').split('\n').map((v) => v.trim()).filter(Boolean))].map((v) => (
                        <VinMatchWarning
                          key={v}
                          vin={v}
                          context={{ applicationId: row?.application_id, excludeKind: 'commitment', excludeId: row?.id }}
                        />
                      ))}
                      {f.key === 'identifier_notes' && form.serial_numbers?.trim() && !form.identifier_notes?.trim() && (
                        <p className="mt-1 text-[12px] font-medium text-[var(--led-danger)]">{ASSET_NOTES_REQUIRED}</p>
                      )}
                    </>
                  ) : (
                    f.type === 'date'
                      ? <DatePicker id={`cl-${f.key}`} value={form[f.key] ?? ''} onChange={(v) => set(f.key, v)} />
                      : <Input id={`cl-${f.key}`} type={f.type ?? 'text'} step={f.type === 'number' ? 'any' : undefined} min={f.type === 'number' ? 0 : undefined} value={form[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value)} />
                  )}
                </div>
              ))}
              {group.title === 'Loan' && (
                <div className="sm:col-span-2 grid grid-cols-2 gap-3">
                  <div>
                    <label className={LABEL} htmlFor="cl-repayment">Repayment ($)</label>
                    <Input id="cl-repayment" type="number" step="any" min={0} value={form.repayment_amount ?? ''} onChange={(e) => set('repayment_amount', e.target.value)} />
                  </div>
                  <div>
                    <label className={LABEL} htmlFor="cl-frequency">Frequency</label>
                    <Select id="cl-frequency" value={form.repayment_frequency || 'monthly'} onChange={(e) => set('repayment_frequency', e.target.value)}>
                      <option value="monthly">Monthly</option>
                      <option value="fortnightly">Fortnightly</option>
                      <option value="weekly">Weekly</option>
                    </Select>
                  </div>
                </div>
              )}
              {group.title === 'Loan' && (
                <div>
                  <label className={LABEL} htmlFor="cl-status">Status</label>
                  <Select id="cl-status" value={form.contract_status || 'running'} onChange={(e) => set('contract_status', e.target.value)}>
                    {contractStatusOptions(form.contract_status as ContractStatus).map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </Select>
                  {form.contract_status && form.contract_status !== 'running' && (
                    <p className="mt-1 text-[11.5px] text-muted-foreground">Left off the schedule totals and downloads; listed under Closed contracts.</p>
                  )}
                </div>
              )}
              {group.title === 'Loan' && form.contract_status && form.contract_status !== 'running' && (
                <div>
                  <label className={LABEL} htmlFor="cl-ended-on">Date ended *</label>
                  <DatePicker
                    id="cl-ended-on"
                    value={form.ended_on ?? ''}
                    max={todayIso()}
                    min={form.start_date || undefined}
                    placeholder={row?.closure && !row.closure.closed_at ? 'Date not set' : 'DD/MM/YYYY'}
                    onChange={(v) => set('ended_on', v)}
                  />
                </div>
              )}
              {group.title === 'Loan' && (
                <div className="sm:col-span-2">
                  <label className={LABEL} htmlFor="cl-guarantors">Guaranteed by</label>
                  <GuarantorsField
                    id="cl-guarantors"
                    value={guarantors}
                    excludeContactIds={holderType === 'contact' ? [holderId] : []}
                    onChange={setGuarantors}
                  />
                </div>
              )}
            </div>
          </fieldset>
        ))}
        <fieldset className="mb-4">
          <legend className="text-[12px] font-semibold text-foreground mb-2">Internal</legend>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {!isOurs && (
              <div>
                <label className={LABEL} htmlFor="cl-broker">Arranged by (internal)</label>
                <Input id="cl-broker" value={form.other_broker_name ?? ''} onChange={(e) => set('other_broker_name', e.target.value)} />
              </div>
            )}
            <div className={isOurs ? 'sm:col-span-3' : 'sm:col-span-2'}>
              <label className={LABEL} htmlFor="cl-notes">Notes</label>
              <Input id="cl-notes" value={form.notes ?? ''} onChange={(e) => set('notes', e.target.value)} />
            </div>
          </div>
        </fieldset>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving}>Save</Button>
        </div>
      </form>
      {conflicts && (
        <ContractClosureDialog
          mode="duplicate"
          contracts={conflicts}
          statuses={statuses}
          busy={saving}
          onCancel={() => setConflicts(null)}
          // Any contract left unticked stays active alongside this one.
          onConfirm={(answers) => void save({ close_previous: answers, keep_duplicates: answers.length < conflicts.length })}
          onKeepBoth={() => void save({ keep_duplicates: true })}
        />
      )}
    </div>,
    document.body,
  );
}

export type ContractStatus = 'running' | ContractClosureStatus;

/** Running, Paid off, Refinanced — plus Sold only for a contract already
 *  marked sold, so older records still read right. */
function contractStatusOptions(current?: ContractStatus): { value: ContractStatus; label: string }[] {
  return [
    { value: 'running', label: 'Running' },
    { value: 'paid_off', label: 'Paid off' },
    { value: 'refinanced', label: 'Refinanced' },
    ...(current === 'sold' ? [{ value: 'sold' as const, label: 'Sold' }] : []),
  ];
}

export function ContractStatusSelect({ value, onChange }: { value: ContractStatus; onChange: (next: ContractStatus) => void }) {
  return (
    <select
      aria-label="Contract status"
      className={`led-input !h-7 !w-auto mr-1 !py-0 text-[12px] font-medium ${value === 'running' ? '' : 'text-muted-foreground'}`}
      value={value}
      onChange={(e) => onChange(e.target.value as ContractStatus)}
    >
      {contractStatusOptions(value).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );
}

const DEFAULT_CLOSURE_STATUSES: { value: ContractClosureStatus; label: string }[] = [
  { value: 'paid_off', label: 'Paid off' },
  { value: 'sold', label: 'Sold' },
  { value: 'refinanced', label: 'Refinanced' },
];

export interface ContractClosureAnswer {
  line_id: string;
  status: ContractClosureStatus;
  notes: string;
  /** The day the contract ended (yyyy-MM-dd), picked by the desk. */
  ended_on: string;
}

const holderHref = (c: CommitmentContractRef) =>
  c.holder_id ? (c.holder_type === 'organization' ? `/admin/companies/${c.holder_id}` : `/admin/contacts/${c.holder_id}`) : null;

/**
 * Marks contracts paid off / sold / refinanced, with notes. Three uses:
 * - `duplicate`: a VIN/PPSR just entered is already on these active contracts —
 *   mark them, or keep both active.
 * - `resolve`: a row already shares a VIN/PPSR with these contracts.
 * - `close`: the desk closing one contract by hand.
 */
export function ContractClosureDialog({ mode, contracts, statuses, initialStatus, busy, onCancel, onConfirm, onKeepBoth }: {
  mode: 'duplicate' | 'resolve' | 'close';
  contracts: CommitmentContractRef[];
  /** The outcome already picked (from a row's status select). */
  initialStatus?: ContractClosureStatus;
  statuses?: { value: ContractClosureStatus; label: string }[];
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (answers: ContractClosureAnswer[]) => void;
  onKeepBoth?: () => void;
}) {
  const options = statuses?.length ? statuses : DEFAULT_CLOSURE_STATUSES;
  type Answer = { mark: boolean; status: ContractClosureStatus | ''; notes: string; ended_on: string };
  const [answers, setAnswers] = useState<Record<string, Answer>>(
    () => Object.fromEntries(contracts.map((c) => [c.id, { mark: true, status: initialStatus ?? '', notes: '', ended_on: '' }])),
  );
  const patch = (id: string, next: Partial<Answer>) =>
    setAnswers((a) => ({ ...a, [id]: { ...a[id], ...next } }));
  const marked = contracts.filter((c) => answers[c.id]?.mark);
  // The day each one ended is the desk's to pick — never assumed to be today.
  const ready = marked.length > 0 && marked.every((c) => answers[c.id].status && answers[c.id].ended_on);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const confirm = () => {
    if (!ready) return;
    onConfirm(marked.map((c) => ({
      line_id: c.id,
      status: answers[c.id].status as ContractClosureStatus,
      notes: answers[c.id].notes,
      ended_on: answers[c.id].ended_on,
    })));
  };

  const heading = mode === 'close' ? 'Close this contract' : 'VIN / PPSR already on another contract';
  const lead = mode === 'duplicate'
    ? `A VIN or PPSR charge belongs to one live contract. ${contracts.length === 1 ? 'This contract is' : 'These contracts are'} still active with the same identifier — mark ${contracts.length === 1 ? 'it' : 'them'} as paid off, sold or refinanced?`
    : mode === 'resolve'
      ? 'This contract shares a VIN or PPSR charge with the active contract(s) below. Mark the earlier one as paid off, sold or refinanced.'
      : 'A closed contract leaves the schedule totals and exports, and its VIN/PPSR is freed for another contract. It can be reopened.';

  return createPortal(
    <div className="fixed inset-0 flex items-end sm:items-center justify-center sm:p-4" style={{ zIndex: 'calc(var(--z-modal) + 1)' }}>
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={onCancel} />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="contract-closure-title"
        className="relative w-full max-w-[600px] max-h-[90vh] overflow-y-auto rounded-t-[10px] sm:rounded-[10px] bg-background border border-border p-6 shadow-xl"
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <div className="flex items-start gap-3">
          {mode !== 'close' && (
            <span aria-hidden className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--led-warning-tint)] text-[15px] font-bold text-[var(--led-warning)]">!</span>
          )}
          <div>
            <h3 id="contract-closure-title" className="text-[17px] font-semibold text-foreground">{heading}</h3>
            <p className="text-[13px] text-muted-foreground mt-1">{lead}</p>
          </div>
        </div>

        <div className="mt-4 space-y-3">
          {contracts.map((c) => {
            const a = answers[c.id];
            const href = holderHref(c);
            return (
              <div key={c.id} className="rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="text-[13px]">
                    <div className="font-semibold text-foreground">
                      {href && mode !== 'close' ? <Link to={href} target="_blank" className="hover:underline">{c.holder_name}</Link> : c.holder_name}
                      <span className="font-normal text-muted-foreground"> · {c.lender_name}</span>
                    </div>
                    <div className="text-muted-foreground mt-0.5">
                      {[c.contract_number && `Contract ${c.contract_number}`, c.settled_date && `Settled ${formatDate(c.settled_date)}`, money(c.amount)].filter(Boolean).join(' · ')}
                    </div>
                    {c.matched.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {c.matched.map((m) => (
                          <span key={m} className="rounded bg-[var(--led-warning-tint)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--led-warning)]">Same {m}</span>
                        ))}
                      </div>
                    )}
                  </div>
                  {mode !== 'close' && (
                    <label className="flex items-center gap-1.5 text-[12.5px] cursor-pointer">
                      <input type="checkbox" checked={a.mark} onChange={(e) => patch(c.id, { mark: e.target.checked })} className="h-3.5 w-3.5 accent-[var(--led-ink)]" />
                      Mark this contract
                    </label>
                  )}
                </div>
                {a.mark && (
                  <div className="mt-3">
                    <div className="inline-flex flex-wrap rounded-lg border border-border p-0.5" role="radiogroup" aria-label="Contract outcome">
                      {options.map((o) => (
                        <button
                          key={o.value}
                          type="button"
                          role="radio"
                          aria-checked={a.status === o.value}
                          onClick={() => patch(c.id, { status: o.value })}
                          className={`rounded-md px-2.5 py-1 text-[12px] font-medium ${a.status === o.value ? 'bg-[var(--led-ink)] text-[var(--led-surface)]' : 'text-muted-foreground hover:text-foreground'}`}
                        >
                          {o.label}
                        </button>
                      ))}
                    </div>
                    <div className="mt-2 max-w-[220px]">
                      <DatePicker
                        label="Date ended *"
                        value={a.ended_on}
                        max={todayIso()}
                        min={c.settled_date || undefined}
                        className="!h-9"
                        onChange={(v) => patch(c.id, { ended_on: v })}
                      />
                    </div>
                    <textarea
                      aria-label="Notes"
                      placeholder="Notes — e.g. refinanced with CBA, payout letter on file"
                      className="led-input mt-2 w-full min-h-[56px] resize-y text-sm"
                      maxLength={2000}
                      value={a.notes}
                      onChange={(e) => patch(c.id, { notes: e.target.value })}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>{mode === 'duplicate' ? 'Back to edit' : 'Cancel'}</Button>
          {mode === 'duplicate' && onKeepBoth && (
            <Button type="button" variant="secondary" onClick={onKeepBoth} disabled={busy}>Keep both active & save</Button>
          )}
          <Button type="button" onClick={confirm} loading={busy} disabled={!ready || busy}>
            {mode === 'duplicate' ? 'Mark & save' : mode === 'close' ? 'Close contract' : 'Mark contract'}
          </Button>
        </div>
        {!ready && marked.length > 0 && (
          <p className="mt-2 text-right text-[12px] text-muted-foreground">Choose paid off, sold or refinanced, and the date it ended, for each contract you're marking.</p>
        )}
      </div>
    </div>,
    document.body,
  );
}
