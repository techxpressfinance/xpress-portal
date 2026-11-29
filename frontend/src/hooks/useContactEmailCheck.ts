import { useEffect, useState } from 'react';
import api from '../api/client';

export interface EmailOwner { id: string; name: string }

const looksLikeEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

/**
 * Whether the email typed into a contact form already belongs to another
 * contact (GET /contacts/email-check) — one email, one client. ``excludeId``
 * is the contact being edited. Returns the owner, or null when the email is
 * free, blank or not yet a whole address.
 */
export function useContactEmailCheck(email: string, excludeId?: string): EmailOwner | null {
  const clean = email.trim().toLowerCase();
  const [result, setResult] = useState<{ email: string; owner: EmailOwner | null } | null>(null);

  useEffect(() => {
    if (!looksLikeEmail(clean)) return;
    let cancelled = false;
    const t = window.setTimeout(() => {
      api.get<{ taken: boolean; contact: EmailOwner | null }>('/contacts/email-check', {
        params: { email: clean, exclude_id: excludeId || undefined },
      })
        .then(({ data }) => { if (!cancelled) setResult({ email: clean, owner: data.contact }); })
        .catch(() => { if (!cancelled) setResult(null); });
    }, 300);
    return () => { cancelled = true; window.clearTimeout(t); };
  }, [clean, excludeId]);

  return looksLikeEmail(clean) && result?.email === clean ? result.owner : null;
}

/** The 409 the server sends for a taken email (a race the check missed). */
export function duplicateEmailOwner(err: unknown): EmailOwner | null {
  const detail = (err as { response?: { status?: number; data?: { detail?: { code?: string; contact?: EmailOwner } } } })
    .response?.data?.detail;
  return detail && typeof detail === 'object' && detail.code === 'duplicate_email' && detail.contact ? detail.contact : null;
}
