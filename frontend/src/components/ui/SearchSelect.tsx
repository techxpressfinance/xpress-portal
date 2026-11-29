import { useId, useMemo, useRef, useState } from 'react';
import { ChevronUpDownIcon, XMarkIcon } from '@heroicons/react/24/outline';

/** Room below the input before whatever would clip the list — the viewport, or
 *  the nearest ancestor that scrolls or hides overflow (a modal body, a card). */
function roomAround(el: HTMLElement): { below: number; above: number } {
  const r = el.getBoundingClientRect();
  let bottom = window.innerHeight;
  let top = 0;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if (overflowY !== 'visible') {
      const pr = p.getBoundingClientRect();
      bottom = Math.min(bottom, pr.bottom);
      top = Math.max(top, pr.top);
    }
  }
  return { below: bottom - r.bottom, above: r.top - top };
}

export interface SearchSelectOption {
  value: string;
  label: string;
  /** Extra text shown faintly and searched too (organisation, email, role…). */
  detail?: string;
  /** Options sharing a group are listed under its heading, in first-seen order. */
  group?: string;
}

/**
 * Type-to-search replacement for a long <select> — brokers, referrers, payees.
 * Typing filters on label and detail; labels that start with the text come
 * first within each group. Arrow keys, Enter and Escape work as in a native
 * combobox. While not being typed into, the input shows the chosen option's
 * label, so it reads like the select it replaces.
 *
 * `emptyLabel` makes "nothing chosen" a choice of its own (e.g. "Everyone's
 * deals") listed first; without it, a chosen value can be cleared with the ×.
 * Pass `currentLabel` when the value may not be among the options any more.
 */
export default function SearchSelect({
  options,
  value,
  onChange,
  placeholder = 'Type to search…',
  emptyLabel,
  currentLabel,
  clearable = true,
  ariaLabel,
  id,
  className = '',
  listClassName = '',
}: {
  options: SearchSelectOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  emptyLabel?: string;
  currentLabel?: string;
  clearable?: boolean;
  ariaLabel?: string;
  id?: string;
  /** Sizing/typography for the input, so each form keeps its own look. */
  className?: string;
  listClassName?: string;
}) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [upward, setUpward] = useState(false);

  const selected = options.find((o) => o.value === value);
  const shownLabel = value ? (selected?.label ?? currentLabel ?? '') : (emptyLabel ?? '');

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const groups: string[] = [];
    for (const o of options) if (!groups.includes(o.group ?? '')) groups.push(o.group ?? '');
    const rank = (o: SearchSelectOption) => (o.label.toLowerCase().startsWith(q) ? 0 : 1);
    const hits = q
      ? options.filter((o) => `${o.label} ${o.detail ?? ''}`.toLowerCase().includes(q))
      : options;
    const sorted = hits
      .map((o, i) => ({ o, i }))
      .sort((a, b) => groups.indexOf(a.o.group ?? '') - groups.indexOf(b.o.group ?? '')
        || (q ? rank(a.o) - rank(b.o) : 0) || a.i - b.i)
      .map(({ o }) => o);
    // The "nothing chosen" choice stays reachable unless a search is under way.
    return emptyLabel != null && !q ? [{ value: '', label: emptyLabel } as SearchSelectOption, ...sorted] : sorted;
  }, [options, query, emptyLabel]);

  const openList = () => {
    if (inputRef.current) {
      const { below, above } = roomAround(inputRef.current);
      setUpward(below < 240 && above > below);
    }
    setQuery('');
    setOpen(true);
    const all = emptyLabel != null ? [{ value: '' }, ...options] : options;
    setActive(Math.max(0, all.findIndex((o) => o.value === value)));
  };

  const close = () => {
    setOpen(false);
    setQuery('');
  };

  const choose = (o: SearchSelectOption) => {
    onChange(o.value);
    close();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) { openList(); return; }
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (matches.length ? (i + step + matches.length) % matches.length : 0));
    } else if (e.key === 'Enter') {
      if (open && matches[active]) {
        e.preventDefault();
        choose(matches[active]);
      }
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      close();
    }
  };

  const optionId = (i: number) => `${listId}-${i}`;
  const showClear = clearable && emptyLabel == null && Boolean(value) && !open;

  return (
    <div className="relative">
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && matches[active] ? optionId(active) : undefined}
        autoComplete="off"
        placeholder={open ? placeholder : (shownLabel ? undefined : placeholder)}
        value={open ? query : shownLabel}
        onFocus={openList}
        onClick={() => { if (!open) openList(); }}
        onChange={(e) => { setQuery(e.target.value); setActive(0); setOpen(true); }}
        onKeyDown={onKeyDown}
        onBlur={close}
        className={`w-full truncate ${showClear ? 'pr-14' : 'pr-8'} ${className}`}
      />
      <div className="pointer-events-none absolute inset-y-0 right-2 flex items-center gap-0.5">
        {showClear && (
          <button
            type="button"
            aria-label="Clear"
            className="pointer-events-auto rounded p-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { onChange(''); inputRef.current?.focus(); }}
          >
            <XMarkIcon className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        )}
        <ChevronUpDownIcon className="h-4 w-4 text-muted-foreground" strokeWidth={2} />
      </div>

      {open && (
        <ul
          id={listId}
          role="listbox"
          className={`absolute left-0 z-40 ${upward ? 'bottom-full mb-1' : 'top-full mt-1'} max-h-72 min-w-full w-max max-w-[min(26rem,90vw)] overflow-y-auto rounded-lg border border-border bg-background py-1 text-[13px] shadow-lg ${listClassName}`}
        >
          {matches.length === 0 ? (
            <li className="px-3 py-2 text-muted-foreground">
              {options.length ? `Nothing matches “${query.trim()}”` : 'Nothing to choose from'}
            </li>
          ) : (
            matches.map((o, i) => {
              const group = o.value === '' && emptyLabel != null ? '' : (o.group ?? '');
              const prevGroup = i > 0 ? (matches[i - 1].group ?? '') : '';
              const heading = group && (i === 0 || group !== prevGroup || matches[i - 1].value === '');
              return (
                <li key={`${o.group ?? ''}:${o.value}`} role="presentation">
                  {heading && (
                    <div className="px-3 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">{group}</div>
                  )}
                  <div
                    id={optionId(i)}
                    role="option"
                    aria-selected={o.value === value}
                    // mousedown, not click: the input's blur would close the list first.
                    onMouseDown={(e) => { e.preventDefault(); choose(o); }}
                    onMouseEnter={() => setActive(i)}
                    className={`cursor-pointer px-3 py-1.5 ${i === active ? 'bg-secondary' : ''} ${o.value === value ? 'font-semibold' : ''} text-foreground`}
                  >
                    <span className="block truncate">{o.label}</span>
                    {o.detail && <span className="block truncate text-[11.5px] font-normal text-muted-foreground">{o.detail}</span>}
                  </div>
                </li>
              );
            })
          )}
        </ul>
      )}
    </div>
  );
}
