import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { BuildingOffice2Icon, UserIcon } from '@heroicons/react/24/outline';
import api from '../../api/client';
import { useToast } from '../Toast';
import { Button } from '../ui';
import { getErrorMessage } from '../../lib/utils';
import type { ApplicationNote, NoteShareGroup, NoteShareTarget } from '../../types';

const GROUPS: { key: NoteShareGroup; label: string }[] = [
  { key: 'borrower', label: 'Borrower' },
  { key: 'trust', label: 'Trust structure' },
  { key: 'guarantors', label: 'Guarantors' },
  { key: 'individuals', label: 'Individuals' },
  // Lender Q&A only
  { key: 'related', label: 'Related entities' },
  { key: 'people', label: 'Their directors and guarantors' },
];

const keyOf = (t: { type: string; id: string }) => `${t.type}:${t.id}`;

/**
 * Share one loan note onto the contacts and entities related to the loan: the
 * borrower, a trust's trustee company, beneficiaries and other parties,
 * guaranteeing companies and the individuals on the deal. A shared note stays
 * staff-only; it shows on each record's page and in its notes history. A
 * lender's question goes only where there is a director or guarantor in common,
 * and shows on that entity's applications too.
 */
export default function ShareNoteDialog({ applicationId, note, onSaved, onClose }: {
  applicationId: string;
  note: ApplicationNote;
  onSaved: (note: ApplicationNote) => void;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [targets, setTargets] = useState<NoteShareTarget[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set((note.shared_with ?? []).map(keyOf)));
  const [saving, setSaving] = useState(false);
  const isQa = note.category === 'lender_qa';

  useEffect(() => {
    let live = true;
    api.get<NoteShareTarget[]>(`/applications/${applicationId}/notes/share-targets`, { params: isQa ? { category: 'lender_qa' } : undefined })
      .then(({ data }) => { if (live) setTargets(data); })
      .catch((err) => {
        if (!live) return;
        setTargets([]);
        toast(getErrorMessage(err, 'Could not load who this note can be shared with'), 'error');
      });
    return () => { live = false; };
  }, [applicationId, isQa, toast]);

  const grouped = useMemo(
    () => GROUPS.map((g) => ({ ...g, rows: (targets ?? []).filter((t) => t.group === g.key) })).filter((g) => g.rows.length),
    [targets],
  );
  // Still shared with a record that is no longer on the loan: kept unless unticked.
  const offered = new Set((targets ?? []).map(keyOf));
  const former = (note.shared_with ?? []).filter((s) => targets && !offered.has(keyOf(s)));
  const allowed = new Set([...offered, ...former.map(keyOf)]);

  const toggle = (key: string) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const setGroup = (rows: NoteShareTarget[], on: boolean) =>
    setChosen((prev) => {
      const next = new Set(prev);
      rows.forEach((r) => (on ? next.add(keyOf(r)) : next.delete(keyOf(r))));
      return next;
    });

  const save = async () => {
    setSaving(true);
    try {
      const picked = [...chosen].filter((k) => allowed.has(k)).map((k) => {
        const [type, id] = k.split(':');
        return { type, id };
      });
      const { data } = await api.put<ApplicationNote>(`/applications/${applicationId}/notes/${note.id}/shares`, { targets: picked });
      onSaved(data);
      toast(picked.length ? `Shared with ${picked.length} record${picked.length === 1 ? '' : 's'}` : 'No longer shared', 'success');
      onClose();
    } catch (err) {
      toast(getErrorMessage(err, 'Could not share the note'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={() => { if (!saving) onClose(); }} />
      <div role="dialog" aria-modal="true" aria-labelledby="share-note-title" className="relative w-full max-w-lg rounded-2xl bg-background border border-border p-6 shadow-xl">
        <h3 id="share-note-title" className="text-[17px] font-semibold text-foreground mb-1">{isQa ? 'Share this question' : 'Share note'}</h3>
        <p className="text-[13px] text-muted-foreground mb-4">
          {isQa
            ? 'Only entities with a director or guarantor in common with the applicant are listed. The question and answer will show on their page and their applications. Only the team sees it.'
            : "Put this note on the records of people and entities related to the loan. It stays internal: only the team sees it, on each record's page and notes history."}
        </p>
        <div className="rounded-xl bg-secondary/40 px-3 py-2 mb-4 text-[13px] text-foreground line-clamp-3 whitespace-pre-wrap">{note.content}</div>

        <div className="max-h-[50vh] overflow-y-auto space-y-4 mb-4 pr-1">
          {targets === null ? (
            <p className="text-[13px] text-muted-foreground px-1">Loading…</p>
          ) : grouped.length === 0 && former.length === 0 ? (
            <p className="text-[13px] text-muted-foreground px-1">
              {isQa
                ? 'No entity has a director or guarantor in common with this applicant. If one should, add the director or guarantor to both entities first.'
                : "Nobody to share with yet. Link the borrower, guarantors, directors or the trust's parties to records first."}
            </p>
          ) : (
            grouped.map((g) => {
              const allOn = g.rows.every((r) => chosen.has(keyOf(r)));
              return (
                <div key={g.key}>
                  <div className="flex items-center justify-between px-1 mb-1">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{g.label}</p>
                    {g.rows.length > 1 && (
                      <button type="button" disabled={saving} onClick={() => setGroup(g.rows, !allOn)} className="text-[12px] font-medium text-primary hover:underline disabled:opacity-50">
                        {allOn ? 'Clear' : 'Select all'}
                      </button>
                    )}
                  </div>
                  <div className="space-y-0.5">
                    {g.rows.map((t) => {
                      const Icon = t.type === 'organization' ? BuildingOffice2Icon : UserIcon;
                      return (
                        <label key={keyOf(t)} className="flex items-center gap-3 rounded-xl px-3 py-2 cursor-pointer hover:bg-secondary transition-colors">
                          <input type="checkbox" className="h-4 w-4 accent-primary" checked={chosen.has(keyOf(t))} disabled={saving} onChange={() => toggle(keyOf(t))} />
                          <Icon className="h-4 w-4 text-muted-foreground shrink-0" />
                          <span className="min-w-0">
                            <span className="block text-[14px] text-foreground truncate">{t.name}</span>
                            <span className="block text-[12px] text-muted-foreground">{t.relationship}</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
          {former.length > 0 && (
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-1 mb-1">{isQa ? 'Nobody in common any more' : 'No longer on this loan'}</p>
              <div className="space-y-0.5">
                {former.map((s) => {
                  const Icon = s.type === 'organization' ? BuildingOffice2Icon : UserIcon;
                  return (
                    <label key={keyOf(s)} className="flex items-center gap-3 rounded-xl px-3 py-2 cursor-pointer hover:bg-secondary transition-colors">
                      <input type="checkbox" className="h-4 w-4 accent-primary" checked={chosen.has(keyOf(s))} disabled={saving} onChange={() => toggle(keyOf(s))} />
                      <Icon className="h-4 w-4 text-muted-foreground shrink-0" />
                      <span className="min-w-0">
                        <span className="block text-[14px] text-foreground truncate">{s.name}</span>
                        <span className="block text-[12px] text-muted-foreground truncate">Shared as {s.relationship || 'a related party'}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>
        <div className="flex gap-3 justify-end">
          <Button variant="secondary" size="md" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button variant="primary" size="md" loading={saving} disabled={saving || targets === null} onClick={save}>Save</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
