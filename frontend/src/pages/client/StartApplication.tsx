import { useEffect, useState } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import api from '../../api/client';
import { useToast } from '../../components/Toast';
import { Breadcrumbs, Button, Card, DetailSkeleton, Input } from '../../components/ui';
import { LOAN_CATEGORIES, categoryForSubType, isBusinessSubType, isConsumerSubType, subTypeToLoanType } from '../../lib/constants';
import { getErrorMessage } from '../../lib/utils';
import type { LoanApplication, LoanCategory } from '../../types';

/* A client starting an application, or changing the loan on their draft
   (/applications/:id/loan). Only the loan is asked here — their personal and
   financial details are their profile, filled in on the next page
   (Complete & sign) and reused for any later loan. */

const num = (s: string) => { const n = parseFloat(s.replace(/[$,\s]/g, '')); return Number.isFinite(n) && n >= 0 ? n : 0; };

function subTypeOf(app: LoanApplication): string {
  try {
    const d = JSON.parse(app.lend_extra_data || '{}').loan_type_details || {};
    return d.consumer_loan_type?.type || d.commercial_loan_type?.type || '';
  } catch {
    return '';
  }
}

export default function StartApplication() {
  const { id } = useParams<{ id?: string }>();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [existing, setExisting] = useState<LoanApplication | null>(null);
  const [loading, setLoading] = useState(!!id);

  const [category, setCategory] = useState<LoanCategory>(LOAN_CATEGORIES[0].value);
  const [subType, setSubType] = useState('');
  const [price, setPrice] = useState('');
  const [deposit, setDeposit] = useState('');
  const [tradeIn, setTradeIn] = useState('');
  const [asset, setAsset] = useState('');
  const [business, setBusiness] = useState({ name: '', abn: '' });
  const [saving, setSaving] = useState(false);
  const financed = Math.max(num(price) - num(deposit) - num(tradeIn), 0);
  const types = LOAN_CATEGORIES.find((c) => c.value === category)?.types ?? [];

  useEffect(() => {
    if (!id) return;
    let active = true;
    api.get<LoanApplication>(`/applications/${id}`)
      .then(({ data }) => {
        if (!active) return;
        setExisting(data);
        const sub = subTypeOf(data);
        if (sub) { setCategory(categoryForSubType(sub) as LoanCategory); setSubType(sub); }
        setPrice(String(data.amount ?? ''));
        setBusiness({ name: data.business_name ?? '', abn: data.business_abn ?? '' });
      })
      .catch(() => toast('Could not load the application', 'error'))
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, toast]);

  // Links in emails sent before this page existed.
  const completeId = params.get('completeId');
  if (completeId) return <Navigate to={`/applications/${completeId}/complete`} replace />;
  if (loading) return <DetailSkeleton blocks={2} />;

  const save = async () => {
    if (!subType) { toast('Choose the type of loan', 'error'); return; }
    if (financed <= 0) { toast('Enter how much you need', 'error'); return; }
    setSaving(true);
    try {
      const label = types.find((t) => t.value === subType)?.label;
      const key = isConsumerSubType(subType) ? 'consumer_loan_type' : 'commercial_loan_type';
      // Keep anything else the application already records alongside the loan type.
      let extra: Record<string, unknown> = {};
      try { extra = existing?.lend_extra_data ? JSON.parse(existing.lend_extra_data) : {}; } catch { extra = {}; }
      const details = { ...((extra.loan_type_details as Record<string, unknown>) || {}) };
      delete details.consumer_loan_type;
      delete details.commercial_loan_type;
      const funding = [
        asset.trim() && `Asset / purpose: ${asset.trim()}`,
        num(deposit) > 0 && `Deposit: $${num(deposit).toLocaleString('en-AU')}`,
        num(tradeIn) > 0 && `Trade-in: $${num(tradeIn).toLocaleString('en-AU')}`,
      ].filter(Boolean).join('\n');
      const body = {
        loan_type: subTypeToLoanType(subType),
        amount: financed,
        lend_extra_data: JSON.stringify({ ...extra, loan_type_details: { ...details, [key]: { type: subType, label } } }),
        ...(isBusinessSubType(subType) ? { business_name: business.name.trim() || null, business_abn: business.abn.trim() || null } : {}),
        ...(funding ? { notes: existing?.notes ? `${existing.notes}\n${funding}` : funding } : {}),
      };
      if (existing) {
        await api.patch(`/applications/${existing.id}`, body);
        toast('Loan details saved', 'success');
        navigate(`/applications/${existing.id}`);
      } else {
        const { data } = await api.post<LoanApplication>('/applications', body);
        navigate(`/applications/${data.id}/complete`);
      }
    } catch (err) {
      toast(getErrorMessage(err, 'Could not save'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <Breadcrumbs items={[{ label: 'Applications', href: '/applications' }, { label: existing ? 'Loan details' : 'New application' }]} />
      <div>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em]">{existing ? 'Your loan' : 'What would you like to borrow for?'}</h1>
        <p className="text-sm text-muted-foreground mt-1">
          {existing
            ? 'Change the type of loan or the amount.'
            : 'Tell us about the loan first. Next you’ll fill in your details — they’re saved to your profile, so a later application starts already filled in.'}
        </p>
      </div>
      <Card>
        <div className="inline-flex rounded-xl bg-secondary/60 p-1" role="radiogroup">
          {LOAN_CATEGORIES.map((c) => (
            <button key={c.value} type="button" role="radio" aria-checked={category === c.value} onClick={() => { setCategory(c.value); setSubType(''); }}
              className={`rounded-lg px-3 py-1.5 text-[13px] font-medium ${category === c.value ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
              {c.label}
            </button>
          ))}
        </div>
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          {types.map((t) => (
            <button key={t.value} type="button" onClick={() => setSubType(t.value)}
              className={`rounded-xl border px-3 py-2.5 text-left text-[13px] transition-colors ${subType === t.value ? 'border-[var(--led-accent)] bg-[var(--led-accent-tint)]' : 'border-border hover:border-[var(--led-line-strong)]'}`}>
              <div className="font-medium">{t.short}</div>
              <div className="text-[12px] text-muted-foreground">{t.description}</div>
            </button>
          ))}
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <Input label="Price or amount needed" inputMode="decimal" placeholder="0" value={price} onChange={(e) => setPrice(e.target.value)} />
          <Input label="Deposit" inputMode="decimal" placeholder="0" value={deposit} onChange={(e) => setDeposit(e.target.value)} />
          <Input label="Trade-in" inputMode="decimal" placeholder="0" value={tradeIn} onChange={(e) => setTradeIn(e.target.value)} />
        </div>
        <p className="mt-2 text-[13px]">Amount to borrow: <strong className="tabular-nums">${financed.toLocaleString('en-AU')}</strong></p>
        <div className="mt-4">
          <Input label="What it's for" placeholder="e.g. 2022 Toyota HiLux, or a home renovation" value={asset} onChange={(e) => setAsset(e.target.value)} />
        </div>
        {subType && isBusinessSubType(subType) && (
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <Input label="Business name" value={business.name} onChange={(e) => setBusiness((b) => ({ ...b, name: e.target.value }))} />
            <Input label="ABN" value={business.abn} onChange={(e) => setBusiness((b) => ({ ...b, abn: e.target.value }))} />
          </div>
        )}
      </Card>
      <div className="flex justify-end gap-3 pb-8">
        <Button variant="secondary" size="md" onClick={() => navigate(existing ? `/applications/${existing.id}` : '/applications')} disabled={saving}>Cancel</Button>
        <Button size="md" loading={saving} onClick={save}>{existing ? 'Save' : 'Continue to your details'}</Button>
      </div>
    </div>
  );
}
