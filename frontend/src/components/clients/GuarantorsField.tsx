import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api/client';
import { Input } from '../ui';
import type { GuarantorRef } from '../../types';

/**
 * The people guaranteeing a loan line (lending history or commitment schedule):
 * chips for those chosen, and a contact search to add another. Several allowed.
 */
export default function GuarantorsField({ value, onChange, excludeContactIds = [], id }: {
  value: GuarantorRef[];
  onChange: (next: GuarantorRef[]) => void;
  /** Contacts that can't guarantee this loan — its borrower. */
  excludeContactIds?: string[];
  id?: string;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GuarantorRef[]>([]);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const taken = new Set([...excludeContactIds, ...value.map((g) => g.id)]);
  const excludeKey = excludeContactIds.join(',');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const t = setTimeout(() => {
      setSearching(true);
      api.get('/contacts', { params: { search: query || undefined, page: 1, per_page: 20 } })
        .then(({ data }) => {
          if (cancelled) return;
          const items = (data.items || []) as { id: string; first_name: string; last_name: string }[];
          setResults(items.map((c) => ({ id: c.id, name: `${c.first_name} ${c.last_name}`.trim() })));
        })
        .catch(() => { if (!cancelled) setResults([]); })
        .finally(() => { if (!cancelled) setSearching(false); });
    }, 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [query, open, excludeKey]);

  const choices = results.filter((r) => !taken.has(r.id));

  return (
    <div>
      {value.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-1.5" aria-label="Guarantors">
          {value.map((g) => (
            <li key={g.id} className="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-1 text-[12.5px] font-medium">
              <Link to={`/admin/contacts/${g.id}`} className="hover:underline" target="_blank" rel="noreferrer">{g.name}</Link>
              <button
                type="button"
                aria-label={`Remove ${g.name}`}
                className="ml-0.5 rounded-full px-1 text-muted-foreground hover:text-foreground"
                onClick={() => onChange(value.filter((x) => x.id !== g.id))}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="relative">
        <Input
          id={id}
          placeholder={value.length ? 'Add another guarantor…' : 'Search contacts…'}
          value={query}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
        />
        {open && (
          <div className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto rounded-lg border border-border bg-background shadow-lg">
            {searching ? (
              <div className="px-3 py-2 text-[13px] text-muted-foreground">Searching…</div>
            ) : choices.length === 0 ? (
              <div className="px-3 py-2 text-[13px] text-muted-foreground">No matches</div>
            ) : (
              choices.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="block w-full px-3 py-2 text-left text-[13px] hover:bg-secondary/50"
                  onMouseDown={(e) => { e.preventDefault(); onChange([...value, c]); setQuery(''); }}
                >
                  {c.name}
                </button>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
