import { forwardRef, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { isValid, parseISO } from 'date-fns';
import { DayPicker, type Matcher } from 'react-day-picker';
import { displayDate, parseDateText } from '../../lib/dateInput';
import { DateFieldShell, type DateFieldProps } from './DateFieldShell';
import { useMergedRef, usePopover, useTypedDate } from './useTypedDate';

const toDate = (iso?: string | null): Date | undefined => {
  if (!iso) return undefined;
  const d = parseISO(iso);
  return isValid(d) ? d : undefined;
};

const ddmmyyyy = (iso: string) => displayDate(iso);

/**
 * A date field: type it (DD/MM/YYYY — slashes go in for you), paste it in
 * almost any format (21/12/2026, 2026-12-21, 21 Dec 2026, Dec 21, 2026...),
 * copy it out, or pick it from the calendar. The value is ISO `yyyy-MM-dd`.
 */
const DatePicker = forwardRef<HTMLInputElement, DateFieldProps>(
  ({ label, error, value, onChange, placeholder = 'DD/MM/YYYY', clearable = true, disabled, className = '', min, max, id, ...rest }, ref) => {
    const autoId = useId();
    const inputId = id || autoId;
    const boxRef = useRef<HTMLDivElement>(null);
    const [inputEl, setInputRef] = useMergedRef(ref);
    const { open, setOpen, toggle, style, popRef } = usePopover(boxRef, 340, 300);
    const field = useTypedDate({ value, onChange, parse: parseDateText, display: displayDate, kind: 'date' });
    const selected = toDate(value);

    const outOfRange = value && ((min && value < min) || (max && value > max));
    const message = error
      || (field.invalid ? 'Not a date we can read — use DD/MM/YYYY' : undefined)
      || (outOfRange ? (min && value! < min ? `Must be on or after ${ddmmyyyy(min)}` : `Must be on or before ${ddmmyyyy(max!)}`) : undefined);

    const disabledDays: Matcher[] = [];
    if (toDate(min)) disabledDays.push({ before: toDate(min)! });
    if (toDate(max)) disabledDays.push({ after: toDate(max)! });

    const popover = open ? createPortal(
      <div ref={popRef} style={style} className="rounded-xl border border-[var(--led-line)] bg-[var(--led-surface)] shadow-xl p-3" role="dialog" aria-label="Choose a date">
        <DayPicker
          mode="single"
          selected={selected}
          defaultMonth={selected ?? toDate(max) ?? undefined}
          disabled={disabledDays}
          onSelect={(d) => {
            if (d) field.choose(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
            setOpen(false);
            inputEl.current?.focus();
          }}
          captionLayout="dropdown"
          startMonth={new Date(1900, 0)}
          endMonth={new Date(new Date().getFullYear() + 5, 11)}
          classNames={{
            months: 'flex flex-col gap-3',
            month: 'flex flex-col gap-2',
            nav: 'flex justify-between items-center mb-1',
            button_previous: 'h-7 w-7 flex items-center justify-center rounded-lg text-[var(--led-ink-2)] hover:bg-[var(--led-surface-2)] transition-colors',
            button_next: 'h-7 w-7 flex items-center justify-center rounded-lg text-[var(--led-ink-2)] hover:bg-[var(--led-surface-2)] transition-colors',
            month_caption: 'flex justify-center items-center gap-2 px-2',
            caption_label: 'hidden',
            dropdowns: 'flex gap-1',
            dropdown: 'text-[13px] bg-[var(--led-surface-2)] border border-[var(--led-line)] rounded-md px-2 py-1 text-[var(--led-ink)] font-medium focus:outline-none focus:ring-1 focus:ring-[var(--led-muted-2)] cursor-pointer',
            month_grid: 'w-full border-collapse',
            weekdays: 'flex',
            weekday: 'w-9 h-8 text-[11px] font-semibold text-[var(--led-muted-2)] uppercase text-center flex items-center justify-center',
            week: 'flex w-full mt-0.5',
            day: 'w-9 h-9 p-0 flex items-center justify-center',
            day_button: 'w-full h-full flex items-center justify-center rounded-lg text-[13px] font-medium text-[var(--led-ink-2)] cursor-pointer hover:bg-[var(--led-surface-2)] transition-colors',
            selected: '[&>button]:bg-[var(--led-ink)] [&>button]:text-white [&>button]:hover:bg-[var(--led-ink-2)]',
            today: '[&>button]:ring-1 [&>button]:ring-[var(--led-muted-2)] [&>button]:font-semibold',
            outside: '[&>button]:text-[var(--led-muted-2)]',
            disabled: '[&>button]:text-[var(--led-muted-2)] [&>button]:opacity-40 [&>button]:cursor-not-allowed [&>button]:hover:bg-transparent',
          }}
        />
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
        onToggle={toggle}
        open={open}
        pickerLabel="Open calendar"
        input={{
          ...rest,
          ...field.inputProps,
          placeholder,
          inputMode: 'text',
          onKeyDown: (e) => {
            if (e.key === 'ArrowDown' && e.altKey) { e.preventDefault(); toggle(); return; }
            field.inputProps.onKeyDown(e);
          },
        }}
      >
        {popover}
      </DateFieldShell>
    );
  },
);

DatePicker.displayName = 'DatePicker';

export default DatePicker;
