import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './ui';
import {
  ALL_LENDER_COPY_SECTIONS, LENDER_COPY_SECTIONS, LOW_DOC_SECTIONS, parseLenderCopySections, type LenderCopySection,
} from '../lib/lenderCopy';

/** Pick what the lender gets, then download it. Opens on the sections last
 *  used for this application. */
export default function LenderCopyDialog({ saved, downloading, onDownload, onClose }: {
  saved: string | null | undefined;
  downloading: boolean;
  onDownload: (sections: LenderCopySection[]) => void;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState<LenderCopySection[]>(() => parseLenderCopySections(saved));
  const toggle = (key: LenderCopySection) =>
    setChosen((prev) => ALL_LENDER_COPY_SECTIONS.filter((k) => (k === key ? !prev.includes(k) : prev.includes(k))));

  const quickPicks: [string, LenderCopySection[]][] = [
    ['Select all', ALL_LENDER_COPY_SECTIONS],
    ['Low doc', LOW_DOC_SECTIONS],
    ['Clear all', []],
  ];

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={() => { if (!downloading) onClose(); }} />
      <div role="dialog" aria-modal="true" aria-labelledby="lender-copy-title" className="relative w-full max-w-md rounded-2xl bg-background border border-border p-6 shadow-xl">
        <h3 id="lender-copy-title" className="text-[17px] font-semibold text-foreground mb-1">Lender copy</h3>
        <p className="text-[13px] text-muted-foreground mb-4">
          Tick what this lender needs. Your notes, approval conditions and referrer details are never included.
        </p>
        <div className="flex items-center gap-4 mb-3">
          {quickPicks.map(([label, sections]) => (
            <button
              key={label}
              type="button"
              disabled={downloading}
              title={label === 'Low doc' ? 'Everything except income, expenses, and assets & liabilities' : undefined}
              className="text-[12px] font-medium text-primary hover:underline disabled:opacity-50"
              onClick={() => setChosen(sections)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="max-h-80 overflow-y-auto space-y-1 mb-4">
          {LENDER_COPY_SECTIONS.map((s) => (
            <label key={s.key} className="flex items-center gap-3 rounded-xl px-3 py-2 cursor-pointer hover:bg-secondary transition-colors">
              <input
                type="checkbox"
                className="h-4 w-4 accent-primary"
                checked={chosen.includes(s.key)}
                disabled={downloading}
                onChange={() => toggle(s.key)}
              />
              <span className="text-[14px] text-foreground">{s.label}</span>
            </label>
          ))}
        </div>
        <div className="flex gap-3 justify-end">
          <Button variant="secondary" size="md" disabled={downloading} onClick={onClose}>Cancel</Button>
          <Button variant="primary" size="md" loading={downloading} disabled={downloading || chosen.length === 0} onClick={() => onDownload(chosen)}>
            Download PDF
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
