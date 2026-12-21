import { useEffect, useImperativeHandle, useRef, useState, type CSSProperties, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react';
import { rafThrottle } from '../../lib/utils';
import { autoSlash } from '../../lib/dateInput';

/**
 * The typed half of a date or month field: the text the user sees and edits,
 * kept in step with an ISO value. Typing commits as soon as the text is a
 * whole date with a four-digit year; a paste in any format the parser knows
 * commits at once; leaving the field (or Enter) commits whatever parses,
 * two-digit years included. Text that isn't a date is kept, flagged, and
 * clears the value so a required check still catches it.
 */
export function useTypedDate({ value, onChange, parse, display, kind }: {
  value: string | null | undefined;
  onChange?: (value: string) => void;
  parse: (text: string) => string | null;
  display: (iso: string | null | undefined) => string;
  kind: 'date' | 'month';
}) {
  const current = value || '';
  // A stored value that isn't ISO (old free-text data) is shown as it is.
  const shown = (v: string) => display(v) || v;
  const [text, setText] = useState(() => shown(current));
  const [invalid, setInvalid] = useState(false);
  const [focused, setFocused] = useState(false);
  const [synced, setSynced] = useState(current);

  // Follow the value when it changes from outside (not by us), except mid-edit.
  if (synced !== current) {
    setSynced(current);
    if (!focused) {
      setText(shown(current));
      setInvalid(false);
    }
  }

  /** Send a value up, remembering it is ours so it isn't echoed back over the text. */
  const emit = (iso: string) => {
    setSynced(iso);
    onChange?.(iso);
  };
  const set = (iso: string) => {
    if (iso !== current) emit(iso);
  };

  /** Settle the text: returns true when it changed the value. */
  const commit = (): boolean => {
    const t = text.trim();
    if (!t) {
      setInvalid(false);
      if (current) { emit(''); return true; }
      return false;
    }
    const iso = parse(t);
    if (iso) {
      setText(display(iso));
      setInvalid(false);
      if (iso !== current) { emit(iso); return true; }
      return false;
    }
    setInvalid(true);
    if (current) { emit(''); return true; }
    return false;
  };

  const choose = (iso: string) => {
    setText(display(iso));
    setInvalid(false);
    set(iso);
  };

  const inputProps = {
    value: text,
    onFocus: () => setFocused(true),
    onBlur: () => { setFocused(false); commit(); },
    onChange: (e: ChangeEvent<HTMLInputElement>) => {
      const next = autoSlash(e.target.value, text, kind);
      setText(next);
      setInvalid(false);
      if (!next.trim()) { set(''); return; }
      // Don't commit "21/12/20" on the way to "21/12/2026".
      const iso = /\d{4}/.test(next) ? parse(next) : null;
      if (iso) set(iso);
    },
    onPaste: (e: ClipboardEvent<HTMLInputElement>) => {
      const iso = parse(e.clipboardData.getData('text'));
      if (!iso) return; // let it in as typed text; leaving the field flags it
      e.preventDefault();
      choose(iso);
    },
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      // Settle before a form submits on Enter, so it never sends a stale value.
      if (e.key === 'Enter' && commit()) e.preventDefault();
    },
  };

  return { text, invalid, inputProps, choose, clear: () => choose('') };
}

/** Where a popover hangs off its field: below, or above when there's no room. */
export function usePopover(anchor: RefObject<HTMLElement | null>, height: number, minWidth: number) {
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties>({});
  const popRef = useRef<HTMLDivElement>(null);

  const place = () => {
    if (!anchor.current) return;
    const rect = anchor.current.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom;
    const top = below >= height || below >= rect.top
      ? rect.bottom + window.scrollY + 6
      : rect.top + window.scrollY - height - 6;
    setStyle({ position: 'absolute', top, left: rect.left + window.scrollX, minWidth: Math.max(rect.width, minWidth), zIndex: 9999 });
  };

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!anchor.current?.contains(t) && !popRef.current?.contains(t)) setOpen(false);
    };
    // Caught on the way down, so Escape closes the picker without also
    // closing the dialog the field sits in.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    };
    const onMove = rafThrottle(place);
    document.addEventListener('mousedown', onClick);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      onMove.cancel();
      document.removeEventListener('mousedown', onClick);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const toggle = () => {
    if (!open) place();
    setOpen((o) => !o);
  };
  return { open, setOpen, toggle, style, popRef };
}

/** Our own handle on an input whose ref is also forwarded to the caller. */
export function useMergedRef<T>(outer: React.ForwardedRef<T>) {
  const own = useRef<T | null>(null);
  useImperativeHandle(outer, () => own.current as T, []);
  const set = (el: T | null) => { own.current = el; };
  return [own, set] as const;
}

