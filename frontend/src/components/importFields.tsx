import type { ReactNode, SelectHTMLAttributes } from 'react';

/** A dropdown whose arrow keeps its distance from the edge, at either height. */
export function Dropdown({ compact, children, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { compact?: boolean }) {
  return (
    <div className="relative">
      <select {...props} className={`led-input cursor-pointer appearance-none !pr-8 ${compact ? '!h-8 !text-[12.5px]' : '!h-10 !text-[14px]'}`}>
        {children}
      </select>
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground">
        <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

/** One titled group of fields in a loan's form. */
export function FieldGroup({ title, cols = 'sm:grid-cols-3', children }: { title: string; cols?: string; children: ReactNode }) {
  return (
    <section className="border-t border-border px-4 py-5 first:border-t-0 sm:px-5">
      <h5 className="mb-3 text-[13px] font-semibold text-foreground">{title}</h5>
      <div className={`grid grid-cols-1 gap-x-4 gap-y-4 ${cols}`}>{children}</div>
    </section>
  );
}
