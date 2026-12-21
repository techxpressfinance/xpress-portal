import type { ReactNode, RefObject } from 'react';
import { CalendarIcon, XMarkIcon } from '@heroicons/react/24/outline';

export interface DateFieldProps {
  label?: string;
  error?: string;
  /** ISO `yyyy-MM-dd` (MonthPicker: `yyyy-MM`); '' or null when empty. */
  value?: string | null;
  onChange?: (value: string) => void;
  placeholder?: string;
  clearable?: boolean;
  disabled?: boolean;
  /** Classes for the field box (height, text size, colours). */
  className?: string;
  /** Earliest / latest allowed, same format as `value`. */
  min?: string;
  max?: string;
  id?: string;
  name?: string;
  required?: boolean;
  autoFocus?: boolean;
  title?: string;
  'aria-label'?: string;
}

/** The field box shared by DatePicker and MonthPicker: a text input you can
 *  type, paste and copy in, a clear button and a button for the picker. */
export function DateFieldShell({
  inputRef, boxRef, inputId, label, message, className, disabled, clearable, hasValue, onClear, onToggle, open,
  pickerLabel, children, input,
}: {
  inputRef: (el: HTMLInputElement | null) => void;
  boxRef: RefObject<HTMLDivElement | null>;
  inputId: string;
  label?: string;
  message?: string;
  className: string;
  disabled?: boolean;
  clearable: boolean;
  hasValue: boolean;
  onClear: () => void;
  onToggle: () => void;
  open: boolean;
  pickerLabel: string;
  children: ReactNode;
  input: React.InputHTMLAttributes<HTMLInputElement>;
}) {
  return (
    <div className="relative">
      {label && (
        <label htmlFor={inputId} className="mb-1.5 block text-[13px] font-medium text-[var(--led-ink-2)]">{label}</label>
      )}
      <div
        ref={boxRef}
        className={`led-input flex items-center gap-1.5 w-full ${/(^|\s)!?h-/.test(className) ? '' : '!h-10 sm:!text-[14px]'} ${disabled ? 'opacity-60' : ''} ${message ? '!border-[var(--led-danger)] !shadow-[0_0_0_3px_var(--led-danger-tint)]' : ''} ${className}`}
      >
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-invalid={message ? true : undefined}
          className="min-w-0 flex-1 h-full bg-transparent border-0 p-0 outline-none text-inherit placeholder:text-[var(--led-muted-2)] disabled:cursor-not-allowed"
          {...input}
        />
        {!disabled && clearable && hasValue && (
          <button
            type="button"
            tabIndex={-1}
            onClick={onClear}
            aria-label="Clear"
            className="flex items-center justify-center w-4 h-4 rounded-sm text-[var(--led-muted-2)] hover:text-[var(--led-ink-2)] hover:bg-[var(--led-surface-2)] transition-colors"
          >
            <XMarkIcon className="h-3 w-3" />
          </button>
        )}
        <button
          type="button"
          onClick={onToggle}
          disabled={disabled}
          aria-label={pickerLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          className="flex items-center justify-center rounded-sm text-[var(--led-muted-2)] hover:text-[var(--led-ink-2)] disabled:cursor-not-allowed"
        >
          <CalendarIcon className="h-4 w-4" />
        </button>
      </div>
      {message && <p className="mt-1.5 text-[12px] text-destructive font-medium">{message}</p>}
      {children}
    </div>
  );
}

