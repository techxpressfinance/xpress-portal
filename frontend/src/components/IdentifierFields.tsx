import { useRef } from 'react';
import { normaliseVin, vinError } from '../lib/vin';

const COPY = {
  vin: { one: 'VIN', add: '+ Add a VIN' },
  serial: { one: 'Serial / hull no.', add: '+ Add a serial / hull no.' },
};

/**
 * A loan's VINs (or serial numbers), one box each. The value stays the
 * one-per-line text the loan stores. Pasting several lines fills several boxes.
 */
export default function IdentifierFields({ id, kind, value, onChange }: {
  id: string;
  kind: keyof typeof COPY;
  value: string;
  onChange: (value: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const items = value.split('\n');
  const clean = (text: string) => (kind === 'vin' ? normaliseVin(text) : text);
  const replace = (at: number, ...next: string[]) => onChange([...items.slice(0, at), ...next, ...items.slice(at + 1)].join('\n'));
  const focus = (at: number) => window.setTimeout(() => box.current?.querySelectorAll('input')[at]?.focus());
  const add = () => { onChange([...items, ''].join('\n')); focus(items.length); };

  return (
    <div ref={box}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {items.map((item, i) => {
          const twice = !!item.trim() && items.findIndex((x) => x.trim().toUpperCase() === item.trim().toUpperCase()) < i;
          const length = item.replace(/\s+/g, '').length;
          const problem = twice ? 'Already listed' : kind === 'vin' && vinError(item) ? `${length} of 17 characters` : null;
          return (
            <div key={i}>
              <div className="relative">
                <input
                  id={i === 0 ? id : `${id}-${i}`}
                  aria-label={`${COPY[kind].one} ${i + 1}`}
                  aria-invalid={!!problem}
                  autoComplete="off"
                  spellCheck={false}
                  className={`led-input !h-10 !pr-8 ${kind === 'vin' ? 'font-mono !text-[12.5px]' : ''}`}
                  value={item}
                  onChange={(e) => replace(i, clean(e.target.value))}
                  onPaste={(e) => {
                    const several = e.clipboardData.getData('text').split(/[\r\n\t,;]+/).map((x) => clean(x.trim())).filter(Boolean);
                    if (several.length < 2) return;
                    e.preventDefault();
                    replace(i, ...(item.trim() ? [item] : []), ...several);
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault(); // the next box, not Save
                    if (i < items.length - 1) focus(i + 1);
                    else if (item.trim()) add();
                  }}
                />
                {(items.length > 1 || item) && (
                  <button
                    type="button"
                    aria-label={`Remove ${COPY[kind].one} ${i + 1}`}
                    onClick={() => (items.length > 1 ? replace(i) : onChange(''))}
                    className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-[15px] text-muted-foreground hover:text-foreground"
                  >
                    ×
                  </button>
                )}
              </div>
              {problem && <p role="alert" className="mt-1 text-[11.5px] font-medium text-[var(--led-danger)]">{problem}</p>}
            </div>
          );
        })}
      </div>
      {items.some((x) => x.trim()) && (
        <button type="button" onClick={add} className="mt-1.5 text-[12.5px] font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
          {COPY[kind].add}
        </button>
      )}
    </div>
  );
}
