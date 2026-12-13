import { useEffect, useState } from "react";
import { C } from "../lib/theme";
import { fmt, fmtDate, displayAccountName } from "../lib/format";
import { isNegative } from "../lib/decimal";
import { formatCandidateAmount, initialBulkSelection } from "../lib/matching";
import { buildBulkMatchOperations } from "../lib/ledgerOperations";
import { getBulkMatches } from "../api";
import { ModalShell, miniInput } from "./ui";

const columns = "22px minmax(0, 1fr) minmax(0, 1.4fr)";
const clip = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

function describe(candidate) {
  const { account, line } = candidate;
  return [displayAccountName(account), fmtDate(line.date), line.description, formatCandidateAmount(candidate)].filter(Boolean).join(" · ");
}

// Every unmatched entry of one account that has a possible match, to link
// the ticked ones in one go.
export function BulkMatch({ account, onClose, onLink }) {
  const [rows, setRows] = useState(null);
  const [selection, setSelection] = useState({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getBulkMatches(account.id)
      .then((found) => { setSelection(initialBulkSelection(found)); setRows(found); })
      .catch((e) => setError(e.message));
  }, [account.id]);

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

  const ready = ticked.length > 0 && !busy;

  return (
    <ModalShell title="Bulk match" onCancel={busy ? () => {} : onClose} width={820}>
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
                <div key={r.line.id} className="grid items-center gap-2" style={{ gridTemplateColumns: columns, fontSize: 12.5, padding: "5px 8px", borderBottom: `1px solid ${C.lineSoft}` }}>
                  <input type="checkbox" aria-label={`Match ${r.line.description || "entry"} of ${fmtDate(r.line.date)}`} checked={on} disabled={!on && takenElsewhere(candidateId, r.line.id)} onChange={(e) => update(r.line.id, { ticked: e.target.checked })} />
                  <div style={{ minWidth: 0 }}>
                    <div style={clip} title={r.line.description}>{r.line.description || "—"}</div>
                    <div style={{ color: C.inkFaint }}>{fmtDate(r.line.date)} · <span className="ll-mono" style={{ color: isNegative(r.line.amount) ? C.debit : C.credit }}>{fmt(r.line.amount, account.currency)}</span></div>
                  </div>
                  {only ? (
                    <div style={{ ...clip, color: takenElsewhere(only.lineId, r.line.id) ? C.inkFaint : C.ink }} title={describe(only)}>{describe(only)}</div>
                  ) : (
                    <select aria-label="Match with" value={candidateId} onChange={(e) => update(r.line.id, { candidateId: Number(e.target.value), ticked: true })} style={{ ...miniInput, fontSize: 12.5 }}>
                      {r.candidates.map((c) => (
                        <option key={c.lineId} value={c.lineId} disabled={takenElsewhere(c.lineId, r.line.id)}>{describe(c)}</option>
                      ))}
                    </select>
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
          {ticked.length ? `Link ${ticked.length}` : "Link"}
        </button>
      </div>
    </ModalShell>
  );
}
