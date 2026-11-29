import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/client';
import { useAuth } from '../hooks/useAuth';
import { VIN_LENGTH } from '../lib/vin';

export type VinRecordKind = 'application' | 'tax_invoice' | 'arrears' | 'commitment';

export interface VinMatch {
  kind: VinRecordKind;
  id: string;
  application_id: string | null;
  name: string;
  detail: string;
  href: string | null;
}

export interface VinCheckContext {
  /** The deal being worked on — its own records aren't "elsewhere". */
  applicationId?: string | null;
  /** The record being edited, left out of its own check. */
  excludeKind?: VinRecordKind;
  excludeId?: string | null;
}

/** The list of records a VIN is already on, as the desk sees it. */
export function VinMatchList({ vin, matches, className = '' }: { vin: string; matches: VinMatch[]; className?: string }) {
  return (
    <div role="alert" className={`rounded-lg border border-[var(--led-warning)]/40 bg-[var(--led-warning-tint)] px-3 py-2 text-[12.5px] ${className}`}>
      <p className="font-semibold text-[var(--led-warning)]">
        VIN {vin} is already on file {matches.length === 1 ? 'elsewhere' : `in ${matches.length} other places`}
      </p>
      <ul className="mt-1 space-y-0.5 text-[var(--led-ink-2)]">
        {matches.map((m) => (
          <li key={`${m.kind}:${m.id}`}>
            {m.href ? (
              <Link to={m.href} target="_blank" rel="noreferrer" className="font-medium text-foreground underline">{m.name}</Link>
            ) : (
              <span className="font-medium text-foreground">{m.name}</span>
            )}
            <span className="text-[var(--led-muted)]"> · {m.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Warns the desk, as a VIN is typed, when it is already on another
 * application, tax invoice, arrears record or commitment schedule line
 * (GET /vin-check). Staff only — a match names another borrower, so nothing
 * renders (and nothing is asked) for clients or referrers.
 */
export default function VinMatchWarning({ vin, context, className = 'mt-2' }: {
  vin: string;
  context?: VinCheckContext;
  className?: string;
}) {
  const { user } = useAuth();
  const staff = user?.role === 'admin' || user?.role === 'broker';
  const clean = vin.replace(/\s+/g, '').toUpperCase();
  const ready = staff && clean.length === VIN_LENGTH;
  const [result, setResult] = useState<{ vin: string; matches: VinMatch[] } | null>(null);
  const { applicationId, excludeKind, excludeId } = context ?? {};

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const t = window.setTimeout(() => {
      api.get<{ vin: string; matches: VinMatch[] }>('/vin-check', {
        params: {
          vin: clean,
          application_id: applicationId || undefined,
          exclude_kind: excludeId ? excludeKind : undefined,
          exclude_id: excludeId || undefined,
        },
      })
        .then(({ data }) => { if (!cancelled) setResult(data); })
        .catch(() => { if (!cancelled) setResult(null); });
    }, 350);
    return () => { cancelled = true; window.clearTimeout(t); };
  }, [ready, clean, applicationId, excludeKind, excludeId]);

  // Only the answer for the VIN now in the box counts.
  if (!ready || !result || result.vin !== clean || !result.matches.length) return null;
  return <VinMatchList vin={clean} matches={result.matches} className={className} />;
}
