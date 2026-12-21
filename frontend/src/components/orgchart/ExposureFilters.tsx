import type { ExposureBucket } from '../../types';
import { BUCKET_LABEL, type ExposureFilter } from './format';

/** Which loans a guarantee chart shows: by stage, and (for a person) whether
 *  loans they're only a director / co-applicant on count too. */
export default function ExposureFilters({ value, onChange, partyToggle = true }: {
  value: ExposureFilter;
  onChange: (next: ExposureFilter) => void;
  partyToggle?: boolean;
}) {
  const flip = (b: ExposureBucket) => {
    const on = value.buckets.includes(b);
    const buckets = on ? value.buckets.filter((x) => x !== b) : [...value.buckets, b];
    if (buckets.length) onChange({ ...value, buckets });
  };
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="flex flex-wrap gap-1" role="group" aria-label="Loan stages shown">
        {(Object.keys(BUCKET_LABEL) as ExposureBucket[]).map((b) => {
          const on = value.buckets.includes(b);
          return (
            <button
              key={b}
              type="button"
              aria-pressed={on}
              onClick={() => flip(b)}
              className={`rounded-full px-2.5 py-0.5 text-[12px] font-medium transition-colors ${on ? 'bg-primary/10 text-primary ring-1 ring-current' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {BUCKET_LABEL[b]}
            </button>
          );
        })}
      </div>
      {partyToggle && (
        <label className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
          <input
            type="checkbox"
            checked={value.includeParty}
            onChange={(e) => onChange({ ...value, includeParty: e.target.checked })}
          />
          Also loans where they're a director or co-applicant
        </label>
      )}
    </div>
  );
}
