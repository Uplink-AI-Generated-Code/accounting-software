import { useEffect, useState } from "react";
import { C } from "../lib/theme";
import { fmt, fmtDate, displayAccountName } from "../lib/format";
import { isNegative } from "../lib/decimal";
import { formatCandidateAmount, initialBulkSelection } from "../lib/matching";
import { buildBulkMatchOperations } from "../lib/ledgerOperations";
import { getBulkMatches } from "../api";
import { ModalShell } from "./ui";

// How far apart the two dates may be. 3 is what opening a row uses.
const WINDOWS = [3, 7, 14, 30];
const columns = "22px minmax(0, 1fr) minmax(0, 1.4fr)";
// A bank reference can be one long unbroken word.
const wrap = { overflowWrap: "anywhere" };

function describe(candidate) {
  const { account, line } = candidate;
  return (
    <>
      {[displayAccountName(account), fmtDate(line.date), line.description].filter(Boolean).join(" · ")}
      {" · "}
      {/* never broken between the minus sign and the figure */}
      <span style={{ whiteSpace: "nowrap" }}>{formatCandidateAmount(candidate)}</span>
    </>
  );
}

// Every unmatched entry of one account that has a possible match, to link
// the ticked ones in one go.
export function BulkMatch({ account, onClose, onLink }) {
  const [days, setDays] = useState(WINDOWS[0]);
  const [rows, setRows] = useState(null);
  const [selection, setSelection] = useState({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // a slower answer for an earlier window must not replace a later one
    let current = true;
    setRows(null);
    setError("");
    getBulkMatches(account.id, days)
      .then((found) => { if (current) { setSelection(initialBulkSelection(found)); setRows(found); } })
      .catch((e) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [account.id, days]);

  const ticked = (rows || []).filter((r) => selection[r.line.id].ticked);
  // candidate line id -> the row that has it ticked: it can't be used twice
  const taken = new Map(ticked.map((r) => [selection[r.line.id].candidateId, r.line.id]));
  const takenElsewhere = (candidateId, rowId) => taken.has(candidateId) && taken.get(candidateId) !== rowId;
  const update = (rowId, patch) => setSelection((s) => ({ ...s, [rowId]: { ...s[rowId], ...patch } }));

  function tickAll() {
    const used = new Set(taken.keys());
    const next = { ...selection };
    rows.forEach((r) => {
      if (next[r.line.id].ticked) return;
      const preferred = next[r.line.id].candidateId;
      const free = !used.has(preferred) ? preferred : r.candidates.find((c) => !used.has(c.lineId))?.lineId;
      if (free === undefined) return;
      used.add(free);
      next[r.line.id] = { candidateId: free, ticked: true };
    });
    setSelection(next);
  }

  function tickNone() {
    setSelection(Object.fromEntries(Object.entries(selection).map(([id, s]) => [id, { ...s, ticked: false }])));
  }

  async function link() {
    setBusy(true);
    await onLink(buildBulkMatchOperations(ticked.map((r) => [r.line.id, selection[r.line.id].candidateId])));
    onClose();
  }

  const ready = !!rows && ticked.length > 0 && !busy;

  return (
    <ModalShell title="Bulk match" onCancel={busy ? () => {} : onClose} width={820}>
      <div className="flex items-center gap-2" style={{ fontSize: 13, marginBottom: 10 }}>
        <span>Dates within</span>
        <div role="radiogroup" aria-label="Days apart" className="flex rounded" style={{ border: `1px solid ${C.line}` }}>
          {WINDOWS.map((n) => (
            <label key={n} className="ll-segment ll-mono cursor-pointer" style={{ position: "relative", padding: "3px 10px", fontSize: 12, background: days === n ? C.ink : "transparent", color: days === n ? C.paper : C.inkSoft }}>
              <input type="radio" name="bulk-match-days" checked={days === n} disabled={busy} onChange={() => setDays(n)} style={{ position: "absolute", opacity: 0, pointerEvents: "none" }} />
              {n}
            </label>
          ))}
        </div>
        <span>days</span>
      </div>
      {error && <div role="alert" style={{ color: C.debit, fontSize: 13 }}>{error}</div>}
      {!rows && !error && <div style={{ fontSize: 13, color: C.inkFaint }}>Looking for matches…</div>}
      {rows && rows.length === 0 && <div style={{ fontSize: 13 }}>No unmatched entry has a possible match.</div>}
      {rows && rows.length > 0 && (
        <>
          <div className="flex gap-3" style={{ fontSize: 13, marginBottom: 6 }}>
            <span style={{ flex: 1 }}>{rows.length} with a possible match, {ticked.length} selected.</span>
            <button onClick={tickAll} style={{ textDecoration: "underline" }}>Select all</button>
            <button onClick={tickNone} style={{ textDecoration: "underline" }}>Select none</button>
          </div>
          <div style={{ maxHeight: "55vh", overflowY: "auto", border: `1px solid ${C.lineSoft}`, borderRadius: 4 }}>
            {rows.map((r) => {
              const { candidateId, ticked: on } = selection[r.line.id];
              const only = r.candidates.length === 1 ? r.candidates[0] : null;
              return (
                <div key={r.line.id} className="grid items-start gap-2" style={{ gridTemplateColumns: columns, fontSize: 12.5, padding: "5px 8px", borderBottom: `1px solid ${C.lineSoft}` }}>
                  <input type="checkbox" style={{ marginTop: 3 }} aria-label={`Match ${r.line.description || "entry"} of ${fmtDate(r.line.date)}`} checked={on} disabled={!on && takenElsewhere(candidateId, r.line.id)} onChange={(e) => update(r.line.id, { ticked: e.target.checked })} />
                  <div style={{ minWidth: 0 }}>
                    <div style={wrap}>{r.line.description || "—"}</div>
                    <div style={{ color: C.inkFaint }}>{fmtDate(r.line.date)} · <span className="ll-mono" style={{ color: isNegative(r.line.amount) ? C.debit : C.credit }}>{fmt(r.line.amount, account.currency)}</span></div>
                  </div>
                  {only ? (
                    <div style={{ ...wrap, color: takenElsewhere(only.lineId, r.line.id) ? C.inkFaint : C.ink }}>{describe(only)}</div>
                  ) : (
                    // radios, not a <select>: its options can't wrap
                    <div role="radiogroup" aria-label="Match with" className="flex flex-col gap-1">
                      {r.candidates.map((c) => {
                        const used = takenElsewhere(c.lineId, r.line.id);
                        return (
                          <label key={c.lineId} className="flex items-start gap-1.5" style={{ ...wrap, color: used ? C.inkFaint : C.ink }}>
                            <input type="radio" name={`match-${r.line.id}`} checked={candidateId === c.lineId} disabled={used} onChange={() => update(r.line.id, { candidateId: c.lineId, ticked: true })} style={{ marginTop: 3 }} />
                            <span style={{ minWidth: 0 }}>{describe(c)}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
      <div className="flex justify-end gap-2" style={{ marginTop: 16, fontSize: 13 }}>
        <button onClick={onClose} disabled={busy} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}` }}>Cancel</button>
        <button onClick={link} disabled={!ready} className="px-3 py-1.5 rounded" style={{ background: ready ? C.ink : C.inkFaint, color: C.paper }}>
          {ready ? `Link ${ticked.length}` : "Link"}
        </button>
      </div>
    </ModalShell>
  );
}
