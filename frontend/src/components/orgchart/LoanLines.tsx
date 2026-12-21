import { Link } from 'react-router-dom';
import { formatDate } from '../../lib/utils';
import type { ExposureLoan } from '../../types';
import { money } from './format';

const BUCKET_TONE: Record<ExposureLoan['bucket'], string> = {
  active: 'bg-[var(--led-success-tint)] text-[var(--led-success)]',
  pipeline: 'bg-[var(--led-info-tint)] text-[var(--led-info)]',
  closed: 'bg-[var(--led-neutral-tint)] text-[var(--led-muted)]',
};

/**
 * One guaranteed (or party) loan: lender and amount, start → expiry, where it
 * stands, and how the person stands on it. Ours link to the application.
 */
export function LoanLine({ loan, showBorrower = false }: { loan: ExposureLoan; showBorrower?: boolean }) {
  const lender = loan.lender_name || (loan.bucket === 'pipeline' ? 'Lender not chosen' : 'Lender not recorded');
  return (
    <div className={`border-t border-[var(--led-line)] pt-1.5 text-[11.5px] leading-snug ${loan.guaranteed ? '' : 'opacity-75'}`}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate font-semibold text-foreground" title={lender}>
          {loan.application_id ? (
            <Link to={`/admin/applications/${loan.application_id}`} className="hover:text-[var(--led-info)] hover:underline">{lender}</Link>
          ) : lender}
        </span>
        <span className="shrink-0 font-semibold tabular-nums">{money(loan.amount)}</span>
      </div>
      {showBorrower && <div className="truncate text-[var(--led-muted)]">For {loan.borrower_name}</div>}
      <div className="flex items-center justify-between gap-2 text-[var(--led-muted)]">
        <span className="tabular-nums">
          {loan.start_date ? formatDate(loan.start_date) : 'Not started'}
          {' → '}
          {loan.closure ? `${loan.closure.toLowerCase()} ${loan.closed_on ? formatDate(loan.closed_on) : '— date not set'}` : loan.end_date ? formatDate(loan.end_date) : loan.bucket === 'active' ? <span className="font-semibold text-[var(--led-warning)]">no expiry</span> : '—'}
        </span>
        <span className={`shrink-0 rounded px-1 py-px text-[10px] font-semibold ${BUCKET_TONE[loan.bucket]}`}>{loan.status_label}</span>
      </div>
      <div className="truncate text-[var(--led-muted)]" title={loan.capacity}>
        {loan.capacity}{loan.ours ? '' : ' · held elsewhere'}
      </div>
    </div>
  );
}
