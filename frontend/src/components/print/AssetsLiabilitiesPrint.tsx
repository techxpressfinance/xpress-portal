import type { CSSProperties, ReactNode } from 'react';
import XpressPrintHeader from './XpressPrintHeader';
import { A4_PRINT_WIDTH_PX, PRINT_INSET } from '../../lib/printPage';
import { formatDate } from '../../lib/utils';
import { money, type AssetsLiabilities, type MonthlySummary, type SheetGroup } from '../../lib/financialPosition';

/**
 * The statement of assets & liabilities as a lender reads it: assets on the
 * left, liabilities on the right, a total under each and the net position as
 * the closing line. Captured by html2pdf, so styles are inline and every row
 * is its own block-level `break-inside-avoid` wrapper — the two columns are
 * zipped row by row rather than laid out as two tall flex columns, which
 * html2pdf can't break between pages.
 */

const NAVY = '#0d1f3c';
const INK = '#111827';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';
const RULE = '#cbd5e1';
const SANS = 'Inter, "Helvetica Neue", Helvetica, Arial, sans-serif';
const AMOUNT_W = 92;

type Cell =
  | { type: 'head'; title: string; total: number }
  | { type: 'line'; label: string; detail: string; amount: number | null }
  | { type: 'nil' }
  | { type: 'blank' };

function cells(groups: SheetGroup[]): Cell[] {
  const out: Cell[] = [];
  for (const g of groups) {
    out.push({ type: 'head', title: g.title, total: g.lines.reduce((n, l) => n + (l.amount ?? 0), 0) });
    if (g.lines.length === 0) out.push({ type: 'nil' });
    for (const l of g.lines) out.push({ type: 'line', label: l.label, detail: l.detail, amount: l.amount });
  }
  return out;
}

const amountStyle: CSSProperties = { width: AMOUNT_W, flex: 'none', textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };

function Half({ cell, side }: { cell: Cell; side: 'left' | 'right' }) {
  const pad: CSSProperties = side === 'left' ? { paddingRight: 12 } : { paddingLeft: 12 };
  const wrap: CSSProperties = { flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 10, ...pad };
  if (cell.type === 'blank') return <div style={wrap} />;
  if (cell.type === 'head') {
    return (
      <div style={{ ...wrap, paddingTop: 7, paddingBottom: 2, borderBottom: `1px solid ${RULE}` }}>
        <div style={{ flex: 1, fontSize: 8.5, fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase', color: NAVY }}>{cell.title}</div>
        <div style={{ ...amountStyle, fontSize: 8.5, fontWeight: 700, color: cell.total ? NAVY : MUTED }}>{cell.total ? money(cell.total) : ''}</div>
      </div>
    );
  }
  if (cell.type === 'nil') {
    return (
      <div style={{ ...wrap, paddingTop: 3, paddingBottom: 3, borderBottom: `1px solid ${LINE}` }}>
        <div style={{ flex: 1, fontSize: 9.5, color: MUTED, fontStyle: 'italic' }}>Nil</div>
        <div style={{ ...amountStyle, fontSize: 9.5, color: MUTED }}>—</div>
      </div>
    );
  }
  return (
    <div style={{ ...wrap, paddingTop: 3, paddingBottom: 3, borderBottom: `1px solid ${LINE}` }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 10, fontWeight: 600, color: INK, wordBreak: 'break-word' }}>{cell.label}</div>
        {cell.detail && <div style={{ fontSize: 8.5, color: MUTED, marginTop: 1, wordBreak: 'break-word' }}>{cell.detail}</div>}
      </div>
      <div style={{ ...amountStyle, fontSize: 10, color: INK }}>{cell.amount != null ? money(cell.amount) : '—'}</div>
    </div>
  );
}

/** Row by row: assets left, liabilities right, totals, then the net position. */
export function AssetsLiabilitiesTable({ sheet }: { sheet: AssetsLiabilities }) {
  const left = cells(sheet.assets);
  const right = cells(sheet.liabilities);
  const rows = Math.max(left.length, right.length);
  const divider = `1.5px solid ${NAVY}`;
  const negative = sheet.totals.net < 0;
  return (
    <div style={{ fontFamily: SANS, color: INK }}>
      <div className="break-inside-avoid" style={{ paddingTop: 10 }}>
        <div style={{ display: 'flex', background: NAVY, color: '#fff' }}>
          {(['Assets', 'Liabilities'] as const).map((h, i) => (
            <div key={h} style={{ flex: 1, display: 'flex', padding: '6px 12px', fontSize: 10, fontWeight: 700, letterSpacing: '0.14em', textTransform: 'uppercase', borderLeft: i ? '1px solid #33476b' : undefined }}>
              <div style={{ flex: 1 }}>{h}</div>
              <div style={{ ...amountStyle, width: 'auto' }}>$</div>
            </div>
          ))}
        </div>
      </div>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="break-inside-avoid" style={{ display: 'flex' }}>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', paddingLeft: 12, borderRight: `1px solid ${RULE}` }}>
            <Half cell={left[i] ?? { type: 'blank' }} side="left" />
          </div>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', paddingRight: 12 }}>
            <Half cell={right[i] ?? { type: 'blank' }} side="right" />
          </div>
        </div>
      ))}
      <div className="break-inside-avoid" style={{ paddingTop: 2 }}>
        <div style={{ display: 'flex', borderTop: divider, borderBottom: `1px solid ${RULE}`, background: '#f1f4f9' }}>
          {([['Total assets', sheet.totals.assets], ['Total liabilities', sheet.totals.liabilities]] as const).map(([label, value], i) => (
            <div key={label} style={{ flex: 1, display: 'flex', alignItems: 'baseline', padding: '7px 12px', fontSize: 11, fontWeight: 700, borderLeft: i ? `1px solid ${RULE}` : undefined }}>
              <div style={{ flex: 1 }}>{label}</div>
              <div style={amountStyle}>{money(value)}</div>
            </div>
          ))}
        </div>
        {/* The closing line — what the lender reads first. */}
        <div style={{ display: 'flex', alignItems: 'baseline', marginTop: 6, padding: '10px 12px', background: NAVY, color: '#fff' }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: '0.04em' }}>NET POSITION</div>
            <div style={{ fontSize: 8.5, color: '#b6c2d6', marginTop: 1 }}>Total assets {money(sheet.totals.assets)} less total liabilities {money(sheet.totals.liabilities)}</div>
          </div>
          <div style={{ fontSize: 16, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: negative ? '#fca5a5' : '#fff' }}>
            {negative ? `−${money(-sheet.totals.net)}` : money(sheet.totals.net)}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Monthly figures beside the statement — never counted in the net position. */
export function MonthlyStrip({ m }: { m: MonthlySummary }) {
  const items: [string, number | null][] = [
    ['Loan repayments', m.repayments || null],
    ['Living expenses', m.living],
    ['Rent', m.rent],
    ['Rental income', m.rental || null],
  ];
  const shown = items.filter(([, v]) => v != null);
  if (!shown.length) return null;
  return (
    <div className="break-inside-avoid" style={{ paddingTop: 10, fontFamily: SANS }}>
      <div style={{ display: 'flex', border: `1px solid ${RULE}` }}>
        {shown.map(([label, v], i) => (
          <div key={label} style={{ flex: 1, padding: '6px 10px', borderLeft: i ? `1px solid ${RULE}` : undefined }}>
            <div style={{ fontSize: 7.5, fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase', color: MUTED }}>{label}</div>
            <div style={{ fontSize: 11, fontWeight: 600, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>{money(v)}<span style={{ fontSize: 8.5, color: MUTED, fontWeight: 400 }}> /month</span></div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Para({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <div className="break-inside-avoid" style={{ fontSize: 9.5, color: '#374151', paddingTop: 6, whiteSpace: 'pre-wrap', ...style }}>{children}</div>;
}

/** The whole document, for the standalone PDF download. Rendered off-screen. */
export default function AssetsLiabilitiesDocument({ id, name, sheet, monthly, notes }: {
  id: string;
  name: string;
  sheet: AssetsLiabilities;
  monthly: MonthlySummary;
  notes: string | null;
}) {
  const sigLine = (label: string) => (
    <div style={{ flex: 1, display: 'flex', gap: 16 }}>
      <div style={{ flex: 2 }}><div style={{ borderBottom: `1px solid ${INK}`, height: 22 }} /><div style={{ fontSize: 8.5, color: MUTED, paddingTop: 3 }}>{label}</div></div>
      <div style={{ flex: 1 }}><div style={{ borderBottom: `1px solid ${INK}`, height: 22 }} /><div style={{ fontSize: 8.5, color: MUTED, paddingTop: 3 }}>Date</div></div>
    </div>
  );
  return (
    <div style={{ position: 'absolute', left: -10000, top: 0 }} aria-hidden>
      <div id={id} style={{ width: A4_PRINT_WIDTH_PX.portrait, background: '#fff', color: INK, fontFamily: SANS, lineHeight: 1.35, overflow: 'hidden' }}>
        <XpressPrintHeader eyebrow="Statement of Assets & Liabilities" title={name} />
        <div style={{ padding: `0 ${PRINT_INSET}px 18px` }}>
          <div className="break-inside-avoid" style={{ display: 'flex', gap: 24, paddingTop: 10, fontSize: 10 }}>
            <div><span style={{ color: MUTED }}>Name: </span><strong>{name}</strong></div>
            <div><span style={{ color: MUTED }}>As at: </span><strong>{formatDate(new Date())}</strong></div>
          </div>
          <MonthlyStrip m={monthly} />
          <AssetsLiabilitiesTable sheet={sheet} />
          <Para style={{ fontSize: 8, color: MUTED }}>Credit cards are counted at their full limit. Monthly figures are shown for servicing and are not part of the net position.</Para>
          {notes && (
            <div className="break-inside-avoid" style={{ paddingTop: 8 }}><div style={{ border: `1px solid ${RULE}`, padding: '6px 10px' }}>
              <div style={{ fontSize: 8.5, fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase', color: NAVY }}>Notes for the application</div>
              <div style={{ fontSize: 9.5, paddingTop: 3, whiteSpace: 'pre-wrap' }}>{notes}</div>
            </div></div>
          )}
          {/* The declaration and its signature lines stay on one page. */}
          <div className="break-inside-avoid" style={{ paddingTop: 12 }}>
            <div style={{ fontSize: 9.5, color: '#374151' }}>I / We certify that all assets listed above are owned solely by me / us unless otherwise indicated.</div>
            <div style={{ fontSize: 9.5, color: '#374151', paddingTop: 2 }}>I / We declare that the information given on this form is true and correct.</div>
            <div style={{ display: 'flex', gap: 32, paddingTop: 6 }}>
              {sigLine('Signed')}
              {sigLine('Signed')}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
