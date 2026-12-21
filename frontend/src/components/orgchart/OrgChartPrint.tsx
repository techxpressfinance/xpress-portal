import type { CSSProperties } from 'react';
import XpressPrintHeader from '../print/XpressPrintHeader';
import { A4_PRINT_WIDTH_PX, PRINT_INSET } from '../../lib/printPage';
import { formatDate } from '../../lib/utils';
import { LOAN_TYPE_LABELS } from '../../lib/constants';
import type { ApplicationStructure, ExposureGroup, ExposureLoan, OrgChartNode } from '../../types';
import { activeGuaranteed, money } from './format';

/*
 * PDF layouts for the org charts. A wide tree can't be printed as drawn — the
 * PDF engine crops anything past the page width — so the structure prints as an
 * indented outline and guarantees print as tables. Inline styles only: the
 * capture doesn't read Tailwind's colour functions.
 */

const SANS = "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
const INK = '#111827';
const MUTED = '#6b7280';
const LINE = '#d9dde5';
const BAND = '#1f2a44';
const page = (width: number): CSSProperties => ({
  width, overflow: 'hidden', background: '#fff', color: INK, fontFamily: SANS, fontSize: 10, lineHeight: 1.4,
});

function OffScreen({ id, width, children }: { id: string; width: number; children: React.ReactNode }) {
  return (
    <div style={{ position: 'absolute', left: -10000, top: 0 }} aria-hidden>
      <div id={id} style={page(width)}>{children}</div>
    </div>
  );
}

function OutlineNode({ node, depth }: { node: OrgChartNode; depth: number }) {
  const flags = node.flags.map((f) => f.text).join(', ');
  return (
    <div style={{ marginLeft: depth ? 14 : 0, borderLeft: depth ? `1.5px solid ${LINE}` : 'none', paddingLeft: depth ? 10 : 0 }}>
      <div className="break-inside-avoid" style={{ padding: '3px 0' }}>
        <span style={{ fontSize: 8, fontWeight: 700, letterSpacing: 0.5, textTransform: 'uppercase', color: MUTED }}>
          {node.roles.join(' · ')}
        </span>
        <div>
          <span style={{ fontWeight: 700, fontSize: 10.5, fontStyle: node.on_loan ? 'normal' : 'italic' }}>{node.name}</span>
          {node.detail && <span style={{ color: MUTED }}>{`  ·  ${node.detail}`}</span>}
          {!node.on_loan && <span style={{ color: MUTED }}>{'  ·  on record, not a party'}</span>}
          {flags && <span style={{ color: '#92400e', fontWeight: 600 }}>{`  ·  ${flags}`}</span>}
        </div>
      </div>
      {node.children.map((c) => <OutlineNode key={c.key} node={c} depth={depth + 1} />)}
    </div>
  );
}

function Band({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ background: BAND, color: '#fff', fontSize: 10.5, fontWeight: 700, letterSpacing: 0.5, textTransform: 'uppercase', padding: '5px 8px', margin: '12px 0 6px' }}>
      {children}
    </div>
  );
}

export function StructurePrint({ id, data, borrowerName }: { id: string; data: ApplicationStructure; borrowerName: string }) {
  const { loan } = data;
  const subtitle = [
    money(loan.amount), LOAN_TYPE_LABELS[loan.loan_type] ?? loan.loan_type, loan.lender_name, loan.status_label,
  ].filter(Boolean).join('  ·  ');
  return (
    <OffScreen id={id} width={A4_PRINT_WIDTH_PX.portrait}>
      <XpressPrintHeader eyebrow="Loan structure" title={borrowerName} subtitle={subtitle} />
      <div style={{ padding: `0 ${PRINT_INSET}px 16px` }}>
        <Band>Borrower</Band>
        <OutlineNode node={data.borrower} depth={0} />
        <Band>Guarantors</Band>
        {data.guarantors.length === 0
          ? <div style={{ color: MUTED, fontStyle: 'italic' }}>No guarantors on this loan.</div>
          : data.guarantors.map((g) => <div key={g.key} style={{ marginBottom: 6 }}><OutlineNode node={g} depth={0} /></div>)}
        <div style={{ marginTop: 14, color: MUTED, fontSize: 8.5 }}>
          Italic names are on the entity's record but are not parties to this loan.
        </div>
      </div>
    </OffScreen>
  );
}

const th: CSSProperties = { padding: '4px 6px', textAlign: 'left', fontWeight: 700, fontSize: 8.5, background: '#eef1f6', borderBottom: `1px solid ${LINE}` };
const td: CSSProperties = { padding: '4px 6px', fontSize: 9, borderBottom: `1px solid ${LINE}`, verticalAlign: 'top' };

function LoanTable({ loans, showBorrower }: { loans: ExposureLoan[]; showBorrower: boolean }) {
  return (
    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
      <thead>
        <tr>
          {showBorrower && <th style={th}>Borrower</th>}
          <th style={th}>Capacity</th>
          <th style={th}>Lender</th>
          <th style={{ ...th, textAlign: 'right' }}>Amount</th>
          <th style={th}>Start</th>
          <th style={th}>Expiry</th>
          <th style={th}>Status</th>
          <th style={th}>Arranged</th>
        </tr>
      </thead>
      <tbody>
        {loans.map((l) => (
          <tr key={l.key} className="break-inside-avoid">
            {showBorrower && <td style={td}>{l.borrower_name}</td>}
            <td style={td}>{l.capacity}</td>
            <td style={td}>{l.lender_name || '—'}</td>
            <td style={{ ...td, textAlign: 'right' }}>{money(l.amount)}</td>
            <td style={td}>{l.start_date ? formatDate(l.start_date) : '—'}</td>
            <td style={td}>{l.closure ? `${l.closure} ${l.closed_on ? formatDate(l.closed_on) : '— date not set'}` : l.end_date ? formatDate(l.end_date) : '—'}</td>
            <td style={td}>{l.status_label}</td>
            <td style={td}>{l.ours ? 'Us' : 'Elsewhere'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Subtotal({ label, amount, strong = false }: { label: string; amount: number; strong?: boolean }) {
  return (
    <div className="break-inside-avoid" style={{ display: 'flex', justifyContent: 'flex-end', gap: 12, padding: '4px 6px', fontWeight: 700, fontSize: strong ? 11 : 9 }}>
      <span>{label}</span><span>{money(amount)}</span>
    </div>
  );
}

/** A person's guarantees, entity by entity, as filtered on screen. */
export function ExposurePrint({ id, name, groups, scope }: { id: string; name: string; groups: ExposureGroup[]; scope: string }) {
  const total = groups.reduce((sum, g) => sum + activeGuaranteed(g.loans), 0);
  return (
    <OffScreen id={id} width={A4_PRINT_WIDTH_PX.landscape}>
      <XpressPrintHeader eyebrow="Guarantee exposure" title={name} subtitle={scope} />
      <div style={{ padding: `0 ${PRINT_INSET}px 16px` }}>
        {groups.filter((g) => g.loans.length || g.links.length).map((g) => (
          <div key={g.key} style={{ marginBottom: 10 }}>
            <Band>{g.name}{g.detail ? `  ·  ${g.detail}` : ''}</Band>
            {g.links.length > 0 && <div style={{ color: MUTED, marginBottom: 4 }}>Linked as: {g.links.join('; ')}</div>}
            {g.loans.length === 0
              ? <div style={{ color: MUTED, fontStyle: 'italic' }}>No guarantees on file.</div>
              : <><LoanTable loans={g.loans} showBorrower={false} /><Subtotal label="Active guaranteed" amount={activeGuaranteed(g.loans)} /></>}
          </div>
        ))}
        <Subtotal label="Total active guaranteed" amount={total} strong />
      </div>
    </OffScreen>
  );
}

/** An entity's guarantors, person by person. */
export function EntityGuarantorsPrint({ id, entityName, detail, people }: {
  id: string; entityName: string; detail: string; people: { person: { id: string; name: string }; loans: ExposureLoan[] }[];
}) {
  return (
    <OffScreen id={id} width={A4_PRINT_WIDTH_PX.landscape}>
      <XpressPrintHeader eyebrow="Guarantors" title={entityName} subtitle={detail} />
      <div style={{ padding: `0 ${PRINT_INSET}px 16px` }}>
        {people.map((p) => (
          <div key={p.person.id} style={{ marginBottom: 10 }}>
            <Band>{p.person.name}</Band>
            <LoanTable loans={p.loans} showBorrower />
            <Subtotal label="Active guaranteed" amount={activeGuaranteed(p.loans)} />
          </div>
        ))}
      </div>
    </OffScreen>
  );
}
