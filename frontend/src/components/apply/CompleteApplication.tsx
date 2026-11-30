import { useEffect, useState, type ReactNode } from 'react';
import api from '../../api/client';
import { useToast } from '../Toast';
import { Button, Card, Input } from '../ui';
import { getErrorMessage } from '../../lib/utils';
import { historyStatus } from '../../lib/addressHistory';
import { expensesTotal } from '../../lib/expenses';
import { APPLICATION_SECTIONS } from '../../lib/constants';
import { StatusChip } from '../profile/ProfileUi';
import { PersonAddressPanel, PersonEmploymentPanel } from '../profile/PersonHistory';
import {
  ExpensesPanel, IncomePanel, LandlordPanel, PersonAccountantPanel, PersonalDetailsPanel, ReferencesPanel,
} from '../profile/PersonDetails';
import FinancialPositionSection from '../profile/FinancialPositionSection';
import { ProfileVoiceContext } from '../../lib/profileVoice';
import type { ContactProfile } from '../../types';

/* The applicant's (or a director's) form: their own profile, section by
   section. The sections the broker asked for come first; everything else
   follows for them to check, since they sign for all of it. Used by the
   signed-in client (/applications/:id/complete) and by no-login links
   (/apply/:token) — only the API base differs. */

type GroupKey = 'personal' | 'employment' | 'expenses' | 'financial_position' | 'references';
const GROUPS: GroupKey[] = ['personal', 'employment', 'expenses', 'financial_position', 'references'];
const GROUP_TITLE: Record<GroupKey, string> = Object.fromEntries(
  APPLICATION_SECTIONS.filter((s) => (GROUPS as string[]).includes(s.key)).map((s) => [s.key, s.label]),
) as Record<GroupKey, string>;
const GROUP_HINT: Record<GroupKey, string> = {
  personal: 'Your details, and every address you have lived at in the last three years.',
  employment: 'Your jobs over the last three years, and your income after tax each month.',
  expenses: 'What you spend each month, by category.',
  financial_position: 'What you own and what you owe — homes, cars, savings, cards and loans.',
  references: 'Two people who know you and don’t live with you, and your accountant if you have one.',
};

function groupDone(key: GroupKey, p: ContactProfile): boolean {
  switch (key) {
    case 'personal': {
      const s = historyStatus(p.addresses, null, p.address_history_note);
      return !!p.basics.date_of_birth && !!p.basics.phone && (s.complete || s.closedByNote);
    }
    case 'employment': {
      const s = historyStatus(p.employments, null, p.employment_history_note);
      const income = [p.income.payg_net, p.income.business_net, p.income.other_net].some((v) => v != null);
      return (s.complete || s.closedByNote) && income;
    }
    case 'expenses': return expensesTotal(p.expenses.amounts) > 0;
    case 'financial_position': return p.financial_position.items.length > 0 || !!p.financial_position.notes;
    case 'references': return p.references.items.filter((r) => r.name.trim()).length >= 2;
  }
}

export interface CompleteInfo {
  /** "Entity applicant · Company" / "Individual applicant · Consumer". */
  applicantLabel: string;
  applicantName: string;
  loanLabel: string;
  amount: number | null;
  /** "director", "guarantor"… for a party; null for the applicant. */
  role: string | null;
  /** The broker's chosen sections; null = all of them. */
  sections: Set<string> | null;
}

export default function CompleteApplication({ base, info, extra, onSigned }: {
  base: string;
  info: CompleteInfo;
  /** Extra cards for the "check the rest" list (loan details, documents…). */
  extra?: ReactNode;
  onSigned: () => void;
}) {
  const { toast } = useToast();
  const [profile, setProfile] = useState<ContactProfile | null>(null);
  const [failed, setFailed] = useState(false);
  const [declined, setDeclined] = useState<boolean | null>(null);
  const [changes, setChanges] = useState<boolean | null>(null);
  const [agree, setAgree] = useState(false);
  const [signature, setSignature] = useState('');
  const [signing, setSigning] = useState(false);

  useEffect(() => {
    let active = true;
    api.get<ContactProfile>(`${base}/profile`)
      .then(({ data }) => { if (active) setProfile(data); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [base]);

  if (failed) return <Card><p className="text-sm text-muted-foreground">We couldn&rsquo;t load your details. Refresh the page, or contact your broker.</p></Card>;
  if (!profile) return <Card><p className="text-sm text-muted-foreground">Loading your details…</p></Card>;

  const asked = GROUPS.filter((g) => !info.sections || info.sections.has(g));
  const rest = GROUPS.filter((g) => !asked.includes(g));
  const doneCount = asked.filter((g) => groupDone(g, profile)).length;
  const name = [profile.basics.first_name, profile.basics.last_name].filter(Boolean).join(' ');
  const current = profile.addresses.find((a) => !a.to_month);
  const currentAddress = current
    ? [current.address, [current.suburb, current.state, current.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ')
    : null;

  const panels = (key: GroupKey): ReactNode => {
    const common = { base, profile, onSaved: setProfile };
    switch (key) {
      case 'personal':
        return (
          <div className="divide-y divide-border">
            <PersonalDetailsPanel {...common} />
            <PersonAddressPanel {...common} legacyAddress={null} />
            {profile.residential_status === 'renting' && <LandlordPanel {...common} currentAddress={currentAddress} />}
          </div>
        );
      case 'employment':
        return <div className="divide-y divide-border"><PersonEmploymentPanel {...common} /><IncomePanel {...common} /></div>;
      case 'expenses':
        return <ExpensesPanel {...common} />;
      case 'financial_position':
        return <div className="p-4"><FinancialPositionSection {...common} personName={name} /></div>;
      case 'references':
        return <div className="divide-y divide-border"><ReferencesPanel {...common} /><PersonAccountantPanel {...common} /></div>;
    }
  };

  const groupCard = (key: GroupKey, n?: number) => {
    const done = groupDone(key, profile);
    return (
      <Card key={key} padding="none" className="overflow-hidden">
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h3 className="text-[15px] font-semibold">{n != null && <span className="text-muted-foreground mr-1.5">{n}.</span>}{GROUP_TITLE[key]}</h3>
            <p className="text-[13px] text-muted-foreground mt-0.5">{GROUP_HINT[key]}</p>
          </div>
          {done ? <StatusChip tone="ok">Done</StatusChip> : <StatusChip tone="warn">To do</StatusChip>}
        </div>
        {panels(key)}
      </Card>
    );
  };

  const sign = async () => {
    if (declined === null || changes === null) { toast('Please answer both questions', 'error'); return; }
    if (!agree) { toast('Please confirm the declaration', 'error'); return; }
    if (signature.trim().length < 2) { toast('Type your full name to sign', 'error'); return; }
    setSigning(true);
    try {
      await api.post(`${base}/sign`, {
        signature_name: signature.trim(), agree, previously_declined: declined, change_of_circumstances: changes,
      });
      onSigned();
    } catch (err) {
      toast(getErrorMessage(err, 'Could not submit'), 'error');
    } finally {
      setSigning(false);
    }
  };

  const yesNo = (value: boolean | null, set: (v: boolean) => void) => (
    <div className="inline-flex rounded-xl bg-secondary/60 p-1" role="radiogroup">
      {[true, false].map((v) => (
        <button
          key={String(v)}
          type="button"
          role="radio"
          aria-checked={value === v}
          onClick={() => set(v)}
          className={`rounded-lg px-3 py-1 text-[13px] font-medium ${value === v ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
        >
          {v ? 'Yes' : 'No'}
        </button>
      ))}
    </div>
  );

  return (
    <ProfileVoiceContext.Provider value="self">
    <div className="space-y-6">
      <Card>
        <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--led-muted)]">{info.applicantLabel}</p>
        <h1 className="mt-1 text-[22px] font-semibold tracking-[-0.02em]">{info.applicantName}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {info.loanLabel}{info.amount != null ? ` · $${Number(info.amount).toLocaleString('en-AU')}` : ''}
          {info.role && <> · you&rsquo;re on this application as <strong className="text-foreground">{info.role}</strong></>}
        </p>
        <div className="mt-4 flex items-center gap-3">
          <div className="h-1.5 flex-1 rounded-full bg-secondary overflow-hidden">
            <div className="h-full rounded-full bg-[var(--led-success)] transition-all" style={{ width: `${asked.length ? (doneCount / asked.length) * 100 : 100}%` }} />
          </div>
          <span className="text-[13px] text-muted-foreground tabular-nums">{doneCount} of {asked.length} done</span>
        </div>
        <p className="mt-3 text-[13px] text-muted-foreground">
          Your answers save as you go. Anything you can&rsquo;t answer, leave it — your broker can help. Then check the rest and sign at the bottom.
        </p>
      </Card>

      {asked.length > 0 && (
        <section className="space-y-4">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.12em] text-[var(--led-muted)]">What we need from you</h2>
          {asked.map((g, i) => groupCard(g, i + 1))}
        </section>
      )}

      {(rest.length > 0 || extra) && (
        <section className="space-y-3">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.12em] text-[var(--led-muted)]">Check the rest</h2>
          <p className="text-[13px] text-muted-foreground -mt-1">Already filled in by your broker. Open any section to check it — you can change it if something&rsquo;s wrong.</p>
          {extra}
          {rest.map((g) => (
            <details key={g} className="group rounded-2xl border border-border bg-[var(--led-surface)]">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5">
                <span className="text-[14px] font-medium">{GROUP_TITLE[g]}</span>
                <span className="flex items-center gap-3">
                  {groupDone(g, profile) ? <StatusChip tone="ok">Filled in</StatusChip> : <StatusChip tone="muted">Incomplete</StatusChip>}
                  <span className="text-[12px] text-primary group-open:hidden">Check</span>
                  <span className="text-[12px] text-primary hidden group-open:inline">Close</span>
                </span>
              </summary>
              <div className="border-t border-border">{panels(g)}</div>
            </details>
          ))}
        </section>
      )}

      <Card>
        <h2 className="text-[15px] font-semibold">Declaration and signature</h2>
        <div className="mt-4 space-y-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>Have you ever been declined for credit, or been bankrupt?</span>
            {yesNo(declined, setDeclined)}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>Do you expect any change in your circumstances that would make repayments harder?</span>
            {yesNo(changes, setChanges)}
          </div>
        </div>
        <label className="mt-5 flex items-start gap-2.5 text-[13px] cursor-pointer">
          <input type="checkbox" className="mt-0.5 h-4 w-4 accent-primary" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
          <span>
            I declare the information in this application, including everything above that my broker filled in, is true and complete.
            I authorise my broker and the lenders they approach to check it, including by obtaining my credit report.
          </span>
        </label>
        <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto] items-end">
          <Input label="Type your full name to sign" placeholder={name} value={signature} onChange={(e) => setSignature(e.target.value)} />
          <Button size="md" loading={signing} onClick={sign}>Sign and submit</Button>
        </div>
        {doneCount < asked.length && (
          <p className="mt-3 text-[12px] text-[var(--led-warning)]">
            {asked.length - doneCount} section{asked.length - doneCount === 1 ? '' : 's'} still marked “to do” — you can still submit, and your broker will follow up.
          </p>
        )}
      </Card>
    </div>
    </ProfileVoiceContext.Provider>
  );
}
