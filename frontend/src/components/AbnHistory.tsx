import { useEffect, useMemo, useState } from 'react';
import api from '../api/client';
import { durationSince, getErrorMessage } from '../lib/utils';
import type { AbnHistory as History, AbnHistoryResponse, AbrPeriod } from '../types';

/* The register's history of an entity's ABN, drawn as a timeline: one lane
   each for ABN status, GST, name and registered location across the life of
   the ABN, then the changes newest first. It sits beside the ABN details on
   the entity page, which owns the "Refresh from ABR" button — bump
   `refreshKey` after re-reading the register. */

const DAY = 86_400_000;
const toTime = (d: string) => Date.parse(`${d.slice(0, 10)}T00:00:00Z`);
const longDate = (d: string | null) =>
  d ? new Date(toTime(d)).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '?';
const span = (p: AbrPeriod) => `${longDate(p.from)} – ${p.to ? longDate(p.to) : 'today'}`;
const isActive = (s: string | null) => (s ?? '').toLowerCase() === 'active';
const place = (r: { state: string | null; postcode: string | null }) => [r.state, r.postcode].filter(Boolean).join(' ') || 'Unknown';
const chrono = <T extends AbrPeriod>(rows: T[]) => [...rows].sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''));

type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'neutral';

const DOT: Record<Tone, string> = {
  ok: 'bg-[var(--led-success)]',
  warn: 'bg-[var(--led-warning)]',
  bad: 'bg-[var(--led-danger)]',
  info: 'bg-[var(--led-info)]',
  neutral: 'bg-[var(--led-muted-2)]',
};

// ── Timeline ──────────────────────────────────────────────────────────

interface Segment { from: string | null; to: string | null; label: string; title: string; className: string }
interface Lane { key: string; label: string; segments: Segment[] }

function lanes(h: History): Lane[] {
  const individual = h.entity_type?.toLowerCase().includes('individual');
  const alternate = (i: number, a: string, b: string) => (i % 2 ? b : a);
  return [
    {
      key: 'status',
      label: 'ABN',
      segments: chrono(h.status_history).map((s) => ({
        from: s.from, to: s.to,
        label: s.status ?? '—',
        title: `${s.status ?? 'Unknown'} · ${span(s)}`,
        className: isActive(s.status)
          ? 'bg-[var(--led-success-tint)] text-[var(--led-success)] ring-1 ring-inset ring-[var(--led-success)]/30'
          : 'bg-[var(--led-danger-tint)] text-[var(--led-danger)] ring-1 ring-inset ring-[var(--led-danger)]/30',
      })),
    },
    {
      key: 'gst',
      label: 'GST',
      segments: chrono(h.gst_history).map((g) => ({
        from: g.from, to: g.to,
        label: 'Registered',
        title: `GST registered · ${span(g)}`,
        className: 'bg-[var(--led-info-tint)] text-[var(--led-info)] ring-1 ring-inset ring-[var(--led-info)]/30',
      })),
    },
    {
      key: 'name',
      label: individual ? 'Legal name' : 'Name',
      segments: chrono(h.name_history).map((n, i) => ({
        from: n.from, to: n.to,
        label: n.name,
        title: `${n.name} · ${span(n)}`,
        className: alternate(i, 'bg-[var(--led-accent-tint)] text-[var(--led-ink)]', 'bg-[var(--led-accent-tint-2)] text-[var(--led-ink)]'),
      })),
    },
    {
      key: 'location',
      label: 'Location',
      segments: chrono(h.address_history).map((a, i) => ({
        from: a.from, to: a.to,
        label: place(a),
        title: `${place(a)} · ${span(a)}`,
        className: alternate(i, 'bg-[var(--led-violet-tint)] text-[var(--led-violet)]', 'bg-[var(--led-neutral-tint)] text-[var(--led-ink-2)]'),
      })),
    },
  ];
}

function Timeline({ history }: { history: History }) {
  const rows = useMemo(() => lanes(history), [history]);
  const [today] = useState(() => Date.now());
  const starts = rows.flatMap((l) => l.segments.map((s) => s.from)).filter((d): d is string => !!d).map(toTime);
  const start = Math.min(...(starts.length ? starts : [today - 365 * DAY]));
  const total = Math.max(today - start, 30 * DAY);
  const pos = (d: string | null, fallback: number) => ((d ? toTime(d) : fallback) - start) / total * 100;

  // Year ticks — at most about six, on 1 January.
  const firstYear = new Date(start).getUTCFullYear() + 1;
  const lastYear = new Date(today).getUTCFullYear();
  const step = Math.max(1, Math.ceil((lastYear - firstYear + 1) / 6));
  const ticks: number[] = [];
  for (let y = firstYear; y <= lastYear; y += step) ticks.push(y);

  return (
    <div className="text-[11px]">
      <div className="space-y-1.5">
        {rows.map((lane) => (
          <div key={lane.key} className="grid grid-cols-[64px_1fr] items-center gap-2">
            <span className="truncate font-medium text-[var(--led-muted)]">{lane.label}</span>
            <div className="relative h-6 rounded-md border border-dashed border-[var(--led-line-strong)]">
              {lane.segments.length === 0 && (
                <span className="absolute inset-0 flex items-center px-2 text-[var(--led-muted-2)]">
                  {lane.key === 'gst' ? 'Never registered' : 'Nothing on the register'}
                </span>
              )}
              {lane.segments.map((s, i) => {
                const left = Math.max(0, pos(s.from, start));
                const width = Math.max(0.8, Math.min(100, pos(s.to, today)) - left);
                return (
                  <div
                    key={i}
                    title={s.title}
                    className={`absolute -inset-y-px flex items-center overflow-hidden rounded-md px-1.5 font-medium shadow-[inset_2px_0_0_var(--led-surface)] ${s.className}`}
                    style={{ left: `${left}%`, width: `${width}%` }}
                  >
                    <span className="truncate">{s.label}</span>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-1 grid grid-cols-[64px_1fr] gap-2">
        <span />
        <div className="relative h-4 tabular-nums text-[var(--led-muted-2)]">
          <span className="absolute left-0">{new Date(start).getUTCFullYear()}</span>
          {ticks.map((y) => {
            const x = pos(`${y}-01-01`, start);
            // Keep clear of the first and last labels.
            if (x < 8 || x > 88) return null;
            return <span key={y} className="absolute -translate-x-1/2" style={{ left: `${x}%` }}>{y}</span>;
          })}
          <span className="absolute right-0">Today</span>
        </div>
      </div>
    </div>
  );
}

// ── What changed ──────────────────────────────────────────────────────

interface Change { date: string; text: string; detail?: string; tone: Tone }

function changes(h: History): Change[] {
  const out: Change[] = [];
  const names = chrono(h.name_history);
  const firstName = names[0];

  chrono(h.status_history).forEach((s, i) => {
    if (!s.from) return;
    if (i === 0) {
      out.push({
        date: s.from,
        text: 'ABN registered',
        detail: firstName && firstName.from === s.from ? `as ${firstName.name}` : undefined,
        tone: 'ok',
      });
    } else {
      out.push(isActive(s.status)
        ? { date: s.from, text: 'ABN reactivated', tone: 'ok' }
        : { date: s.from, text: `ABN ${(s.status ?? 'cancelled').toLowerCase()}`, tone: 'bad' });
    }
  });

  chrono(h.gst_history).forEach((g, i) => {
    if (g.from) out.push({ date: g.from, text: i === 0 ? 'Registered for GST' : 'Registered for GST again', tone: 'info' });
    if (g.to) out.push({ date: g.to, text: 'GST registration ended', tone: 'warn' });
  });

  names.forEach((n, i) => {
    if (!n.from || (i === 0 && n.from === h.first_registered)) return;
    out.push({ date: n.from, text: i === 0 ? `Name ${n.name}` : `Name changed to ${n.name}`, detail: i > 0 ? `was ${names[i - 1].name}` : undefined, tone: 'neutral' });
  });

  chrono(h.address_history).forEach((a, i, all) => {
    if (!a.from) return;
    out.push(i === 0
      ? { date: a.from, text: `Located in ${place(a)}`, tone: 'neutral' }
      : { date: a.from, text: `Moved to ${place(a)}`, detail: `from ${place(all[i - 1])}`, tone: all[i - 1].state !== a.state ? 'warn' : 'neutral' });
  });

  chrono(h.business_names).forEach((b) => {
    if (b.from) out.push({ date: b.from, text: `Business name ${b.name} registered`, tone: 'neutral' });
    if (b.to) out.push({ date: b.to, text: `Business name ${b.name} cancelled`, tone: 'neutral' });
  });

  chrono(h.trading_names).forEach((t) => {
    if (t.from) out.push({ date: t.from, text: `Trading as ${t.name}`, tone: 'neutral' });
    if (t.to) out.push({ date: t.to, text: `Stopped trading as ${t.name}`, tone: 'neutral' });
  });

  return out.sort((a, b) => b.date.localeCompare(a.date));
}

function ChangeLog({ history }: { history: History }) {
  const all = useMemo(() => changes(history), [history]);
  const [expanded, setExpanded] = useState(false);
  const initial = 5;
  const shown = expanded ? all : all.slice(0, initial);
  if (!all.length) return <p className="text-[13px] text-[var(--led-muted)]">No changes on the register.</p>;
  return (
    <div>
      <ol className="relative">
        {shown.map((c, i) => (
          <li key={`${c.date}-${c.text}`} className="relative grid grid-cols-[92px_14px_1fr] gap-2 pb-3 last:pb-0">
            <span className="pt-px text-right text-[12px] tabular-nums text-[var(--led-muted)]">{longDate(c.date)}</span>
            <span className="relative flex justify-center">
              {i < shown.length - 1 && <span className="absolute top-3 bottom-[-12px] w-px bg-[var(--led-line)]" />}
              <span className={`relative mt-[5px] h-2 w-2 rounded-full ring-2 ring-[var(--led-surface)] ${DOT[c.tone]}`} />
            </span>
            <span className="min-w-0 text-[13px] leading-snug">
              <span className="font-medium text-[var(--led-ink)]">{c.text}</span>
              {c.detail && <span className="text-[var(--led-muted)]"> · {c.detail}</span>}
            </span>
          </li>
        ))}
      </ol>
      {all.length > initial && (
        <button type="button" className="mt-2 ml-[108px] text-[12px] font-medium text-primary hover:underline" onClick={() => setExpanded((v) => !v)}>
          {expanded ? 'Show fewer' : `Show all ${all.length} changes`}
        </button>
      )}
    </div>
  );
}

// ── Verdict ───────────────────────────────────────────────────────────

/** One line on what a lender asks first: how long the ABN has been held,
 *  whether it has been cancelled, and any break in GST. */
function verdict(h: History): { tone: 'ok' | 'warn'; text: string } {
  const statuses = chrono(h.status_history);
  const current = statuses.find((s) => !s.to);
  const breaks = statuses.filter((s) => !isActive(s.status)).length;
  const gst = chrono(h.gst_history);
  const held = durationSince(h.first_registered);
  const issues: string[] = [];
  if (current && !isActive(current.status)) issues.push(`ABN ${(current.status ?? 'not active').toLowerCase()} since ${longDate(current.from)}`);
  else if (breaks) issues.push(`ABN cancelled ${breaks === 1 ? 'once' : `${breaks} times`}, active again since ${longDate(current?.from ?? null)}`);
  if (gst.length > 1) issues.push('a gap in GST registration');
  if (gst.length && gst[gst.length - 1].to) issues.push(`GST ended ${longDate(gst[gst.length - 1].to)}`);
  if (issues.length) return { tone: 'warn', text: issues.join(' · ') };
  const gstNow = gst.find((g) => !g.to);
  return {
    tone: 'ok',
    text: `Active ${held ?? 'under a month'} with no breaks · ${gstNow ? `GST registered since ${longDate(gstNow.from)}` : 'never registered for GST'}`,
  };
}

// ── Panel ─────────────────────────────────────────────────────────────

export default function AbnHistory({ organizationId, abn, refreshKey = 0 }: { organizationId: string; abn: string | null; refreshKey?: number }) {
  const [data, setData] = useState<AbnHistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    if (!abn) return;
    let cancelled = false;
    setData(null);
    api.get<AbnHistoryResponse>(`/organizations/${organizationId}/abn-history`)
      .then(({ data }) => { if (!cancelled) { setData(data); setError(null); } })
      .catch((err) => { if (!cancelled) setError(getErrorMessage(err, 'Could not load the ABN history')); });
    return () => { cancelled = true; };
  }, [organizationId, abn, refreshKey]);

  const retry = async () => {
    setRetrying(true);
    try {
      const { data } = await api.get<AbnHistoryResponse>(`/organizations/${organizationId}/abn-history`, { params: { refresh: true } });
      setData(data);
      setError(null);
    } catch (err) {
      setError(getErrorMessage(err, 'Could not reach the register'));
    } finally {
      setRetrying(false);
    }
  };

  const h = data?.history ?? null;
  const v = h ? verdict(h) : null;
  const retryLink = (
    <button type="button" onClick={retry} disabled={retrying} className="font-medium text-primary hover:underline disabled:opacity-50">
      {retrying ? 'Trying…' : 'Try again'}
    </button>
  );

  return (
    <div className="space-y-4">
      {!data && !error && (
        <div className="space-y-1.5" aria-label="Loading the register's history">
          {[0, 1, 2, 3].map((i) => <div key={i} className="h-6 animate-pulse rounded-md bg-[var(--led-bg-2)]" />)}
        </div>
      )}
      {error && <p className="text-[13px] text-destructive">{error} · {retryLink}</p>}
      {data?.state === 'no_abn' && <p className="text-[13px] text-[var(--led-muted)]">No ABN on file.</p>}
      {data?.state === 'not_on_register' && <p className="text-[13px] text-[var(--led-muted)]">This ABN isn&rsquo;t on the register.</p>}
      {data?.state === 'unavailable' && (
        <p className="text-[13px] text-[var(--led-muted)]">
          {data.message || 'ABN Lookup could not be reached.'}{h ? ' Showing the history kept from the last check.' : ''} {retryLink}
        </p>
      )}

      {h && v && (
        <>
          <p className={`flex items-start gap-2 rounded-lg px-3 py-2 text-[12.5px] font-medium ${v.tone === 'ok' ? 'bg-[var(--led-success-tint)] text-[var(--led-success)]' : 'bg-[var(--led-warning-tint)] text-[var(--led-warning)]'}`}>
            <span className={`mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full ${v.tone === 'ok' ? 'bg-[var(--led-success)]' : 'bg-[var(--led-warning)]'}`} />
            {v.text}
          </p>
          <Timeline history={h} />
          <div>
            <h4 className="mb-2.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--led-muted)]">What changed</h4>
            <ChangeLog history={h} />
          </div>
          {(data?.checked_at || h.record_last_updated) && (
            <p className="text-[11.5px] text-[var(--led-muted-2)]">
              {h.record_last_updated ? `Register record last changed ${longDate(h.record_last_updated)}` : ''}
              {h.record_last_updated && data?.checked_at ? ' · ' : ''}
              {data?.checked_at ? `history checked ${longDate(data.checked_at)}` : ''}
            </p>
          )}
        </>
      )}
    </div>
  );
}
