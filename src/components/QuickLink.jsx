import { useState } from "react";
import { Anchor } from "lucide-react";
import { C } from "../lib/theme";
import { fmt, fmtDate, displayAccountName } from "../lib/format";
import { isNegative } from "../lib/decimal";
import { quickLinkMatches, quickLinkModeFor, QUICK_LINK_MODES } from "../lib/matching";
import { buildQuickLinkOperations } from "../lib/ledgerOperations";
import { dateOutsideTaxYear } from "../lib/isa";
import { AccountPicker } from "./AccountPicker";
import { ModalShell, Field, miniInput } from "./ui";

// Links every unmatched entry of one account with a given description to
// another account (typically an income or expense one) in one go. The list
// shown is exactly what will be linked.
export function QuickLink({ account, accounts, symbols, groupLevels, records, activeTaxYearStart, onClose, onLink, onNewAccount }) {
  const [mode, setMode] = useState("contains");
  const [text, setText] = useState("");
  const [targetId, setTargetId] = useState("");
  const [busy, setBusy] = useState(false);

  const found = quickLinkMatches(records, account.id, mode, text);
  // The backend refuses a new line outside the tax year, and with it the
  // whole batch, so those are left out up front.
  const lines = found.filter((l) => !dateOutsideTaxYear(l.date, activeTaxYearStart));
  const skipped = found.length - lines.length;
  // Both sides carry the same amount, so only a cash account in the same
  // currency can be the other side.
  const targets = accounts.filter((a) => a.id !== account.id && a.type !== "investment" && a.type !== "investment-parent" && a.currency === account.currency);
  const ready = lines.length > 0 && !!targetId && !busy;

  const current = QUICK_LINK_MODES.find((m) => m.key === mode);
  const anchorStart = !!current.anchorStart;
  const anchorEnd = !!current.anchorEnd;

  // One of the two toggles either side of the text. Keeps the cursor in the
  // text box when clicked.
  const anchorButton = (on, title, toggle) => (
    <button type="button" title={title} aria-label={title} aria-pressed={on} onMouseDown={(e) => e.preventDefault()} onClick={toggle} className="flex items-center justify-center rounded" style={{ width: 34, flex: "none", border: `1px solid ${on ? C.ink : C.line}`, background: on ? C.ink : "transparent" }}>
      <Anchor size={14} color={on ? C.paper : C.inkFaint} />
    </button>
  );

  async function link() {
    if (!ready) return;
    setBusy(true);
    await onLink(buildQuickLinkOperations(lines, targetId));
    onClose();
  }

  return (
    <ModalShell title="Quick link" onCancel={busy ? () => {} : onClose} wide>
      {/* not a <Field>: its <label> can't hold the radios' own labels */}
      <div style={{ marginBottom: 8 }}>
        <div style={{ fontSize: 11, color: C.inkFaint, marginBottom: 4, textTransform: "uppercase", letterSpacing: 0.5 }}>Description</div>
        <div className="flex items-center gap-2 mb-2">
          <div role="radiogroup" aria-label="Condition" className="flex rounded" style={{ border: `1px solid ${C.line}` }}>
            {QUICK_LINK_MODES.map((m) => (
              <label key={m.key} title={m.label} className="ll-segment ll-mono flex items-center justify-center cursor-pointer" style={{ position: "relative", padding: "5px 8px", fontSize: 12, background: mode === m.key ? C.ink : "transparent", color: mode === m.key ? C.paper : C.inkSoft }}>
                <input type="radio" name="quick-link-mode" aria-label={m.label} checked={mode === m.key} onChange={() => setMode(m.key)} style={{ position: "absolute", opacity: 0, pointerEvents: "none" }} />
                <span aria-hidden="true">{m.symbol}</span>
              </label>
            ))}
          </div>
          <span style={{ fontSize: 12.5, color: C.inkSoft }}>{current.label}</span>
        </div>
        <div className="flex gap-1">
          {anchorButton(anchorStart, "Anchor to the start", () => setMode(quickLinkModeFor(!anchorStart, anchorEnd)))}
          <input autoFocus aria-label="Description" placeholder={`Description ${current.label}…`} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") link(); }} style={{ ...miniInput, flex: 1 }} />
          {anchorButton(anchorEnd, "Anchor to the end", () => setMode(quickLinkModeFor(anchorStart, !anchorEnd)))}
        </div>
      </div>
      <Field label="Link to account">
        <AccountPicker accounts={targets} allAccounts={accounts} symbols={symbols} groupLevels={groupLevels} value={targetId} onChange={setTargetId} onNewAccount={(initial) => onNewAccount({ ...initial, type: "expense", currency: account.currency })} />
      </Field>

      {text.trim() && (
        <div style={{ fontSize: 13 }}>
          <div>{lines.length === 0 ? "No unmatched entries to link." : `${lines.length} unmatched ${lines.length === 1 ? "entry" : "entries"}:`}</div>
          {skipped > 0 && <div style={{ color: C.debit }}>{skipped} outside the tax year, left as they are.</div>}
          {lines.length > 0 && (
            <div style={{ maxHeight: 220, overflowY: "auto", border: `1px solid ${C.lineSoft}`, borderRadius: 4, marginTop: 4 }}>
              {lines.map((l) => (
                <div key={l.id} className="flex gap-2" style={{ fontSize: 12.5, padding: "3px 8px", borderBottom: `1px solid ${C.lineSoft}` }}>
                  <span style={{ flex: "0 0 90px", color: C.inkFaint }}>{fmtDate(l.date)}</span>
                  <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={l.description}>{l.description}</span>
                  <span className="ll-mono" style={{ color: isNegative(l.amount) ? C.debit : C.credit }}>{fmt(l.amount, account.currency)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="flex justify-end gap-2" style={{ marginTop: 16, fontSize: 13 }}>
        <button onClick={onClose} disabled={busy} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}` }}>Cancel</button>
        <button onClick={link} disabled={!ready} className="px-3 py-1.5 rounded" style={{ background: ready ? C.ink : C.inkFaint, color: C.paper }}>
          {ready ? `Link ${lines.length} to ${displayAccountName(targets.find((a) => a.id === targetId))}` : "Link"}
        </button>
      </div>
    </ModalShell>
  );
}
