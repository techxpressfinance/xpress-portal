import type { CSSProperties, ReactNode } from 'react';
import XpressPrintHeader from './XpressPrintHeader';
import { A4_PRINT_WIDTH_PX, PRINT_INSET } from '../../lib/printPage';
import { formatDate } from '../../lib/utils';
import { money, type AssetsLiabilities, type MonthlySummary, type SheetGroup, type SheetLine } from '../../lib/financialPosition';

/**
 * The statement of assets & liabilities as a lender reads it: assets on the
 * left, liabilities on the right, a total under each and the net position as
 * the closing line. Captured by html2pdf, so styles are inline.
 *
 * Page breaks: the two columns are independent block columns. html2pdf
 * measures every `break-inside-avoid` element in document order and inserts a
 * spacer before one that would straddle a page — inside its own column, so it
 * pushes only that column's later lines. (A spacer that lands as a direct
 * grid/flex child is what breaks avoidance; nothing here is avoided as a
 * flex child — each column is a block container.)
 *
 * No `font-variant-numeric: tabular-nums` anywhere: html2canvas measures the
 * text with tabular figures but paints proportional ones, leaving a gap after
 * every "1" ("$1,01 4,400").
 */

const NAVY = '#0d1f3c';
const INK = '#111827';
const INK_2 = '#374151';
const MUTED = '#6b7280';
const LINE = '#e8ebf0';
const RULE = '#cfd6e1';
const TINT = '#f3f5f9';
const SANS = 'Inter, "Helvetica Neue", Helvetica, Arial, sans-serif';
const COL_PAD = 14;
const AMOUNT_W = 96;

const amount: CSSProperties = { width: AMOUNT_W, flex: 'none', textAlign: 'right', whiteSpace: 'nowrap' };

function GroupHead({ group }: { group: SheetGroup }) {
  const total = group.lines.reduce((n, l) => n + (l.amount ?? 0), 0);
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, paddingTop: 10, paddingBottom: 3, borderBottom: `1px solid ${RULE}` }}>
      <div style={{ flex: 1, fontSize: 8, fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase', color: NAVY }}>{group.title}</div>
      <div style={{ ...amount, fontSize: 8.5, fontWeight: 700, color: total ? NAVY : MUTED }}>{total ? money(total) : ''}</div>
    </div>
  );
}

function Line({ line }: { line: SheetLine | null }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, paddingTop: 4, paddingBottom: 4, borderBottom: `1px solid ${LINE}` }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        {line ? (
          <>
            <div style={{ fontSize: 9.5, fontWeight: 600, color: INK, lineHeight: 1.3, wordBreak: 'break-word' }}>{line.label}</div>
            {line.detail && <div style={{ fontSize: 8, color: MUTED, lineHeight: 1.4, marginTop: 1, wordBreak: 'break-word' }}>{line.detail}</div>}
          </>
        ) : (
          <div style={{ fontSize: 9, color: MUTED, fontStyle: 'italic', lineHeight: 1.3 }}>Nil</div>
        )}
      </div>
      <div style={{ ...amount, fontSize: 9.5, lineHeight: 1.3, color: line ? INK : MUTED }}>
        {line ? (line.amount != null ? money(line.amount) : '—') : '—'}
      </div>
    </div>
  );
}

/** One side of the statement. A heading always travels with its first line. */
function Column({ groups, side }: { groups: SheetGroup[]; side: 'left' | 'right' }) {
  return (
    <div style={{ flex: 1, minWidth: 0, padding: `0 ${COL_PAD}px 6px`, borderLeft: side === 'right' ? `1px solid ${RULE}` : undefined }}>
      {groups.map((g) => {
        const [first, ...rest] = g.lines;
        return (
          <div key={g.title}>
            <div className="break-inside-avoid">
              <GroupHead group={g} />
              <Line line={first ?? null} />
            </div>
            {rest.map((l) => (
              <div key={l.key} className="break-inside-avoid"><Line line={l} /></div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** A two-cell band — the column heads and the totals share it so every $
 *  figure sits on the same right edge. */
function Band({ cells, style, cellStyle, divider = RULE }: { cells: [ReactNode, ReactNode][]; style?: CSSProperties; cellStyle?: CSSProperties; divider?: string }) {
  return (
    <div style={{ display: 'flex', ...style }}>
      {cells.map(([label, value], i) => (
        <div key={i} style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 10, padding: `0 ${COL_PAD}px`, borderLeft: i ? `1px solid ${divider}` : undefined, ...cellStyle }}>
          <div style={{ flex: 1 }}>{label}</div>
          <div style={amount}>{value}</div>
        </div>
      ))}
    </div>
  );
}

/** Assets left, liabilities right, totals, then the net position. */
export function AssetsLiabilitiesTable({ sheet }: { sheet: AssetsLiabilities }) {
  const negative = sheet.totals.net < 0;
  return (
    <div style={{ fontFamily: SANS, color: INK, paddingTop: 14 }}>
      <div className="break-inside-avoid">
        <Band
          cells={[['Assets', '$'], ['Liabilities', '$']]}
          style={{ background: NAVY, color: '#fff' }}
          divider="#2b3f63"
          cellStyle={{ paddingTop: 7, paddingBottom: 7, fontSize: 9.5, fontWeight: 700, letterSpacing: '0.14em', textTransform: 'uppercase' }}
        />
      </div>
      <div style={{ display: 'flex', borderBottom: `1.5px solid ${NAVY}` }}>
        <Column groups={sheet.assets} side="left" />
        <Column groups={sheet.liabilities} side="right" />
      </div>
      <div className="break-inside-avoid">
        <Band
          cells={[['Total assets', money(sheet.totals.assets)], ['Total liabilities', money(sheet.totals.liabilities)]]}
          style={{ background: TINT, borderBottom: `1px solid ${RULE}` }}
          cellStyle={{ paddingTop: 8, paddingBottom: 8, fontSize: 10.5, fontWeight: 700 }}
        />
        {/* The closing line — what the lender reads first. */}
        <div style={{ paddingTop: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, padding: `12px ${COL_PAD}px`, background: NAVY, color: '#fff' }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11.5, fontWeight: 700, letterSpacing: '0.12em' }}>NET POSITION</div>
              <div style={{ fontSize: 8, color: '#aab6cc', marginTop: 2 }}>
                Total assets {money(sheet.totals.assets)} less total liabilities {money(sheet.totals.liabilities)}
              </div>
            </div>
            <div style={{ fontSize: 17, fontWeight: 700, color: negative ? '#fca5a5' : '#fff', whiteSpace: 'nowrap' }}>
              {negative ? `−${money(-sheet.totals.net)}` : money(sheet.totals.net)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Monthly figures beside the statement — never counted in the net position. */
export function MonthlyStrip({ m }: { m: MonthlySummary }) {
  const shown = ([
    ['Loan repayments', m.repayments || null],
    ['Living expenses', m.living],
    ['Rent', m.rent],
    ['Rental income', m.rental || null],
  ] as [string, number | null][]).filter(([, v]) => v != null);
  if (!shown.length) return null;
  return (
    <div className="break-inside-avoid" style={{ paddingTop: 12, fontFamily: SANS }}>
      <div style={{ fontSize: 7.5, fontWeight: 700, letterSpacing: '0.14em', textTransform: 'uppercase', color: MUTED, paddingBottom: 4 }}>
        Monthly commitments &amp; income <span style={{ fontWeight: 400, letterSpacing: 0, textTransform: 'none' }}>· for servicing, not part of the net position</span>
      </div>
      <div style={{ display: 'flex', border: `1px solid ${RULE}`, background: TINT }}>
        {shown.map(([label, v], i) => (
          <div key={label} style={{ flex: 1, padding: '6px 12px', borderLeft: i ? `1px solid ${RULE}` : undefined }}>
            <div style={{ fontSize: 8, color: MUTED }}>{label}</div>
            <div style={{ fontSize: 11, fontWeight: 700, marginTop: 1, color: INK }}>
              {money(v)}<span style={{ fontSize: 8, color: MUTED, fontWeight: 400 }}> / month</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function SignatureLine({ label }: { label: string }) {
  return (
    <div style={{ flex: 1, display: 'flex', gap: 14 }}>
      <div style={{ flex: 2 }}>
        <div style={{ borderBottom: `1px solid ${INK}`, height: 24 }} />
        <div style={{ fontSize: 8, color: MUTED, paddingTop: 3 }}>{label}</div>
      </div>
      <div style={{ flex: 1 }}>
        <div style={{ borderBottom: `1px solid ${INK}`, height: 24 }} />
        <div style={{ fontSize: 8, color: MUTED, paddingTop: 3 }}>Date</div>
      </div>
    </div>
  );
}

/** The whole document, for the standalone PDF download. Rendered off-screen. */
export default function AssetsLiabilitiesDocument({ id, name, sheet, monthly, notes }: {
  id: string;
  name: string;
  sheet: AssetsLiabilities;
  monthly: MonthlySummary;
  notes: string | null;
}) {
  return (
    <div style={{ position: 'absolute', left: -10000, top: 0 }} aria-hidden>
      <div id={id} style={{ width: A4_PRINT_WIDTH_PX.portrait, background: '#fff', color: INK, fontFamily: SANS, lineHeight: 1.35, overflow: 'hidden' }}>
        <XpressPrintHeader eyebrow="Statement of Assets & Liabilities" title={name} />
        <div style={{ padding: `0 ${PRINT_INSET}px 20px` }}>
          <div className="break-inside-avoid" style={{ paddingTop: 14 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 24, paddingBottom: 8, borderBottom: `1px solid ${LINE}`, fontSize: 9.5 }}>
              <div style={{ flex: 1 }}><span style={{ color: MUTED }}>Name </span><strong>{name}</strong></div>
              <div><span style={{ color: MUTED }}>As at </span><strong>{formatDate(new Date())}</strong></div>
            </div>
          </div>
          <MonthlyStrip m={monthly} />
          <AssetsLiabilitiesTable sheet={sheet} />
          <div className="break-inside-avoid" style={{ paddingTop: 6, fontSize: 7.5, color: MUTED }}>
            Credit cards are counted at their full limit. Secured loans are shown once, against the asset they are secured on.
          </div>
          {notes && (
            <div className="break-inside-avoid" style={{ paddingTop: 12 }}>
              <div style={{ borderLeft: `3px solid ${NAVY}`, background: TINT, padding: '8px 12px' }}>
                <div style={{ fontSize: 7.5, fontWeight: 700, letterSpacing: '0.14em', textTransform: 'uppercase', color: NAVY }}>Notes for the application</div>
                <div style={{ fontSize: 9.5, color: INK_2, paddingTop: 3, whiteSpace: 'pre-wrap' }}>{notes}</div>
              </div>
            </div>
          )}
          {/* The declaration and its signature lines stay on one page. */}
          <div className="break-inside-avoid" style={{ paddingTop: 12 }}>
            <div style={{ borderTop: `1px solid ${LINE}`, paddingTop: 8 }}>
              <div style={{ fontSize: 7.5, fontWeight: 700, letterSpacing: '0.14em', textTransform: 'uppercase', color: NAVY }}>Declaration</div>
              <div style={{ fontSize: 9, color: INK_2, paddingTop: 4 }}>I / We certify that all assets listed above are owned solely by me / us unless otherwise indicated.</div>
              <div style={{ fontSize: 9, color: INK_2, paddingTop: 2 }}>I / We declare that the information given on this form is true and correct.</div>
              <div style={{ display: 'flex', gap: 36, paddingTop: 8 }}>
                <SignatureLine label="Signed" />
                <SignatureLine label="Signed" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
