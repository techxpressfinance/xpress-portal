import { ENTITY_TYPE_FILTERS } from '../lib/constants';
import type { EntityTypeCounts, EntityTypeFilterValue } from '../types';

/** The entity type buttons with their counts, on the Entities list and in the
 *  search bar. `onlyFound` leaves out types with nothing to show. */
export default function EntityTypeFilter({ value, counts, onChange, onlyFound = false, className = '' }: {
  value: EntityTypeFilterValue;
  counts: EntityTypeCounts;
  onChange: (value: EntityTypeFilterValue) => void;
  onlyFound?: boolean;
  className?: string;
}) {
  const shown = ENTITY_TYPE_FILTERS.filter((o) => o.value === '' || o.value === value || (!onlyFound && o.value !== 'none') || (counts[o.value] ?? 0) > 0);
  return (
    <div className={`flex flex-wrap gap-1.5 ${className}`} role="radiogroup" aria-label="Entity type">
      {shown.map((o) => {
        const count = counts[o.value || 'all'];
        const on = value === o.value;
        return (
          <button
            key={o.value || 'all'}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.value)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors ${on ? 'border-foreground bg-foreground text-background' : 'border-border text-muted-foreground hover:text-foreground hover:border-foreground/40'}`}
          >
            {o.label}
            {count != null && <span className={`tabular-nums ${on ? 'opacity-80' : 'opacity-70'}`}>{count}</span>}
          </button>
        );
      })}
    </div>
  );
}
