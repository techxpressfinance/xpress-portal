import { Link } from 'react-router-dom';
import { isOpenQuestion } from '../../lib/notesHistory';
import { formatDateTime } from '../../lib/utils';
import type { ApplicantLenderQa, SharedLoanNote } from '../../types';

/** Who asked and answered, and when. */
function QaStamp({ note }: { note: SharedLoanNote }) {
  return (
    <p className="mt-1.5 text-[11px] text-muted-foreground">
      Added by {note.author_name || 'Staff'} {formatDateTime(note.created_at)}
      {note.answered_at && ` · answered by ${note.answered_by_name || 'Staff'} ${formatDateTime(note.answered_at)}`}
    </p>
  );
}

/** Lender questions from other applications that apply to this applicant:
 *  marked for them, or shared from a related entity. Changed on their own loan. */
export default function ApplicantQa({ data }: { data: ApplicantLenderQa }) {
  if (!data.applicant || !data.notes.length) return null;
  return (
    <details open className="rounded-2xl border border-primary/20 bg-primary/5 p-3.5">
      <summary className="cursor-pointer text-[13px] font-semibold text-foreground">
        About {data.applicant.name}, from other applications ({data.notes.length})
      </summary>
      <ul className="mt-2 divide-y divide-border/50">
        {data.notes.map((n) => (
          <li key={n.id} className="py-2.5 text-[14px] text-foreground last:pb-0">
            <p className="text-[12px] text-muted-foreground">
              <Link to={`/admin/applications/${n.loan.id}`} className="font-semibold text-primary hover:underline">{n.loan.ref}</Link>
              {!n.same_applicant && ` · shared from ${n.loan.name || 'a related applicant'}`}
              {n.lender_name && ` · ${n.lender_name}`}
            </p>
            <p className="mt-1 whitespace-pre-wrap"><span className="font-semibold">Q:</span> {n.content}</p>
            {isOpenQuestion(n)
              ? <p className="mt-1 text-[13px] font-medium text-amber-700 dark:text-amber-400">Awaiting our answer</p>
              : <p className="mt-1 whitespace-pre-wrap"><span className="font-semibold">A:</span> {n.answer}</p>}
            <QaStamp note={n} />
          </li>
        ))}
      </ul>
    </details>
  );
}
