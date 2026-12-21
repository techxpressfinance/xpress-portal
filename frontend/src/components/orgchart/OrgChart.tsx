import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { BuildingLibraryIcon, BuildingOfficeIcon, ChevronDownIcon, ChevronRightIcon, DocumentTextIcon, UserIcon } from '@heroicons/react/24/outline';
import type { OrgChartFlag, OrgChartNode } from '../../types';
import { recordHref } from './format';

/** A box in the tree and what hangs below it. */
export interface TreeItem {
  key: string;
  content: ReactNode;
  children: TreeItem[];
}

/**
 * A top-down org chart. Each box can fold its branch away; the chart scrolls
 * sideways when it is wider than the page. Connector lines are CSS
 * (`.orgchart` in index.css).
 */
export default function OrgChart({ roots, label }: { roots: TreeItem[]; label: string }) {
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const toggle = (key: string) => setFolded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const branch = (items: TreeItem[]): ReactNode => (
    <ul>
      {items.map((item) => {
        const isFolded = folded.has(item.key);
        return (
          <li key={item.key}>
            <div className="flex flex-col items-center">
              {item.content}
              {item.children.length > 0 && (
                <button
                  type="button"
                  onClick={() => toggle(item.key)}
                  aria-expanded={!isFolded}
                  className="relative z-[1] -mt-2 inline-flex items-center gap-0.5 rounded-full border border-[var(--led-line-strong)] bg-[var(--led-surface)] px-1.5 text-[10.5px] font-semibold leading-[16px] text-[var(--led-muted)] hover:text-foreground"
                  title={isFolded ? 'Show this branch' : 'Fold this branch away'}
                >
                  {isFolded ? <ChevronRightIcon className="h-3 w-3" strokeWidth={2.4} /> : <ChevronDownIcon className="h-3 w-3" strokeWidth={2.4} />}
                  {item.children.length}
                </button>
              )}
            </div>
            {item.children.length > 0 && !isFolded && branch(item.children)}
          </li>
        );
      })}
    </ul>
  );

  const scroller = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  // Open centred on the top box, which sits in the middle of a wide tree.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
  }, []);
  const fit = () => {
    const el = scroller.current;
    if (!el) return;
    const natural = el.scrollWidth / zoom;
    setZoom(Math.max(0.4, Math.min(1, (el.clientWidth - 8) / natural)));
  };
  const step = (by: number) => setZoom((z) => Math.round(Math.max(0.4, Math.min(1.5, z + by)) * 10) / 10);

  return (
    <div className="relative">
      <div className="absolute right-1 top-0 z-[2] inline-flex items-center gap-0.5 rounded-lg border border-border bg-[var(--led-surface)] p-0.5 text-[12px] shadow-[var(--led-shadow-sm)]" role="group" aria-label="Zoom">
        <button type="button" className="rounded-md px-2 py-0.5 hover:bg-secondary" onClick={() => step(-0.1)} aria-label="Zoom out">−</button>
        <span className="w-10 text-center tabular-nums text-muted-foreground">{Math.round(zoom * 100)}%</span>
        <button type="button" className="rounded-md px-2 py-0.5 hover:bg-secondary" onClick={() => step(0.1)} aria-label="Zoom in">+</button>
        <button type="button" className="rounded-md px-2 py-0.5 font-medium hover:bg-secondary" onClick={fit}>Fit</button>
      </div>
      <div ref={scroller} className="overflow-x-auto pb-2 pt-9" role="tree" aria-label={label}>
        <div className="orgchart px-2 py-1" style={{ zoom }}>{branch(roots)}</div>
      </div>
    </div>
  );
}

export function FlagChips({ flags }: { flags: OrgChartFlag[] }) {
  if (!flags.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1">
      {flags.map((f) => (
        <span
          key={f.text}
          className={`rounded px-1.5 py-px text-[10.5px] font-semibold ${f.tone === 'warn'
            ? 'bg-[var(--led-warning-tint)] text-[var(--led-warning)]'
            : 'bg-[var(--led-info-tint)] text-[var(--led-info)]'}`}
        >
          {f.text}
        </span>
      ))}
    </div>
  );
}

export function NodeIcon({ kind, entityType, className = 'h-3.5 w-3.5' }: { kind: OrgChartNode['kind']; entityType?: string | null; className?: string }) {
  if (kind === 'person') return <UserIcon className={className} strokeWidth={2} />;
  if (kind === 'name') return <DocumentTextIcon className={className} strokeWidth={2} />;
  if (entityType === 'trust') return <BuildingLibraryIcon className={className} strokeWidth={2} />;
  return <BuildingOfficeIcon className={className} strokeWidth={2} />;
}

export type NodeTone = 'borrower' | 'guarantor' | 'plain';

const TONE_BAR: Record<NodeTone, string> = {
  borrower: 'before:bg-[var(--led-accent)]',
  guarantor: 'before:bg-[var(--led-violet)]',
  plain: 'before:bg-transparent',
};

/**
 * One person / entity / name-only party. Solid border = a party to the loan;
 * dashed = on the entity's record only. A person with a record opens their
 * guarantees (`onPerson`); an entity's name links to its page.
 */
export function NodeCard({ node, tone = 'plain', onPerson, footer }: {
  node: OrgChartNode;
  tone?: NodeTone;
  onPerson?: (contactId: string, name: string) => void;
  footer?: ReactNode;
}) {
  const href = recordHref(node.record_type, node.record_id);
  const personClick = node.kind === 'person' && node.record_id && onPerson ? () => onPerson(node.record_id!, node.name) : null;
  return (
    <div
      role="treeitem"
      aria-label={`${node.name}, ${node.roles.join(', ')}`}
      className={`relative w-[210px] overflow-hidden rounded-xl border px-3 pb-2.5 pt-2 text-left before:absolute before:inset-x-0 before:top-0 before:h-[3px] ${TONE_BAR[tone]} ${node.on_loan
        ? 'border-[var(--led-line-strong)] bg-[var(--led-surface)] shadow-[var(--led-shadow-sm)]'
        : 'border-dashed border-[var(--led-line-strong)] bg-[var(--led-bg)]'}`}
    >
      <div className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--led-muted)]">
        <NodeIcon kind={node.kind} entityType={node.entity_type} className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate" title={node.roles.join(' · ')}>{node.roles.join(' · ')}</span>
      </div>
      <div className="mt-0.5 text-[13.5px] font-semibold leading-snug text-foreground">
        {personClick ? (
          <button type="button" onClick={personClick} className="text-left hover:text-[var(--led-info)] hover:underline" title="See what they guarantee">
            {node.name}
          </button>
        ) : href ? (
          <Link to={href} className="hover:text-[var(--led-info)] hover:underline">{node.name}</Link>
        ) : node.name}
      </div>
      {node.detail && <div className="mt-0.5 text-[11.5px] text-[var(--led-muted)]">{node.detail}</div>}
      <FlagChips flags={node.flags} />
      {footer}
    </div>
  );
}
