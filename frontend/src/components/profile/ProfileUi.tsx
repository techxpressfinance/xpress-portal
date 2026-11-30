import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/* Building blocks for the profile boxes on the entity and person pages:
   titled panels with a status chip and an edit link, and a plain modal. */

export function ProfilePanel({ title, status, action, children }: {
  title: string;
  status?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0 p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <h3 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--led-muted)]">{title}</h3>
          {status}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export type Tone = 'ok' | 'warn' | 'muted';
const TONE: Record<Tone, string> = {
  ok: 'bg-[var(--led-success-tint)] text-[var(--led-success)]',
  warn: 'bg-[var(--led-warning-tint)] text-[var(--led-warning)]',
  muted: 'bg-[var(--led-neutral-tint)] text-[var(--led-muted)]',
};

export function StatusChip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${TONE[tone]}`}>{children}</span>;
}

export function PanelLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="text-[12px] font-medium text-primary hover:underline whitespace-nowrap">
      {children}
    </button>
  );
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog"
        aria-label={title}
        className={`relative w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} max-h-[90vh] overflow-y-auto rounded-2xl bg-background border border-border p-6 shadow-xl`}
        style={{ animation: 'fadeInUp 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94) both' }}
      >
        <h3 className="text-[17px] font-semibold text-foreground mb-4">{title}</h3>
        {children}
      </div>
    </div>,
    document.body,
  );
}

