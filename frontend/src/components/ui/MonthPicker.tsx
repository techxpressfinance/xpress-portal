import { forwardRef, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeftIcon, ChevronRightIcon } from '@heroicons/react/24/outline';
import { displayMonth, parseMonthText } from '../../lib/dateInput';
import { DateFieldShell, type DateFieldProps } from './DateFieldShell';
import { useMergedRef, usePopover, useTypedDate } from './useTypedDate';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

/**
 * A month field (e.g. "lived here from"): type MM/YYYY, paste "Mar 2024",
 * "03/2024", "2024-03" or a whole date, or pick from the month grid. The
 * value is ISO `yyyy-MM`.
 */
const MonthPicker = forwardRef<HTMLInputElement, DateFieldProps>(
  ({ label, error, value, onChange, placeholder = 'MM/YYYY', clearable = true, disabled, className = '', min, max, id, ...rest }, ref) => {
    const autoId = useId();
    const inputId = id || autoId;
    const boxRef = useRef<HTMLDivElement>(null);
    const [inputEl, setInputRef] = useMergedRef(ref);
    const { open, setOpen, toggle, style, popRef } = usePopover(boxRef, 230, 260);
    const field = useTypedDate({ value, onChange, parse: parseMonthText, display: displayMonth, kind: 'month' });
    const [year, setYear] = useState(() => Number((value || max || '').slice(0, 4)) || new Date().getFullYear());

    const outOfRange = value && ((min && value < min) || (max && value > max));
    const message = error
      || (field.invalid ? 'Not a month we can read — use MM/YYYY' : undefined)
      || (outOfRange ? (min && value! < min ? `Must be ${displayMonth(min)} or later` : `Must be ${displayMonth(max!)} or earlier`) : undefined);

    const openPicker = () => {
      if (!open) setYear(Number((value || max || '').slice(0, 4)) || new Date().getFullYear());
      toggle();
    };

    const popover = open ? createPortal(
      <div ref={popRef} style={style} className="rounded-xl border border-[var(--led-line)] bg-[var(--led-surface)] shadow-xl p-3" role="dialog" aria-label="Choose a month">
        <div className="flex items-center justify-between mb-2">
          <button type="button" onClick={() => setYear((y) => y - 1)} aria-label="Previous year" className="h-7 w-7 flex items-center justify-center rounded-lg text-[var(--led-ink-2)] hover:bg-[var(--led-surface-2)]">
            <ChevronLeftIcon className="h-4 w-4" />
          </button>
          <input
            type="number"
            value={year}
            onChange={(e) => setYear(Number(e.target.value) || year)}
            aria-label="Year"
            className="w-20 text-center text-[13px] font-semibold bg-[var(--led-surface-2)] border border-[var(--led-line)] rounded-md px-2 py-1 text-[var(--led-ink)]"
          />
          <button type="button" onClick={() => setYear((y) => y + 1)} aria-label="Next year" className="h-7 w-7 flex items-center justify-center rounded-lg text-[var(--led-ink-2)] hover:bg-[var(--led-surface-2)]">
            <ChevronRightIcon className="h-4 w-4" />
          </button>
        </div>
        <div className="grid grid-cols-3 gap-1">
          {MONTHS.map((name, i) => {
            const iso = `${year}-${pad(i + 1)}`;
            const blocked = Boolean((min && iso < min) || (max && iso > max));
            const selected = iso === value;
            return (
              <button
                key={name}
                type="button"
                disabled={blocked}
                onClick={() => { field.choose(iso); setOpen(false); inputEl.current?.focus(); }}
                className={`h-9 rounded-lg text-[13px] font-medium transition-colors ${selected ? 'bg-[var(--led-ink)] text-white' : 'text-[var(--led-ink-2)] hover:bg-[var(--led-surface-2)]'} disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent`}
              >
                {name}
              </button>
            );
          })}
        </div>
      </div>,
      document.body,
    ) : null;

    return (
      <DateFieldShell
        inputRef={setInputRef}
        boxRef={boxRef}
        inputId={inputId}
        label={label}
        message={message}
        className={className}
        disabled={disabled}
        clearable={clearable}
        hasValue={Boolean(field.text)}
        onClear={() => { field.clear(); inputEl.current?.focus(); }}
        onToggle={openPicker}
        open={open}
        pickerLabel="Choose a month"
        input={{
          ...rest,
          ...field.inputProps,
          placeholder,
          onKeyDown: (e) => {
            if (e.key === 'ArrowDown' && e.altKey) { e.preventDefault(); openPicker(); return; }
            field.inputProps.onKeyDown(e);
          },
        }}
      >
        {popover}
      </DateFieldShell>
    );
  },
);

MonthPicker.displayName = 'MonthPicker';

export default MonthPicker;
