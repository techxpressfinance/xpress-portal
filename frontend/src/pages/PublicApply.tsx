import axios from 'axios';
import { useEffect, useState, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { getTenantSlug } from '../api/client';
import CompleteApplication from '../components/apply/CompleteApplication';
import { applicantKind } from '../lib/applicantName';
import { LOAN_TYPE_LABELS, parseSectionKeys } from '../lib/constants';
import { CheckCircleIcon, ExclamationTriangleIcon, InformationCircleIcon } from '@heroicons/react/24/outline';

/* A no-login link (/apply/:token) for the applicant or a director, guarantor
   or co-applicant: they fill in and sign their own profile — the same form
   the signed-in client uses (components/apply/CompleteApplication). The
   profile calls go through the shared API client, which carries the CSRF
   cookie this first request sets. */

const publicApi = axios.create({ baseURL: '/api' });
publicApi.interceptors.request.use((config) => {
  const slug = getTenantSlug();
  if (slug) config.headers['X-Tenant-Slug'] = slug;
  return config;
});

interface LinkInfo {
  id: string;
  applicant_first_name?: string | null;
  applicant_last_name?: string | null;
  loan_type: string;
  amount: number;
  is_director?: boolean;
  business_name?: string | null;
  applicant_type?: 'individual' | 'company' | null;
  /** Who is borrowing — the entity or the main applicant (not the director). */
  applicant_name?: string | null;
  client_sections?: string | null;
  role?: string | null;
  signed?: boolean;
}

const ROLE_LABEL: Record<string, string> = {
  director: 'a director', guarantor: 'a guarantor', co_applicant: 'a co-applicant', signatory: 'a signatory',
};

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-[100dvh] bg-[var(--led-bg,#f8fafc)]">
      <header className="border-b border-border bg-[var(--led-surface,#fff)] px-4 py-4">
        <div className="max-w-3xl mx-auto flex items-center gap-3">
          <img src="/xpress.png" alt="" className="h-8 object-contain" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
          <span className="text-lg font-bold">Xpress Finance</span>
        </div>
      </header>
      <div className="max-w-3xl mx-auto px-4 py-8">{children}</div>
    </div>
  );
}

function Notice({ tone, title, children }: { tone: 'ok' | 'info' | 'warn' | 'bad'; title: string; children: ReactNode }) {
  const Icon = tone === 'ok' ? CheckCircleIcon : tone === 'info' ? InformationCircleIcon : ExclamationTriangleIcon;
  const colour = { ok: 'text-[var(--led-success)]', info: 'text-[var(--led-info)]', warn: 'text-[var(--led-warning)]', bad: 'text-[var(--led-danger)]' }[tone];
  return (
    <div className="min-h-[100dvh] flex items-center justify-center bg-[var(--led-bg,#f8fafc)] p-4">
      <div className="max-w-md w-full text-center rounded-2xl border border-border bg-[var(--led-surface,#fff)] shadow-xl p-8">
        <Icon className={`h-10 w-10 mx-auto mb-4 ${colour}`} strokeWidth={1.75} />
        <h2 className="text-xl font-semibold mb-2">{title}</h2>
        <div className="text-sm text-muted-foreground">{children}</div>
      </div>
    </div>
  );
}

export default function PublicApply() {
  const { token } = useParams<{ token: string }>();
  const [info, setInfo] = useState<LinkInfo | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'not_found' | 'expired' | 'error' | 'signed'>('loading');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!token) return;
    let active = true;
    publicApi.get<LinkInfo>(`/public/apply/${token}`)
      .then(({ data }) => { if (active) { setInfo(data); setState('ready'); } })
      .catch((err) => {
        if (!active) return;
        const code = err.response?.status;
        // Network failures, 5xx and rate limits are retryable, not a dead link.
        setState(code === 404 ? 'not_found' : code === 410 ? 'expired' : 'error');
      });
    return () => { active = false; };
  }, [token, attempt]);

  if (state === 'loading') {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-[var(--led-accent,#334155)] border-t-transparent" />
      </div>
    );
  }
  if (state === 'error') {
    return (
      <Notice tone="warn" title="Connection problem">
        <p className="mb-5">We couldn&rsquo;t load your application. Your link is probably fine — check your connection and try again.</p>
        <button type="button" onClick={() => { setState('loading'); setAttempt((n) => n + 1); }} className="led-btn led-btn-primary">Try again</button>
      </Notice>
    );
  }
  if (state === 'not_found' || state === 'expired') {
    return (
      <Notice tone="bad" title={state === 'expired' ? 'Link expired' : 'Link not found'}>
        {state === 'expired'
          ? 'This link has expired. Please contact your broker for a new one.'
          : 'This link isn’t valid. Check you opened the full link from your email, or ask your broker for a new one.'}
      </Notice>
    );
  }
  if (state === 'signed') {
    return <Notice tone="ok" title="Signed and submitted">Thank you. Your broker has your details and will be in touch.</Notice>;
  }
  if (!info || !token) return null;
  if (info.signed) {
    return <Notice tone="info" title="Already signed">You&rsquo;ve already signed this application. Contact your broker if anything needs to change.</Notice>;
  }

  const kind = applicantKind({ applicant_type: info.applicant_type ?? null, business_name: info.business_name ?? null });
  const person = [info.applicant_first_name, info.applicant_last_name].filter(Boolean).join(' ');
  const applicantName = info.applicant_name || (kind.kind === 'entity' ? info.business_name : person) || 'Your application';
  const role = info.is_director ? (ROLE_LABEL[info.role || ''] ?? 'a party') : null;

  return (
    <Shell>
      <CompleteApplication
        base={`/public/apply/${token}/profile`}
        info={{
          applicantLabel: kind.kind === 'entity' ? `Entity applicant · ${kind.detail}` : `Individual applicant · ${kind.detail}`,
          applicantName,
          loanLabel: LOAN_TYPE_LABELS[info.loan_type] ?? info.loan_type,
          amount: info.amount ?? null,
          role,
          // The broker's chosen sections are for the applicant; a director fills in all of their own.
          sections: info.is_director ? null : parseSectionKeys(info.client_sections),
        }}
        onSigned={() => setState('signed')}
      />
    </Shell>
  );
}
