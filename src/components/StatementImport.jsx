import { useState } from "react";
import { C } from "../lib/theme";
import { fmt, fmtDate } from "../lib/format";
import { sub, isZero } from "../lib/decimal";
import { previewStatementImport, applyStatementImport } from "../api";
import { ModalShell } from "./ui";

// Import of one extracted bank statement into one account: pick the file or
// paste its contents, look at what would change, confirm. All matching is server-side (see
// StatementImportService) — this only shows the plan it returns.
export function StatementImport({ account, onClose, onImported }) {
  const [file, setFile] = useState(null);
  const [pasted, setPasted] = useState("");
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showMatched, setShowMatched] = useState(false);

  async function preview(content) {
    setPlan(await previewStatementImport(account.id, content));
  }

  // `read` gives the text, from a chosen file or the paste box
  async function load(read, notJson) {
    setError("");
    setPlan(null);
    setBusy(true);
    try {
      let content;
      try {
        content = JSON.parse(await read());
      } catch {
        throw new Error(notJson);
      }
      setFile(content);
      await preview(content);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  function choose(event) {
    const chosen = event.target.files[0];
    event.target.value = "";
    if (!chosen) return;
    setPasted("");
    load(() => chosen.text(), "That file is not JSON. Use the extractor's output, without --csv.");
  }

  function paste(event) {
    const text = event.target.value;
    setPasted(text);
    if (text.trim()) {
      load(() => text, "That is not the whole of the extractor's JSON output.");
    } else {
      setError("");
      setPlan(null);
    }
  }

  async function apply() {
    setError("");
    setBusy(true);
    try {
      await applyStatementImport(account.id, file, plan.hash);
      await onImported();
      onClose();
    } catch (e) {
      setError(e.message);
      // the account may have changed under us: show the current plan
      await preview(file).catch(() => {});
      setBusy(false);
    }
  }

  const money = (amount) => <span className="ll-mono">{fmt(amount, account.currency)}</span>;
  const dateChanges = plan ? plan.matched.filter((m) => m.date !== m.previousDate || m.addsExchange).length : 0;
  const nothingToDo = plan && plan.added.length === 0 && dateChanges === 0;

  const rows = (items, render) => (
    <div style={{ maxHeight: 180, overflowY: "auto", border: `1px solid ${C.lineSoft}`, borderRadius: 4, marginTop: 4 }}>
      {items.map((item) => (
        <div key={item.lineId ?? `row-${item.row}`} className="flex gap-2" style={{ fontSize: 12.5, padding: "3px 8px", borderBottom: `1px solid ${C.lineSoft}` }}>
          {render(item)}
        </div>
      ))}
    </div>
  );
  const row = (date, description, amount) => (
    <>
      <span style={{ flex: "0 0 90px", color: C.inkFaint }}>{fmtDate(date)}</span>
      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={description}>{description}</span>
      {money(amount)}
    </>
  );
  const heading = { fontSize: 11, color: C.inkFaint, textTransform: "uppercase", letterSpacing: 0.5, marginTop: 14 };

  return (
    <ModalShell title="Import statement" onCancel={busy ? () => {} : onClose} wide>
      <input type="file" accept=".json,application/json" onChange={choose} disabled={busy} style={{ fontSize: 13 }} />
      <textarea
        value={pasted}
        onChange={paste}
        readOnly={busy}
        aria-label="Extractor JSON"
        placeholder="…or paste the extractor's JSON here"
        spellCheck={false}
        rows={3}
        className="ll-mono"
        style={{ display: "block", width: "100%", marginTop: 8, padding: "6px 8px", fontSize: 12, border: `1px solid ${C.line}`, borderRadius: 4, resize: "vertical" }}
      />
      {error && <div role="alert" style={{ color: C.debit, background: C.debitBg, fontSize: 12.5, padding: "6px 10px", borderRadius: 4, marginTop: 10 }}>{error}</div>}
      {busy && <div style={{ fontSize: 13, color: C.inkFaint, marginTop: 10 }}>Working…</div>}

      {plan && (
        <div style={{ fontSize: 13 }}>
          <div style={{ marginTop: 12 }}>
            {fmtDate(plan.period.from)} to {fmtDate(plan.period.to)}: {plan.added.length} to add, {plan.matched.length} already here
            {dateChanges > 0 && ` (${dateChanges} to update)`}, {plan.flagged.length} not on the statement.
          </div>
          <div style={{ marginTop: 6 }}>Statement: {money(plan.openingBalance)} → {money(plan.closingBalance)}</div>
          <div>
            Account after import: {money(plan.ledgerOpeningBalance)} → {money(plan.ledgerClosingBalance)}
            {!isZero(sub(plan.ledgerClosingBalance, plan.closingBalance)) && plan.problems.length === 0 && (
              <span style={{ color: C.debit }}> (differs by the lines below)</span>
            )}
          </div>
          {plan.problems.map((problem) => (
            <div key={problem} role="alert" style={{ color: C.debit, marginTop: 6 }}>Cannot import: the opening balances differ by {money(sub(plan.ledgerOpeningBalance, plan.openingBalance))}.</div>
          ))}

          {plan.flagged.length > 0 && (
            <>
              <div style={{ ...heading, color: C.debit }}>Not on the statement, left as they are (total {fmt(plan.flaggedTotal, account.currency)})</div>
              {rows(plan.flagged, (l) => row(l.date, l.description, l.amount))}
            </>
          )}
          {plan.added.length > 0 && (
            <>
              <div style={heading}>To add</div>
              {rows(plan.added, (r) => row(r.date, r.description, r.amount))}
            </>
          )}
          {plan.matched.length > 0 && (
            <>
              <button onClick={() => setShowMatched((v) => !v)} style={{ ...heading, textDecoration: "underline" }}>
                {showMatched ? "Hide" : "Show"} {plan.matched.length} already here
              </button>
              {showMatched && rows(plan.matched, (m) => row(
                m.date,
                m.date === m.previousDate ? m.description : `${m.description} (was ${fmtDate(m.previousDate)})`,
                m.amount,
              ))}
            </>
          )}

          <div className="flex justify-end gap-2" style={{ marginTop: 16 }}>
            <button onClick={onClose} disabled={busy} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}` }}>Cancel</button>
            <button
              onClick={apply}
              disabled={busy || plan.problems.length > 0 || nothingToDo}
              className="px-3 py-1.5 rounded"
              style={{ background: busy || plan.problems.length > 0 || nothingToDo ? C.inkFaint : C.ink, color: C.paper }}
            >
              {nothingToDo ? "Nothing to import" : "Import"}
            </button>
          </div>
        </div>
      )}
    </ModalShell>
  );
}
