import { useState } from "react";
import { Trash2 } from "lucide-react";
import { C, TYPES, ISA_KINDS } from "../lib/theme";
import { parseDecimal } from "../lib/decimal";
import { ModalShell, Field, inputStyle } from "./ui";
import { createSymbol } from "../api";
import { displayAccountName } from "../lib/format";
import { symbolKey, parseSymbolKey } from "../lib/symbolKey";

/* ---------------------------------------------------------
   Account form modal
--------------------------------------------------------- */
export function AccountFormModal({ initial, accounts, currencies, symbols, counterparties, onCancel, onSave, onDelete, onSymbolCreated }) {
  const wrappers = accounts.filter((a) => a.type === "investment-parent");

  const [name, setName] = useState(initial.name || "");
  const [type, setType] = useState(initial.typePreset || initial.type || "");
  // No default type: a wrong one (an expense saved as an asset) is easy to miss.
  const [currency, setCurrency] = useState(initial.currency || "GBP");
  const [symbol, setSymbol] = useState(initial.symbolTicker && initial.symbolCurrency ? symbolKey(initial.symbolTicker, initial.symbolCurrency) : "");
  // There's no UI to edit this for an investment account (see "Stock
  // valuation" — openingBalance/openingBalanceCashValue are only ever set
  // by app:new-year), but the value still round-trips through this state
  // unchanged on every save.
  const [opening, setOpening] = useState(initial.openingBalance ?? "0");
  const [flexible, setFlexible] = useState(!!initial.flexible);
  // Counterparty names were always free text (any institution/payee not
  // used yet is fine to type) — the backend find-or-creates one on save
  // (see LedgerStateService::resolveCounterparty()), so this stays a text
  // input with a datalist rather than becoming a closed picker. Same
  // underlying field for every account type — "where this account is
  // held" for a real account, "who was paid/who paid" for an
  // income/expense one — just labelled differently below.
  const [counterparty, setCounterparty] = useState(initial.counterparty || "");
  // Same free-text-with-datalist treatment as counterparty — a
  // product-type tag ("Credit Card", "Loan", "Trading") for further
  // grouping when counterparty alone doesn't distinguish enough accounts
  // apart. Plain string on the account itself, no backing entity — see
  // CLAUDE.md.
  const [subtype, setSubtype] = useState(initial.subtype || "");
  // For a non-wrapper account: "" = not an ISA, "cash-isa"/"lifetime-isa"/
  // "innovative-finance-isa" = a standalone flat ISA, or a wrapper account
  // id = "this is a subaccount of that wrapper" (ISA or not — see
  // isSubaccount below). For a wrapper account itself (isWrapper): ""  =
  // a plain organizational wrapper, "stocks-shares-isa" = this wrapper is
  // an ISA — reusing the same field/values rather than a separate flag.
  const [isaChoice, setIsaChoice] = useState(initial.isaParentPreset || initial.parentId || initial.isaKind || "");

  const isWrapper = type === "investment-parent";
  const isSubaccount = wrappers.some((w) => w.id === isaChoice);
  const chosenWrapper = wrappers.find((w) => w.id === isaChoice);
  // Flexibility is a property of the ISA product itself (the wrapper, for
  // a Stocks & Shares ISA), not of each subaccount — so the toggle only
  // appears where it actually applies. Counterparty works the same way.
  const showFlexible = (isWrapper && isaChoice === "stocks-shares-isa") || (!isWrapper && !isSubaccount && !!isaChoice);
  const showCounterparty = !isSubaccount;
  // Nominal (income/expense) accounts use this same field for "who was
  // paid/who paid" rather than "where this account is held" — see
  // CLAUDE.md's real-vs-nominal-account distinction. Only the label and
  // placeholder change; it's the same free-text/datalist input either way.
  const isNominalType = type === "income" || type === "isa-income" || type === "expense";
  const counterpartyLabel = isNominalType ? "Counterparty" : "Institution";
  const knownCounterparties = counterparties.map((c) => c.name).sort();
  const knownSubtypes = Array.from(new Set(accounts.map((a) => a.subtype).filter(Boolean))).sort();
  const tradingCurrency = symbol ? parseSymbolKey(symbol).tradingCurrency : undefined;
  // ISA allowance tracking (IsaAllowanceService) is GBP-only by design —
  // it sums every ISA-tagged account's raw amount directly into one
  // GBP-denominated pool, with no currency conversion (see CLAUDE.md).
  // Mirrors the backend's own hydrateAccount() check: a flat ISA kind, or
  // a subaccount of a Stocks & Shares ISA wrapper (cash or investment),
  // must resolve to GBP — the wrapper itself holds no currency of its own
  // to check.
  const isaTagged = !isWrapper && (
    isaChoice === "cash-isa" || isaChoice === "lifetime-isa" || isaChoice === "innovative-finance-isa"
    || (isSubaccount && chosenWrapper?.isaKind === "stocks-shares-isa")
  );
  const isaOwnCurrency = type === "investment" ? tradingCurrency : currency;
  const isaCurrencyInvalid = isaTagged && !!isaOwnCurrency && isaOwnCurrency !== "GBP";

  // App.jsx's saveAccount() is optimistic, so an unparseable opening
  // balance would otherwise leave the modal closed with a ghost account —
  // checked before Save rather than after. Only guarded where `opening`
  // is actually editable through this form (see the Opening balance
  // Field below, and its own error message) — a wrapper holds no balance
  // of its own, and an investment account's value is rolled over
  // verbatim by app:new-year, never retyped here, so blocking Save on
  // either would have no visible error to show the user why nothing
  // happened.
  const openingEditable = !isWrapper && type !== "investment";
  const parsedOpening = openingEditable ? parseDecimal(opening) : null;
  const openingUnparseable = openingEditable && opening.trim() !== "" && parsedOpening === null;

  // Symbol is a curated, closed set (LedgerStateService::resolveSymbol()
  // hard-errors on an unknown ticker) — a blank database starts with zero
  // symbols, so without this inline flow there'd be no way to create the
  // very first investment account. See SymbolController::create().
  const [addingSymbol, setAddingSymbol] = useState(false);
  const [newTicker, setNewTicker] = useState("");
  const [newSymbolName, setNewSymbolName] = useState("");
  const [newSymbolScale, setNewSymbolScale] = useState("0");
  const [newSymbolCurrency, setNewSymbolCurrency] = useState(currencies[0]?.code || "GBP");
  const [symbolError, setSymbolError] = useState("");
  const [creatingSymbol, setCreatingSymbol] = useState(false);
  // Only surfaced after a failed Save (see submit()'s "investment without a
  // chosen wrapper" guard below) — not on first render, since a brand-new
  // investment account naturally starts with no wrapper chosen yet.
  const [attemptedSubmit, setAttemptedSubmit] = useState(false);

  // Only the form opened from an account picker saves before closing, so
  // only its onSave returns a promise — see App.jsx's saveNewAccount().
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const cancel = saving ? () => {} : onCancel;

  function submitNewSymbol() {
    const ticker = newTicker.trim().toUpperCase();
    const scale = parseInt(newSymbolScale, 10);
    if (!ticker) { setSymbolError("Ticker is required"); return; }
    if (!newSymbolName.trim()) { setSymbolError("Name is required"); return; }
    if (!Number.isInteger(scale) || scale < 0) { setSymbolError("Scale must be a non-negative integer"); return; }

    setSymbolError("");
    setCreatingSymbol(true);
    createSymbol({ ticker, name: newSymbolName.trim(), scale, tradingCurrency: newSymbolCurrency })
      .then((created) => {
        onSymbolCreated(created);
        setSymbol(symbolKey(created.ticker, created.tradingCurrency));
        setAddingSymbol(false);
        setNewTicker("");
        setNewSymbolName("");
      })
      .catch((e) => setSymbolError(e.message))
      .finally(() => setCreatingSymbol(false));
  }

  function submit() {
    if (saving) return;
    if (!type) {
      setAttemptedSubmit(true);
      return;
    }
    // Name is optional — see displayAccountName() in lib/format.js for
    // how the display name is composed (Name is just one part of it).
    if (type === "investment" && !symbol.trim()) return;
    if (type === "investment" && !isSubaccount) {
      setAttemptedSubmit(true);
      return;
    }
    if (isaCurrencyInvalid) {
      setAttemptedSubmit(true);
      return;
    }
    if (openingUnparseable) {
      setAttemptedSubmit(true);
      return;
    }
    const data = {
      id: initial.id,
      name: name.trim(),
      type,
      openingBalance: parseDecimal(opening) ?? "0",
      ...(type === "investment" ? { symbolTicker: parseSymbolKey(symbol).ticker, symbolCurrency: parseSymbolKey(symbol).tradingCurrency } : { currency }),
      // Not editable through this form (see the `opening` state's comment
      // above) — carried through unchanged so an edit save never silently
      // wipes a rolled-over cost basis to null.
      ...(type === "investment" && initial.openingBalanceCashValue !== undefined
        ? { openingBalanceCashValue: initial.openingBalanceCashValue }
        : {}),
      ...(showCounterparty && counterparty.trim() ? { counterparty: counterparty.trim() } : {}),
      ...(!isWrapper && subtype.trim() ? { subtype: subtype.trim() } : {}),
    };
    const isaEligible = type === "asset" || type === "investment";
    if (isWrapper) {
      // A wrapper holds nothing directly — no currency or opening balance.
      delete data.currency;
      delete data.openingBalance;
      data.isaKind = isaChoice || null;
      if (isaChoice === "stocks-shares-isa") data.flexible = flexible;
    } else if (isaEligible && isSubaccount) {
      // Only tag the subaccount itself as ISA-related when the chosen
      // wrapper actually is one — IsaAllowanceService::isExternalLine()
      // checks a counterpart account's own isaKind directly, so setting
      // this unconditionally would make a non-ISA wrapper's subaccounts
      // look like internal ISA transfers to the allowance engine.
      if (chosenWrapper?.isaKind === "stocks-shares-isa") {
        data.isaKind = "stocks-shares-isa";
      }
      data.parentId = isaChoice;
    } else if (isaEligible && isaChoice) {
      data.isaKind = isaChoice;
      data.flexible = flexible;
    }
    const pending = onSave(data);
    if (pending) {
      setSaving(true);
      setSaveError("");
      pending.catch((e) => {
        setSaveError(e.message);
        setSaving(false);
      });
    }
  }

  const flexibleToggle = showFlexible && (
    <label className="flex items-center gap-2" style={{ fontSize: 13, color: C.inkSoft }}>
      <input type="checkbox" checked={flexible} onChange={(e) => setFlexible(e.target.checked)} />
      Flexible ISA — withdrawals this tax year can be replaced without using extra allowance
    </label>
  );

  return (
    <ModalShell onCancel={cancel} title={initial.id ? "Edit account" : "New account"}>
      <div className="flex flex-col gap-3" onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addingSymbol ? submitNewSymbol() : submit(); } }}>
        <Field label="Type">
          <select autoFocus={!initial.typePreset} value={type} onChange={(e) => { setType(e.target.value); setIsaChoice(""); setAttemptedSubmit(false); }} style={inputStyle} disabled={!!initial.typePreset}>
            {!type && <option value="">Select a type…</option>}
            {TYPES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
          </select>
          {!type && attemptedSubmit && <p style={{ fontSize: 12, color: C.debit, marginTop: 4 }}>Choose a type for this account.</p>}
        </Field>
        {isWrapper && (
          <label className="flex items-center gap-2" style={{ fontSize: 13, color: C.inkSoft }}>
            <input type="checkbox" checked={isaChoice === "stocks-shares-isa"} onChange={(e) => setIsaChoice(e.target.checked ? "stocks-shares-isa" : "")} />
            This is a Stocks &amp; Shares ISA
          </label>
        )}

        {!isWrapper && (type === "asset" || type === "investment") && (
          <Field label={type === "investment" || isSubaccount ? "Wrapper" : "ISA"}>
            <select value={isaChoice} onChange={(e) => { setIsaChoice(e.target.value); setAttemptedSubmit(false); }} style={inputStyle} disabled={!!initial.isaParentPreset}>
              {type === "investment" && <option value="">Select a wrapper…</option>}
              {type !== "investment" && <option value="">Not an ISA</option>}
              {type === "asset" && ISA_KINDS.filter((k) => k.key !== "stocks-shares-isa").map((k) => (
                <option key={k.key} value={k.key}>{k.label}</option>
              ))}
              {wrappers.map((w) => (
                <option key={w.id} value={w.id}>{type === "investment" ? "Part of" : "Cash within"}: {displayAccountName(w)}</option>
              ))}
            </select>
            {type === "investment" && wrappers.length === 0 && (
              <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 4 }}>Create an investment wrapper first — every stock/share account must belong to one.</div>
            )}
            {type === "investment" && wrappers.length > 0 && !isSubaccount && attemptedSubmit && (
              <div style={{ fontSize: 11.5, color: C.debit, marginTop: 4 }}>Select a wrapper before saving — every stock/share account must belong to one.</div>
            )}
            {isaCurrencyInvalid && attemptedSubmit && (
              <div style={{ fontSize: 11.5, color: C.debit, marginTop: 4 }}>
                {type === "investment"
                  ? `ISA allowance tracking is GBP-only — this symbol trades in ${isaOwnCurrency}, so it can't be part of a Stocks & Shares ISA.`
                  : `ISA allowance tracking is GBP-only — change the Currency field below to GBP, or pick a different option here.`}
              </div>
            )}
          </Field>
        )}

        {!isWrapper && flexibleToggle}

        {!isWrapper && type === "investment" && (
          <Field label="Symbol">
            {!addingSymbol && (
              <>
                <select value={symbol} onChange={(e) => setSymbol(e.target.value)} style={inputStyle}>
                  <option value="">Select symbol…</option>
                  {symbols.map((s) => <option key={symbolKey(s.ticker, s.tradingCurrency)} value={symbolKey(s.ticker, s.tradingCurrency)}>{s.ticker} — {s.name} ({s.tradingCurrency})</option>)}
                </select>
                <button
                  type="button"
                  onClick={() => { setAddingSymbol(true); setSymbolError(""); }}
                  style={{ fontSize: 11.5, color: C.inkSoft, marginTop: 4, background: "none", border: "none", padding: 0, cursor: "pointer", textDecoration: "underline" }}
                >
                  + Add a new symbol
                </button>
              </>
            )}
            {addingSymbol && (
              <div style={{ border: `1px solid ${C.line}`, borderRadius: 6, padding: 10, marginTop: 2 }}>
                <div className="flex flex-col gap-2">
                  <input autoFocus value={newTicker} onChange={(e) => setNewTicker(e.target.value)} style={inputStyle} placeholder="Ticker, e.g. AAPL" />
                  <input value={newSymbolName} onChange={(e) => setNewSymbolName(e.target.value)} style={inputStyle} placeholder="Name, e.g. Apple Inc" />
                  <div className="flex gap-2">
                    <input type="number" min="0" step="1" value={newSymbolScale} onChange={(e) => setNewSymbolScale(e.target.value)} style={{ ...inputStyle, flex: 1 }} placeholder="Minimum decimals shown for units, e.g. 0" />
                    <select value={newSymbolCurrency} onChange={(e) => setNewSymbolCurrency(e.target.value)} style={{ ...inputStyle, flex: 1 }}>
                      {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                    </select>
                  </div>
                  {symbolError && <div style={{ fontSize: 12, color: C.debit }}>{symbolError}</div>}
                  <div className="flex gap-2 items-center">
                    <button type="button" disabled={creatingSymbol} onClick={submitNewSymbol} className="px-3 py-1.5 rounded" style={{ background: C.ink, color: C.paper, fontSize: 12.5 }}>
                      {creatingSymbol ? "Creating…" : "Create symbol"}
                    </button>
                    <button type="button" onClick={() => { setAddingSymbol(false); setSymbolError(""); }} style={{ fontSize: 12.5, color: C.inkFaint, background: "none", border: "none", cursor: "pointer" }}>
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            )}
            {!addingSymbol && symbols.length === 0 && (
              <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 4 }}>No symbols set up yet — add one above to create your first Stocks &amp; Shares account.</div>
            )}
          </Field>
        )}
        {!isWrapper && type === "investment" && symbol && (
          <Field label="Trading currency">
            <div style={{ fontSize: 13.5, color: C.inkSoft, padding: "6px 0" }}>{tradingCurrency} <span style={{ color: C.inkFaint, fontSize: 12 }}>— set by the symbol, not editable per account</span></div>
          </Field>
        )}
        {!isWrapper && type !== "investment" && (
          <Field label="Currency">
            <select value={currency} onChange={(e) => setCurrency(e.target.value)} style={inputStyle}>
              {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
            </select>
          </Field>
        )}
        {!isWrapper && (
          <Field label="Subtype">
            <input value={subtype} onChange={(e) => setSubtype(e.target.value)} style={inputStyle} placeholder="e.g. Credit Card, Loan, Trading" list="ll-subtypes" />
            <datalist id="ll-subtypes">
              {knownSubtypes.map((s) => <option key={s} value={s} />)}
            </datalist>
          </Field>
        )}
        {showCounterparty && (
          <Field label={counterpartyLabel}>
            <input value={counterparty} onChange={(e) => setCounterparty(e.target.value)} style={inputStyle} placeholder={isNominalType ? "e.g. Tesco" : "e.g. Barclays"} list="ll-counterparties" />
            <datalist id="ll-counterparties">
              {knownCounterparties.map((i) => <option key={i} value={i} />)}
            </datalist>
          </Field>
        )}
        <Field label="Name"><input autoFocus={!!initial.typePreset} value={name} onChange={(e) => setName(e.target.value)} style={inputStyle} placeholder={`Optional — auto: ${subtype.trim() || "Subtype"} · ${counterparty.trim() || counterpartyLabel}`} /></Field>
        {!isWrapper && type !== "investment" && (
          <Field label="Opening balance">
            <input type="number" step="any" value={opening} onChange={(e) => setOpening(e.target.value)} style={inputStyle} />
            {openingUnparseable && attemptedSubmit && (
              <div style={{ fontSize: 11.5, color: C.debit, marginTop: 4 }}>Enter a valid opening balance.</div>
            )}
          </Field>
        )}
        {isWrapper && flexibleToggle}

        {saveError && <div style={{ fontSize: 12, color: C.debit }}>{saveError}</div>}

        <div className="flex justify-between items-center mt-2">
          {onDelete ? <button type="button" onClick={onDelete} className="flex items-center gap-1 text-sm" style={{ color: C.debit }}><Trash2 size={14} /> Delete</button> : <span />}
          <div className="flex gap-2">
            <button type="button" onClick={cancel} disabled={saving} className="px-3 py-1.5 rounded text-sm" style={{ border: `1px solid ${C.line}` }}>Cancel</button>
            <button type="button" onClick={submit} disabled={saving} className="px-3 py-1.5 rounded text-sm" style={{ background: C.ink, color: C.paper }}>Save</button>
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
