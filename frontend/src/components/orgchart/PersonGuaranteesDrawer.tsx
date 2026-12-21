import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { XMarkIcon } from '@heroicons/react/24/outline';
import api from '../../api/client';
import { getErrorMessage } from '../../lib/utils';
import type { GuaranteeExposure } from '../../types';
import { DEFAULT_FILTER, activeGuaranteed, filterGroups, money } from './format';
import { LoanLine } from './LoanLines';

/**
 * A short version of a person's guarantee chart, opened from a box on a loan's
 * structure chart: what else they guarantee, entity by entity.
 */
export default function PersonGuaranteesDrawer({ contactId, name, onClose }: { contactId: string; name: string; onClose: () => void }) {
  const [data, setData] = useState<GuaranteeExposure | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.get<GuaranteeExposure>(`/contacts/${contactId}/guarantee-exposure`)
      .then(({ data }) => { if (live) setData(data); })
      .catch((err) => { if (live) setError(getErrorMessage(err, 'Could not load their guarantees')); });
    return () => { live = false; };
  }, [contactId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const groups = data ? filterGroups(data.groups, DEFAULT_FILTER).filter((g) => g.loans.length) : [];

  return createPortal(
    <div className="fixed inset-0 flex justify-end" style={{ zIndex: 'var(--z-modal)' }}>
      <div className="absolute inset-0 bg-black/30" onClick={onClose} />
      <aside
        role="dialog"
        aria-label={`What ${name} guarantees`}
        className="relative flex h-full w-full max-w-[420px] flex-col border-l border-border bg-background shadow-xl"
        style={{ animation: 'fadeInUp 0.2s ease both' }}
      >
        <header className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Guarantees</p>
            <h2 className="text-[16px] font-semibold">{name}</h2>
            {data && (
              <p className="mt-0.5 text-[12.5px] text-muted-foreground">
                {money(data.totals.active_guaranteed)} active across {data.totals.active_guaranteed_count} loan{data.totals.active_guaranteed_count === 1 ? '' : 's'}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground">
            <XMarkIcon className="h-5 w-5" />
          </button>
        </header>
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {error && <p className="text-sm text-[var(--led-danger)]">{error}</p>}
          {!data && !error && <div className="h-24 rounded-xl shimmer" />}
          {data && groups.length === 0 && (
            <p className="text-sm text-muted-foreground">No active or in-progress guarantees on file.</p>
          )}
          {groups.map((g) => (
            <section key={g.key} className="rounded-xl border border-border p-3">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-[13.5px] font-semibold">{g.name}</h3>
                <span className="text-[12px] font-semibold tabular-nums">{money(activeGuaranteed(g.loans))}</span>
              </div>
              {g.links.length > 0 && <p className="text-[11.5px] text-muted-foreground">{g.links.join(' · ')}</p>}
              <div className="mt-1.5 space-y-1.5">
                {g.loans.map((l) => <LoanLine key={l.key} loan={l} />)}
              </div>
            </section>
          ))}
        </div>
        <footer className="border-t border-border px-5 py-3">
          <Link to={`/admin/contacts/${contactId}#guarantees`} className="text-[13px] font-semibold text-primary hover:underline">
            Open their full guarantee chart →
          </Link>
        </footer>
      </aside>
    </div>,
    document.body,
  );
}
