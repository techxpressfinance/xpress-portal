import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api/client';
import { Card } from '../ui';
import { formatDateTime } from '../../lib/utils';
import { NOTE_TABS, isOpenQuestion } from '../../lib/notesHistory';
import { STATUS_LABEL } from '../../lib/constants';
import type { NoteCategory, SharedLoanNote } from '../../types';

const LABEL = Object.fromEntries(NOTE_TABS.map((t) => [t.category, t.label])) as Record<NoteCategory, string>;

/**
 * Loan notes the team has shared onto this contact or entity — e.g. a note on
 * a trust's loan shared with its trustee company or a beneficiary. Staff-only.
 * Renders nothing until something has been shared.
 */
export default function SharedLoanNotes({ subjectType, subjectId }: { subjectType: 'contact' | 'organization'; subjectId: string }) {
  const [data, setData] = useState<{ notes: SharedLoanNote[] } | null>(null);
  const [category, setCategory] = useState<NoteCategory | ''>('');

  useEffect(() => {
    let live = true;
    api.get<{ notes: SharedLoanNote[] }>(`/notes-history/${subjectType}/${subjectId}/shared-notes`)
      .then(({ data }) => { if (live) setData(data); })
      .catch(() => { if (live) setData({ notes: [] }); });
    return () => { live = false; };
  }, [subjectType, subjectId]);

  const counts = useMemo(() => {
    const out: Partial<Record<NoteCategory, number>> = {};
    for (const n of data?.notes ?? []) out[n.category] = (out[n.category] ?? 0) + 1;
    return out;
  }, [data]);

  if (!data || data.notes.length === 0) return null;
  const shown = data.notes.filter((n) => !category || n.category === category);
  const kinds = NOTE_TABS.filter((t) => counts[t.category]);

  return (
    <Card>
      <div className="mb-3">
        <h3 className="text-lg font-semibold">
          Shared loan notes<span className="ml-2 text-sm font-normal text-muted-foreground">({data.notes.length})</span>
        </h3>
        <p className="mt-0.5 text-[12px] text-muted-foreground">
          Notes from related loans the team has shared onto this {subjectType === 'contact' ? 'person' : 'entity'}. For the team only.
        </p>
      </div>
      {kinds.length > 1 && (
        <div className="mb-3 flex flex-wrap gap-1">
          {[{ category: '' as const, label: 'All' }, ...kinds].map((k) => (
            <button
              key={k.category || 'all'}
              type="button"
              onClick={() => setCategory(k.category)}
              className={`rounded-full px-2.5 py-0.5 text-[12px] font-medium transition-colors ${category === k.category ? 'bg-primary/10 text-primary ring-1 ring-current' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {k.label}{k.category ? ` (${counts[k.category]})` : ''}
            </button>
          ))}
        </div>
      )}
      <ul className="space-y-3">
        {shown.map((n) => (
          <li key={n.id} className="rounded-xl border border-border bg-secondary/20 p-3">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted-foreground">
              <Link to={`/admin/applications/${n.loan.id}`} className="font-semibold text-primary hover:underline">{n.loan.ref}</Link>
              {n.loan.name && <span className="text-foreground">{n.loan.name}</span>}
              <span>· {STATUS_LABEL[n.loan.status] ?? n.loan.status}</span>
              <span className="rounded-md bg-secondary px-1.5 py-0.5 text-[11px] font-semibold">{LABEL[n.category] ?? n.category}</span>
              {n.category === 'lender_qa' && (
                <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${isOpenQuestion(n) ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400' : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'}`}>
                  {isOpenQuestion(n) ? 'Awaiting answer' : 'Answered'}
                </span>
              )}
              {n.relationship && <span className="ml-auto">{n.relationship.startsWith('In common') ? n.relationship : `As ${n.relationship}`}</span>}
            </div>
            {n.category === 'lender_qa' ? (
              <div className="mt-2 space-y-1.5 text-[14px] text-foreground">
                <p className="whitespace-pre-wrap"><span className="font-semibold">{n.lender_name || 'Lender'} asked:</span> {n.content}</p>
                {n.answer && <p className="whitespace-pre-wrap"><span className="font-semibold">Our answer:</span> {n.answer}</p>}
              </div>
            ) : (
              <p className="mt-2 whitespace-pre-wrap text-[14px] text-foreground">{n.content}</p>
            )}
            <p className="mt-2 text-[11px] text-muted-foreground">
              {n.author_name || 'Staff'} · {formatDateTime(n.created_at)}
              {n.answered_at && ` · answered by ${n.answered_by_name || 'Staff'} ${formatDateTime(n.answered_at)}`}
              {n.shared_by_name && ` · shared by ${n.shared_by_name} ${formatDateTime(n.shared_at)}`}
            </p>
          </li>
        ))}
      </ul>
    </Card>
  );
}
