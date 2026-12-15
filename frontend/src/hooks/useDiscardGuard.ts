import { useCallback, useEffect, useRef } from 'react';
import { useConfirm } from './useConfirm';

/**
 * Close a form modal without silently throwing away what was typed.
 *
 *   const requestClose = useDiscardGuard(isDirty, onClose, { escape: !saving });
 *   <div className="backdrop" onClick={requestClose} />
 *
 * Returns a close function for the backdrop, the X and Cancel: it closes
 * straight away when nothing was entered, and otherwise asks before
 * discarding. Escape is wired up too — pass `escape: false` while a nested
 * dialog (which handles its own Escape) is open, or while saving.
 */
export function useDiscardGuard(
  dirty: boolean,
  onClose: () => void,
  { escape = true }: { escape?: boolean } = {},
) {
  const confirm = useConfirm();
  // A second dismissal while the prompt is up (Escape reaches this listener as
  // well as the prompt's own) must not stack another prompt.
  const asking = useRef(false);

  const requestClose = useCallback(async () => {
    if (asking.current) return;
    if (!dirty) {
      onClose();
      return;
    }
    asking.current = true;
    try {
      const discard = await confirm({
        title: 'Discard changes?',
        message: "What you've entered in this form will be lost.",
        confirmText: 'Discard',
        cancelText: 'Keep editing',
        variant: 'danger',
      });
      if (discard) onClose();
    } finally {
      asking.current = false;
    }
  }, [dirty, onClose, confirm]);

  useEffect(() => {
    if (!escape) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') void requestClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [escape, requestClose]);

  return requestClose;
}
