import { useState } from "react";
import { C } from "../lib/theme";
import { fmt, fmtDate, displayAccountName } from "../lib/format";
import { isNegative } from "../lib/decimal";
import { previewTradeImport, applyTradeImport } from "../api";
import { ModalShell } from "./ui";

const KINDS = { fee: "Fees", income: "Dividends and interest", bonus: "Bonuses", dividend: "Dividends reinvested", interest: "Interest reinvested", foreignDividend: "Foreign dividends reinvested", foreignInterest: "Foreign interest reinvested", equalisation: "Equalisation" };
const OPTION = { fee: "feeAccountId", income: "incomeAccountId", bonus: "bonusAccountId", dividend: "dividendAccountId", interest: "interestAccountId", foreignDividend: "foreignDividendAccountId", foreignInterest: "foreignInterestAccountId", equalisation: "equalisationAccountId" };

// Import of a trade file into an investment wrapper, or into a cash ISA for a
// file with no securities: pick the file or paste its contents, choose the fee
// and income accounts, look at what would change, confirm. All matching is
// server-side (see TradeImportService) — this only shows the plan.
export function TradeImport({ wrapper, accounts, onClose, onImported }) {
  const [file, setFile] = useState(null);
  const [pasted, setPasted] = useState("");
  const [options, setOptions] = useState({});
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function preview(content, chosen) {
    setPlan(await previewTradeImport(wrapper.id, content, chosen));
  }

  async function attempt(work) {
    setError("");
    setBusy(true);
    try {
      await work();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  // `read` gives the text, from a chosen file or the paste box
  function load(read, notJson) {
    setPlan(null);
    attempt(async () => {
      let content;
      try {
        content = JSON.parse(await read());
      } catch {
        throw new Error(notJson);
      }
      setFile(content);
      await preview(content, options);
    });
  }

  function choose(event) {
    const chosen = event.target.files[0];
    event.target.value = "";
    if (!chosen) return;
    setPasted("");
    load(() => chosen.text(), "That file is not JSON. Use the output of the extractor's trades command.");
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

  function pick(key, id) {
    const next = { ...options, [key]: id };
    setOptions(next);
    attempt(() => preview(file, next));
  }

  const apply = () => attempt(async () => {
    try {
      await applyTradeImport(wrapper.id, file, options, plan.hash);
    } catch (e) {
      // the accounts may have changed under us: show the current plan
      await preview(file, options).catch(() => {});
      throw e;
    }
    await onImported();
    onClose();
  });

  const money = (amount) => <span className="ll-mono">{fmt(amount, plan.currency)}</span>;
  // Names repeat across subtypes ("Uber" as transport and as takeaway).
  const nameOf = (id) => {
    const account = accounts.find((a) => a.id === id) ?? { name: id };
    return account.subtype ? `${displayAccountName(account)} (${account.subtype})` : displayAccountName(account);
  };
  const moved = plan ? plan.matched.filter((m) => m.date !== m.previousDate).length : 0;
  const nothingToDo = plan && plan.newAccounts.length === 0 && plan.added.length === 0 && plan.transfers.length === 0 && moved === 0;
  const blocked = busy || !plan || plan.problems.length > 0 || nothingToDo;

  const list = (items, key, render) => (
    <div style={{ maxHeight: 180, overflowY: "auto", border: `1px solid ${C.lineSoft}`, borderRadius: 4, marginTop: 4 }}>
      {items.map((item) => (
        <div key={key(item)} className="flex gap-2" style={{ fontSize: 12.5, padding: "3px 8px", borderBottom: `1px solid ${C.lineSoft}` }}>
          {render(item)}
        </div>
      ))}
    </div>
  );
  const row = (date, text, detail) => (
    <>
      <span style={{ flex: "0 0 90px", color: C.inkFaint }}>{fmtDate(date)}</span>
      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={text}>{text}</span>
      <span className="ll-mono">{detail}</span>
    </>
  );
  const heading = { fontSize: 11, color: C.inkFaint, textTransform: "uppercase", letterSpacing: 0.5, marginTop: 14 };
  const select = (label, value, choices, onChange) => (
    <label className="flex items-center justify-between gap-3" style={{ marginTop: 6 }}>
      <span>{label}</span>
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value)} disabled={busy} style={{ border: `1px solid ${C.line}`, borderRadius: 4, padding: "3px 6px", maxWidth: 280 }}>
        <option value="">{choices.length ? "Choose…" : "No suitable account — create one first"}</option>
        {choices.map((id) => <option key={id} value={id}>{nameOf(id)}</option>)}
      </select>
    </label>
  );

  return (
    <ModalShell title="Import trades" onCancel={busy ? () => {} : onClose} wide>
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
            {fmtDate(plan.period.from)} to {fmtDate(plan.period.to)}: {plan.added.length} to add, {plan.newAccounts.length} account{plan.newAccounts.length === 1 ? "" : "s"} to create
            {moved > 0 && `, ${moved} date${moved === 1 ? "" : "s"} to update`}, {plan.flagged.length} not in the file.
          </div>
          <div style={{ marginTop: 6 }}>Cash in the file: {money(plan.openingCash)} → {money(plan.closingCash)}</div>
          <div>Cash after import: {money(plan.ledgerOpeningCash)} → {money(plan.ledgerClosingCash)}</div>

          {plan.cashAccounts.length > 1 && select("Cash account", options.cashAccountId, plan.cashAccounts, (id) => pick("cashAccountId", id))}
          {Object.entries(plan.counters).filter(([, c]) => c.needed).map(([kind, c]) => (
            <div key={kind}>{select(KINDS[kind], c.id, c.choices, (id) => pick(OPTION[kind], id))}</div>
          ))}

          {[...plan.problems, ...plan.warnings].map((text, i) => (
            <div key={text} role="alert" style={{ color: i < plan.problems.length ? C.debit : C.inkSoft, marginTop: 6 }}>{text}</div>
          ))}

          {plan.flagged.length > 0 && (
            <>
              <div style={{ ...heading, color: C.debit }}>Not in the file, left as they are</div>
              {list(plan.flagged, (l) => l.lineId, (l) => row(l.date, `${l.accountName}: ${l.description}`, l.units ? `${l.amount} units` : money(l.amount)))}
            </>
          )}
          {plan.transfers.length > 0 && (
            <>
              <div style={heading}>Transfers to link with your other ISAs</div>
              {list(plan.transfers, (t) => t.event, (t) => row(t.date, `${isNegative(t.amount) ? "To" : "From"} ${t.accountName}`, money(t.amount)))}
            </>
          )}
          {plan.unlinked.length > 0 && (
            <>
              <div style={heading}>Trades left for you to link</div>
              {list(plan.unlinked, (u) => u.event, (u) => row(u.date, u.name, money(u.amount)))}
            </>
          )}
          {plan.newAccounts.length > 0 && (
            <>
              <div style={heading}>Accounts to create</div>
              {list(plan.newAccounts, (a) => a.instrument ?? "cash", (a) => (
                <>
                  <span style={{ flex: 1 }}>{a.name}{a.instrument && <span style={{ color: C.gold }}> {a.instrument}</span>}</span>
                  <span className="ll-mono">{a.openingBalance && (a.instrument ? `opens with ${a.openingBalance} units` : <>opens with {money(a.openingBalance)}</>)}</span>
                </>
              ))}
            </>
          )}
          {plan.added.length > 0 && (
            <>
              <div style={heading}>To add</div>
              {list(plan.added, (a) => a.event, (a) => (a.type === "adjustment"
                ? row(a.date, `${a.name}: ${a.description}`, <>cost {money(a.cost)}</>)
                : row(a.date, a.name ? `${a.name} (${a.units} units)` : a.description, money(a.amount))))}
            </>
          )}

          <div className="flex justify-end gap-2" style={{ marginTop: 16 }}>
            <button onClick={onClose} disabled={busy} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}` }}>Cancel</button>
            <button onClick={apply} disabled={blocked} className="px-3 py-1.5 rounded" style={{ background: blocked ? C.inkFaint : C.ink, color: C.paper }}>
              {nothingToDo ? "Nothing to import" : "Import"}
            </button>
          </div>
        </div>
      )}
    </ModalShell>
  );
}
