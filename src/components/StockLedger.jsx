import { useEffect, useMemo, useState } from "react";
import { Plus, Trash2, Check, X, AlertTriangle, Pencil, Unlink2, TrendingUp, TableProperties, ChevronUp, ChevronDown, GripVertical } from "lucide-react";
import { C } from "../lib/theme";
import { fmt, fmtPlain, fmtUnits, todayISO, fmtDate, displayAccountName, fracWidth } from "../lib/format";
import { parseDecimal, parseOrZero, add, sub, neg, abs, isZero, isNegative, isPositive, isNonZero, divide, round } from "../lib/decimal";
import { accountRows, reorderSameDate, placeNewLine } from "../lib/grouping";
import { applyCostBasisLine, applyPortfolioValueLine, stockPlaces } from "../lib/stockMath";
import { formatCandidateAmount, candidateIsNegative } from "../lib/matching";
import { dateOutsideTaxYear, taxYearBounds, defaultEntryDate } from "../lib/isa";
import { buildSaveOperations, buildUnlinkOperations, buildDeleteOperations, buildReorderOperations } from "../lib/ledgerOperations";
import { useOtherLines, OtherLinesEditor } from "./otherLines";
import { useAccountLedger } from "./useAccountLedger";
import { useMatchCandidates } from "./useMatchCandidates";
import { useLedgerRowAnimation } from "./useLedgerRowAnimation";
import { UnitsChart } from "./charts";
import { iconBtn, miniInput, ImbalanceBadge, TagChips, TagsEditor, Amount, ledgerPage, ledgerTable, ledgerColumnTitles } from "./ui";
import { symbolKey } from "../lib/symbolKey";

/* ---------------------------------------------------------
   Stock Ledger — one account, one security. Trades are units against a
   cash value; no price-per-unit field exists anywhere — it's always
   cashValue divided by units, computed on the fly, exactly like the FX
   rate in the cash ledger's currency exchange tag. Since the account has
   exactly one symbol and one trading currency (set at account creation),
   trades don't need to ask for either.
--------------------------------------------------------- */

function blankStockDraft(date) {
  return {
    mode: "new",
    transactionId: null,
    lineId: null,
    date,
    description: "",
    tags: [],
    otherLines: [],
    splitOffLines: [],
    unitsInStr: "",
    unitsOutStr: "",
    valueStr: "",
  };
}

export function StockLedger({ account, accounts, symbols, currencies, groupLevels, activeTaxYearStart, balance, knownTags = [], onEditAccount, onLedgerOperations, onNewAccount, guardRef }) {
  const [draft, setDraft] = useState(null);
  const [draftError, setDraftError] = useState("");
  const [view, setView] = useState("ledger");

  const { records, loaded, reload, reorder } = useAccountLedger(account.id);

  // Trading currency now lives on the Symbol, not the Account itself —
  // an investment account's own `currency` field is unused, see
  // CLAUDE.md.
  const tradingCurrency = account.symbolCurrency;
  const cashScale = currencies.find((c) => c.code === tradingCurrency)?.scale ?? 2;

  function unitsDeltaOf(d) {
    return sub(parseOrZero(d.unitsInStr), parseOrZero(d.unitsOutStr));
  }
  // The cash side is never chosen independently — buying (units in)
  // always pays value out, selling (units out) always receives value in.
  // The sign comes from whichever units field is in use, so there's only
  // one number to type instead of two that have to agree with each other.
  function cashDeltaOf(d) {
    const mag = parseDecimal(d.valueStr);
    if (mag === null) return "0";
    const delta = unitsDeltaOf(d);
    if (isPositive(delta)) return neg(mag);
    if (isNegative(delta)) return mag;
    // Zero units is a cost adjustment: the value is added to the cost basis
    // as typed, so a negative one reduces it.
    return isCostAdjustment(d) ? neg(mag) : "0";
  }
  // Zero has to be typed — a trade with the units forgotten stays an error.
  function isCostAdjustment(d) {
    return isZero(unitsDeltaOf(d)) && (d.unitsInStr !== "" || d.unitsOutStr !== "");
  }

  const { otherLineFromLine, resolveOtherLine, addOtherLine, removeOtherLine, updateOtherLine, otherLineCandidates, selectMatchForOtherLine } = useOtherLines(
    account, accounts, draft, setDraft,
    (d) => {
      const natural = cashDeltaOf(d);
      return !isZero(natural) ? { isOut: isNegative(natural), amountStr: abs(natural) } : null;
    }
  );

  // A new entry's place among the lines already on its date — see
  // lib/grouping.js's placeNewLine().
  const placement = useMemo(
    () => (draft && draft.mode === "new" ? placeNewLine(records, account.id, draft.date, draft.afterKey) : null),
    [records, draft, account]
  );

  function draftLines(d) {
    const unitsDelta = unitsDeltaOf(d);
    const cashNatural = cashDeltaOf(d);
    const desc = (d.description || "").trim();
    const line1 = { accountId: account.id, amount: unitsDelta, date: d.date || todayISO(), description: desc };
    if (d.valueStr !== "") {
      line1.cashValue = neg(cashNatural);
      line1.cashCurrency = tradingCurrency;
    }
    if (d.tags && d.tags.length) line1.tags = d.tags;

    // Keep this line's place among its same-date neighbours — without
    // its `order` it would sort first while being edited, and saving
    // would clear it (updateLine replaces the whole line). Only while the
    // date is unchanged: a different date is a different group, where the
    // old position means nothing.
    const original = d.mode === "edit" ? d.originalRecord.lines.find((l) => l.id === d.lineId) : null;
    if (original && original.order !== undefined && original.date === line1.date) line1.order = original.order;
    if (d.mode === "new" && placement?.order !== undefined) line1.order = placement.order;

    const activeOtherLines = d.otherLines.filter((ol) => {
      if (!ol.accountId) return false;
      if (ol.matchedLineId) return true;
      const olAcc = accounts.find((a) => a.id === ol.accountId);
      return olAcc && olAcc.type === "investment" ? ol.unitsStr !== "" : ol.amountStr !== "";
    });
    return [line1, ...activeOtherLines.map((ol) => resolveOtherLine(d, ol))];
  }

  const editingKey = draft ? (draft.mode === "edit" ? `line-${draft.lineId}` : "DRAFT_NEW") : null;

  // Other lines of this account in the entry being edited. Each has its own
  // row, so a save leaves them alone and they aren't offered as legs here.
  const siblings = draft?.mode === "edit"
    ? draft.originalRecord.lines.filter((l) => l.accountId === account.id && l.id !== draft.lineId)
    : [];

  // Match candidates for the trade's own tag — only offered before any
  // other leg has been added, since matching decides what the first one
  // should be. Same "-cashValue" convention as mirrored mode elsewhere —
  // see api.getMatchCandidates.
  const matchParams = useMemo(() => {
    if (!draft || draft.otherLines.length > 0 || siblings.length > 0) return null;
    if (isZero(unitsDeltaOf(draft)) || !draft.date) return null;
    if (draft.valueStr === "") return null;
    const targetAmount = cashDeltaOf(draft); // = -cashValue, i.e. the real counterpart's own amount
    return { currency: tradingCurrency, amount: targetAmount, date: draft.date, excludeAccountIds: [account.id] };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, account]);
  const matchCandidates = useMatchCandidates(matchParams);

  const effectiveRecords = useMemo(() => {
    let list = records;
    if (draft && draft.mode === "edit") {
      list = list.map((r) => {
        if (!r.lines.some((l) => l.id === draft.lineId)) return r;
        const [own, ...legs] = draftLines(draft);
        return { transactionId: draft.transactionId, lines: [{ ...own, id: draft.lineId }, ...legs, ...siblings] };
      });
    }
    if (draft && draft.mode === "new") {
      const moved = new Map(placement.patches.map((x) => [x.lineId, x.line.order]));
      list = list.map((r) => ({ ...r, lines: r.lines.map((l) => (moved.has(l.id) ? { ...l, order: moved.get(l.id) } : l)) }));
      list = [...list, { transactionId: "DRAFT_NEW", lines: draftLines(draft) }];
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [records, draft, account, accounts]);

  // One security per account, so a single running total — sorted and
  // balanced by this account's own line's own date, since the cash leg of
  // a trade can carry a different date.
  const rows = useMemo(() => {
    let running = account.openingBalance ?? "0";
    // Seeded from the account's carried-forward opening position (see
    // CLAUDE.md's "The active tax year"/app:new-year and
    // LedgerStateService::stockStatsFor(), which this mirrors) rather than
    // starting at zero, so this running column agrees with the header's
    // own costBasis/portfolioValue total even before any line exists.
    const openingUnits = account.openingBalance ?? "0";
    const openingCost = account.openingBalanceCashValue ?? "0";
    const costState = { units: openingUnits, cost: openingCost };
    const valueState = { units: openingUnits, lastCashValue: openingCost, lastUnits: openingUnits, value: isZero(openingUnits) ? "0" : openingCost };
    return accountRows(effectiveRecords, account.id).map(({ record, line, key }) => {
      running = add(running, line.amount ?? "0");
      applyCostBasisLine(costState, line);
      applyPortfolioValueLine(valueState, line);
      const others = record.lines.filter((l) => l !== line).map((l) => accounts.find((a) => a.id === l.accountId)).filter(Boolean);
      return { record, line, running, runningCost: costState.cost, runningValue: valueState.value, others, key };
    });
  }, [effectiveRecords, account, accounts]);

  const { rowRefs, pendingSettleId, startDrag, isDragClick } = useLedgerRowAnimation(rows, editingKey, { onReorder: moveRow });

  // Adaptive precision for computed money (see lib/stockMath.js's
  // stockPlaces) — must agree with the backend's costBasis/portfolioValue.
  const places = useMemo(() => stockPlaces(cashScale, account, rows.map((r) => r.line)), [rows, cashScale, account]);
  const unitsKey = symbolKey(account.symbolTicker, account.symbolCurrency);
  const unitsWidth = useMemo(
    () => fracWidth([account.openingBalance, ...rows.flatMap((r) => [r.line.amount, r.running])].map((value) => ({ value, code: unitsKey, kind: "units" }))),
    [rows, account.openingBalance, unitsKey]
  );

  // Current cost basis, portfolio value, and the average price cost basis
  // implies — all read straight off the ledger's own running totals, so
  // the header, each row, and the chart are always telling the same story.
  // Falls back to the account's own carried-forward opening position (not
  // a hardcoded 0) when there are no trades yet, so a freshly rolled-over
  // investment account's header agrees with the sidebar's costBasis.
  // Rounded to `places` (may carry 20-dp division dust from divide()) —
  // this is the only place costBasis/portfolioValue are used unrounded, so
  // rounding here at definition is safe (confirmed by grep).
  const costBasis = round(rows.length ? rows[rows.length - 1].runningCost : account.openingBalanceCashValue ?? "0", places.moneyPlaces);
  const portfolioValue = round(rows.length ? rows[rows.length - 1].runningValue : account.openingBalanceCashValue ?? "0", places.moneyPlaces);
  // Cost per whole unit — the same result the old divRoundHalfUp(costBasis
  // × 10^unitScale, balance) produced on minor units, now at adaptive
  // precision instead of a fixed currency scale.
  const avgCost = isPositive(balance) ? round(divide(costBasis, balance), places.pricePlaces) : null;

  function buildDraftFromRecord(record, lineId) {
    const line = record.lines.find((l) => l.id === lineId);
    const others = record.lines.filter((l) => l.accountId !== account.id);
    const naturalCash = line.cashValue !== undefined ? neg(line.cashValue) : "0";
    return {
      mode: "edit",
      transactionId: record.transactionId,
      lineId,
      originalRecord: record,
      splitOffLines: [],
      date: line.date,
      description: line.description || "",
      tags: line.tags || [],
      unitsInStr: isNegative(line.amount) ? "" : line.amount,
      unitsOutStr: isNegative(line.amount) ? neg(line.amount) : "",
      // A cost adjustment keeps its sign; a trade's comes from its units.
      valueStr: line.cashValue === undefined ? "" : isZero(line.amount) ? line.cashValue : abs(naturalCash),
      otherLines: others.map((o) => otherLineFromLine(o, o)),
    };
  }

  function startEdit(record, lineId) {
    setDraft(buildDraftFromRecord(record, lineId));
    setDraftError("");
  }

  // True if the trade being edited has actually changed since it was
  // opened (or, for a new trade, has anything entered at all). `key` is
  // stripped from otherLines before comparing since it's a fresh random
  // id every time, not a real content difference.
  function isDraftDirty() {
    if (!draft) return false;
    if (draft.mode === "new") {
      return !!(
        draft.description.trim() || draft.unitsInStr !== "" || draft.unitsOutStr !== "" ||
        draft.otherLines.length > 0 || draft.valueStr !== ""
      );
    }
    if (!draft.originalRecord) return false;
    const fresh = buildDraftFromRecord(draft.originalRecord, draft.lineId);
    const norm = (d) => JSON.stringify({ ...d, originalRecord: undefined, otherLines: d.otherLines.map(({ key, ...rest }) => rest) });
    return norm(draft) !== norm(fresh);
  }

  function selectMatch(candidate) {
    setDraft((d) => {
      if (!d) return d;
      const ol = otherLineFromLine(candidate.line, null);
      ol.matchedLineId = candidate.lineId;
      ol.matchedLine = candidate.line;
      return { ...d, otherLines: [...d.otherLines, ol] };
    });
  }

  // Splits an already-linked entry back into fully separate, unlinked
  // records — the exact reverse of a match. Nobody's data (including its
  // own date) is touched; each just goes back to standing alone.
  function unlinkNow() {
    if (!draft || !draft.originalRecord || draft.originalRecord.lines.length < 2) return;
    onLedgerOperations(buildUnlinkOperations(draft.originalRecord.lines)).then(reload);
    setDraft(null);
    setDraftError("");
  }

  // Rows sharing a date otherwise fall back to an arbitrary tiebreak — this
  // lets that order be set deliberately instead, via the up/down buttons
  // (settle: true — the moved row stays put on screen while the ledger
  // slides underneath it, like a date edit, so the same button is still
  // under the pointer for another click) or by dragging a row's handle.
  // Applied optimistically — see useAccountLedger's reorder().
  function moveRow(fromIdx, toIdx, { settle = false } = {}) {
    const patches = reorderSameDate(rows, fromIdx, toIdx);
    if (!patches) return;
    if (settle) pendingSettleId.current = rows[fromIdx].key;
    reorder(patches, () => onLedgerOperations(buildReorderOperations(patches)));
  }

  function commit() {
    if (!draft) return false;
    if (isZero(unitsDeltaOf(draft))) {
      if (!isCostAdjustment(draft)) { setDraftError("Enter units in or out (0 for a cost adjustment)."); return false; }
      if (isZero(parseOrZero(draft.valueStr))) { setDraftError("Enter the amount to add to the cost basis."); return false; }
      const held = rows.find((r) => r.key === editingKey)?.running ?? "0";
      if (!isPositive(held)) { setDraftError("No units are held on that date — date the adjustment before the sale."); return false; }
    }
    const newLines = draftLines(draft);
    // See AccountLedger.jsx's commit() for why every line is checked, not
    // just draft.date, and why this mirrors the backend's own check.
    const offender = newLines.find((l) => dateOutsideTaxYear(l.date, activeTaxYearStart));
    if (offender) {
      setDraftError(`${fmtDate(offender.date)} is outside the ${taxYearBounds(activeTaxYearStart).label} tax year.`);
      return false;
    }
    const operations = buildSaveOperations({
      primaryLineId: draft.mode === "edit" ? draft.lineId : null,
      newLines,
      splitOffLineIds: draft.splitOffLines.map((l) => l.id),
    });
    // Renumbering the neighbours goes in the same batch as the new line.
    const renumber = placement ? buildReorderOperations(placement.patches) : [];
    onLedgerOperations([...renumber, ...operations]).then(reload);
    setDraft(null);
    setDraftError("");
    return true;
  }

  function cancel() {
    if (draft && draft.mode === "edit") pendingSettleId.current = editingKey;
    setDraft(null);
    setDraftError("");
  }

  function deleteEntry() {
    if (!draft || !draft.originalRecord) return;
    onLedgerOperations(buildDeleteOperations(draft.lineId)).then(reload);
    setDraft(null);
    setDraftError("");
  }

  // Lets navigation elsewhere in the app check for, save, or discard an
  // in-progress edit here without lifting `draft` itself up to App.
  useEffect(() => {
    if (!guardRef) return;
    guardRef.current = { isDirty: isDraftDirty, commit, discard: cancel };
    return () => {
      guardRef.current = null;
    };
  });

  const gridCols = "110px 1fr 90px 90px 110px 100px";

  return (
    <div style={view === "ledger" ? ledgerPage : undefined}>
      <div className="flex items-start justify-between mb-5">
        <div>
          <div style={{ fontSize: 10.5, color: C.inkFaint, textTransform: "uppercase", letterSpacing: 0.8 }}>
            {["Stocks & Shares", tradingCurrency, account.counterparty, account.subtype].filter(Boolean).join(" · ")}
          </div>
          <h2 className="ll-serif" style={{ fontSize: 24, marginTop: 2 }}>{displayAccountName(account)} <span style={{ color: C.gold }}>{account.symbolTicker}</span></h2>
          <div className="ll-mono" style={{ fontSize: 22, marginTop: 6 }}>
            {fmtUnits(balance, unitsKey)} <span style={{ fontSize: 14, color: C.inkFaint }}>units</span>
            <span style={{ fontSize: 15, color: C.ink, marginLeft: 10 }}>{fmt(portfolioValue, tradingCurrency)}</span>
            {avgCost !== null && <span style={{ fontSize: 13, color: C.inkFaint, marginLeft: 10 }}>avg {fmt(avgCost, tradingCurrency)}/unit</span>}
          </div>
          <div style={{ fontSize: 12.5, color: C.inkFaint, marginTop: 2 }}>Cost basis {fmt(costBasis, tradingCurrency)}</div>
          <ImbalanceBadge account={account} currency={tradingCurrency} />
        </div>
        <div className="flex gap-2">
          <div className="flex rounded overflow-hidden" style={{ border: `1px solid ${C.line}` }}>
            <button onClick={() => setView("ledger")} title="Ledger" className="flex items-center gap-1.5 px-3" style={{ background: view === "ledger" ? C.paperDim : "transparent", color: view === "ledger" ? C.ink : C.inkFaint, fontSize: 13 }}>
              <TableProperties size={14} /> Ledger
            </button>
            <button onClick={() => setView("chart")} title="Chart" className="flex items-center gap-1.5 px-3" style={{ background: view === "chart" ? C.paperDim : "transparent", color: view === "chart" ? C.ink : C.inkFaint, fontSize: 13 }}>
              <TrendingUp size={14} /> Chart
            </button>
          </div>
          <button onClick={onEditAccount} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}`, fontSize: 13 }}>Edit account</button>
          <button
            onClick={() => { setDraft(blankStockDraft(defaultEntryDate(records, account.id, activeTaxYearStart, todayISO()))); setDraftError(""); }}
            disabled={!!draft || !loaded}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded"
            style={{ background: draft || !loaded ? C.inkFaint : C.ink, color: C.paper, fontSize: 13, cursor: draft || !loaded ? "default" : "pointer" }}
          >
            <Plus size={14} /> Add trade
          </button>
        </div>
      </div>

      {view === "chart" ? (
        <UnitsChart account={account} transactions={records} tradingCurrency={tradingCurrency} activeTaxYearStart={activeTaxYearStart} />
      ) : (
      <div style={ledgerTable}>
        <div className="grid" style={{ ...ledgerColumnTitles, gridTemplateColumns: gridCols, fontSize: 10.5, textTransform: "uppercase", letterSpacing: 0.6, color: C.inkFaint, padding: "10px 16px", borderBottom: `1px solid ${C.line}` }}>
          <div>Date</div><div>Description</div><div className="text-right">Units out</div><div className="text-right">Units in</div><div className="text-right">Balance</div><div />
        </div>

        {!loaded && <div style={{ padding: "24px 16px", fontSize: 13, color: C.inkFaint }}>Loading…</div>}

        {loaded && isNonZero(account.openingBalance) && (
          <div style={{ padding: "10px 16px", borderBottom: `1px solid ${C.lineSoft}` }}>
            <div className="grid items-center" style={{ gridTemplateColumns: gridCols, fontSize: 13.5, color: C.inkFaint }}>
              <div style={{ fontSize: 12.5 }}>—</div>
              <div style={{ fontStyle: "italic" }}>Opening balance</div>
              <div className="ll-mono text-right">{isNegative(account.openingBalance) ? <Amount value={neg(account.openingBalance)} code={unitsKey} kind="units" fracWidth={unitsWidth} /> : "—"}</div>
              <div className="ll-mono text-right">{isPositive(account.openingBalance) ? <Amount value={account.openingBalance} code={unitsKey} kind="units" fracWidth={unitsWidth} /> : "—"}</div>
              <div className="ll-mono text-right" style={{ fontWeight: 600 }}><Amount value={account.openingBalance} code={unitsKey} kind="units" fracWidth={unitsWidth} /></div>
              <div />
            </div>
            <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 3, paddingLeft: 118 }}>
              Cost {fmtPlain(account.openingBalanceCashValue ?? "0", tradingCurrency)} · Worth {fmtPlain(account.openingBalanceCashValue ?? "0", tradingCurrency)}
            </div>
          </div>
        )}

        {loaded && rows.length === 0 && !draft && <div style={{ padding: "24px 16px", fontSize: 13, color: C.inkFaint }}>No trades yet in this account.</div>}

        {rows.map((r, idx) => {
          const key = r.key;
          const isEditing = key === editingKey;
          const unitsOut = isNegative(r.line.amount) ? neg(r.line.amount) : null;
          const unitsIn = isPositive(r.line.amount) ? r.line.amount : null;
          const natural = r.line.cashValue !== undefined ? neg(r.line.cashValue) : null;
          const unmatched = r.record.transactionId === null;
          const hasAbove = !draft && idx > 0 && rows[idx - 1].line.date === r.line.date;
          const hasBelow = !draft && idx < rows.length - 1 && rows[idx + 1].line.date === r.line.date;

          if (isEditing) {
            const unitsSide = draft.unitsOutStr !== "" && draft.unitsInStr === "" ? "out" : "in";
            return (
              <div key={key} ref={(el) => (rowRefs.current[key] = el)} style={{ borderBottom: `1px solid ${C.lineSoft}`, background: C.paperDim, padding: "10px 16px" }}>
                <div className="grid items-center" style={{ gridTemplateColumns: gridCols, gap: 8 }}>
                  <input type="date" autoFocus value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} style={miniInput} />
                  <input type="text" placeholder="Description" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} style={miniInput} />
                  <input
                    type="number" step="any" placeholder="Out" value={draft.unitsOutStr}
                    onChange={(e) => setDraft({ ...draft, unitsOutStr: e.target.value })}
                    className="ll-mono text-right" style={{ ...miniInput, color: C.debit }}
                    onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") cancel(); }}
                  />
                  <input
                    type="number" step="any" placeholder="In" value={draft.unitsInStr}
                    onChange={(e) => setDraft({ ...draft, unitsInStr: e.target.value })}
                    className="ll-mono text-right" style={{ ...miniInput, color: C.credit }}
                    onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") cancel(); }}
                  />
                  <div className="ll-mono text-right" style={{ fontWeight: 600, fontSize: 13.5 }}><Amount value={r.running} code={unitsKey} kind="units" fracWidth={unitsWidth} /></div>
                  <div className="flex gap-1 justify-end">
                    <button onClick={commit} title="Save" style={iconBtn(C.credit)}><Check size={15} /></button>
                    <button onClick={cancel} title="Cancel" style={iconBtn(C.inkFaint)}><X size={15} /></button>
                  </div>
                </div>

                <div className="mt-2" style={{ paddingLeft: 118 }}>
                  <div style={{ fontSize: 12, color: C.inkSoft, marginBottom: 4 }}>
                    {isCostAdjustment(draft) ? "Cost adjustment" : "Value"} <span style={{ color: C.inkFaint, fontWeight: 400 }}>— {isCostAdjustment(draft) ? "added to the cost basis; a negative amount reduces it" : unitsSide === "out" ? "received for the units sold" : "paid for the units acquired"}</span>
                  </div>
                  <div className="grid items-center" style={{ gridTemplateColumns: gridCols, gap: 8 }}>
                    <input
                      type="number" step="any" placeholder={tradingCurrency} value={draft.valueStr}
                      onChange={(e) => setDraft({ ...draft, valueStr: e.target.value })}
                      className="ll-mono text-right"
                      style={{ ...miniInput, gridColumn: unitsSide === "out" ? 3 : 4, color: unitsSide === "in" ? C.debit : C.credit }}
                    />
                    <div className="ll-mono" style={{ gridColumn: 5, fontSize: 12.5, color: C.inkFaint }}>{draft.valueStr !== "" ? tradingCurrency : ""}</div>
                  </div>
                </div>

                <div className="mt-2" style={{ paddingLeft: 118 }}>
                  <TagsEditor tags={draft.tags} onChange={(tags) => setDraft({ ...draft, tags })} knownTags={knownTags} />
                </div>

                {siblings.length > 0 && (
                  <div className="mt-2" style={{ paddingLeft: 118, fontSize: 11.5, color: C.inkFaint }}>
                    Also part of this entry, on this account: {siblings.map((l) => `${fmtUnits(l.amount, unitsKey)} units on ${fmtDate(l.date)}`).join(", ")} — edit from its own row.
                  </div>
                )}

                <OtherLinesEditor
                  draft={draft}
                  account={account}
                  accounts={accounts}
                  symbols={symbols}
                  groupLevels={groupLevels}
                  otherLineCandidates={otherLineCandidates}
                  updateOtherLine={updateOtherLine}
                  removeOtherLine={removeOtherLine}
                  selectMatchForOtherLine={selectMatchForOtherLine}
                  addOtherLine={addOtherLine}
                  onNewAccount={onNewAccount}
                  paddingLeft={118}
                />

                {draft.splitOffLines.length > 0 && (
                  <div className="mt-2" style={{ paddingLeft: 118, fontSize: 11.5, color: C.inkFaint }}>
                    The removed line will be saved as a separate, unlinked entry — not deleted.
                  </div>
                )}

                {draft.otherLines.length === 0 && matchCandidates.length > 0 && (
                  <div className="mt-2" style={{ paddingLeft: 118 }}>
                    <div style={{ fontSize: 11, color: C.inkFaint, marginBottom: 4, textTransform: "uppercase", letterSpacing: 0.5 }}>Possible matches</div>
                    <div className="flex flex-col gap-1">
                      {matchCandidates.map((c) => (
                        <button
                          key={c.lineId}
                          type="button"
                          onClick={() => selectMatch(c)}
                          className="flex items-center justify-between px-2 py-1.5 rounded text-left"
                          style={{ border: `1px solid ${C.line}`, background: C.card }}
                        >
                          <span style={{ fontSize: 12.5 }}>
                            <strong>{displayAccountName(c.account)}</strong> · {fmtDate(c.line.date)}{c.line.description ? ` · ${c.line.description}` : ""}
                          </span>
                          <span className="ll-mono" style={{ fontSize: 12.5, color: candidateIsNegative(c) ? C.debit : C.credit }}>{formatCandidateAmount(c)}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between mt-2">
                  <span style={{ fontSize: 12, color: draftError ? C.debit : C.inkFaint }}>
                    {draftError || (draft.otherLines.length > 0 || siblings.length > 0 ? "Value leg linked" : "Value side unmatched — can be matched to a cash account later")}
                  </span>
                  {draft.mode === "edit" && (
                    <div className="flex items-center gap-3">
                      {draft.originalRecord && draft.originalRecord.lines.length >= 2 && (
                        <button onClick={unlinkNow} title="Split back into separate, unlinked entries" className="flex items-center gap-1" style={{ fontSize: 12, color: C.gold }}><Unlink2 size={12} /> Unlink</button>
                      )}
                      <button onClick={deleteEntry} className="flex items-center gap-1" style={{ fontSize: 12, color: C.debit }}><Trash2 size={12} /> Delete</button>
                    </div>
                  )}
                </div>
              </div>
            );
          }

          return (
            <div
              key={key}
              ref={(el) => (rowRefs.current[key] = el)}
              onClick={() => (draft || isDragClick() ? null : startEdit(r.record, r.line.id))}
              className="ll-row cursor-pointer"
              style={{ padding: "10px 16px", borderBottom: `1px solid ${C.lineSoft}` }}
            >
              <div className="grid items-center" style={{ gridTemplateColumns: gridCols, fontSize: 13.5 }}>
                <div style={{ color: C.inkSoft, fontSize: 12.5 }}>{fmtDate(r.line.date)}</div>
                <div className="flex items-center gap-2" style={{ minWidth: 0 }}>
                  {r.line.description || <span style={{ color: C.inkFaint }}>—</span>}
                  {unmatched && <span title="Value side not yet matched to another account"><AlertTriangle size={12} color={C.gold} /></span>}
                  <TagChips tags={r.line.tags} />
                </div>
                <div className="ll-mono text-right" style={{ color: unitsOut ? C.debit : C.inkFaint }}>{unitsOut ? <Amount value={unitsOut} code={unitsKey} kind="units" fracWidth={unitsWidth} /> : "—"}</div>
                <div className="ll-mono text-right" style={{ color: unitsIn ? C.credit : C.inkFaint }}>{unitsIn ? <Amount value={unitsIn} code={unitsKey} kind="units" fracWidth={unitsWidth} /> : "—"}</div>
                <div className="ll-mono text-right" style={{ fontWeight: 600 }}><Amount value={r.running} code={unitsKey} kind="units" fracWidth={unitsWidth} /></div>
                <div className="flex justify-end items-center gap-0.5">
                  {(hasAbove || hasBelow) && (
                    <span
                      onPointerDown={(e) => startDrag(e, key)}
                      onClick={(e) => e.stopPropagation()}
                      title="Drag to reorder among same-date entries"
                      style={{ padding: 2, cursor: "grab", touchAction: "none", display: "flex" }}
                    >
                      <GripVertical size={13} color={C.inkFaint} />
                    </span>
                  )}
                  {hasAbove && (
                    <button onClick={(e) => { e.stopPropagation(); moveRow(idx, idx - 1, { settle: true }); }} title="Move earlier among same-date entries" style={{ padding: 2 }}>
                      <ChevronUp size={13} color={C.inkFaint} />
                    </button>
                  )}
                  {hasBelow && (
                    <button onClick={(e) => { e.stopPropagation(); moveRow(idx, idx + 1, { settle: true }); }} title="Move later among same-date entries" style={{ padding: 2 }}>
                      <ChevronDown size={13} color={C.inkFaint} />
                    </button>
                  )}
                  <button
                    onClick={(e) => { e.stopPropagation(); setDraft({ ...blankStockDraft(r.line.date), afterKey: r.key }); setDraftError(""); }}
                    disabled={!!draft}
                    title="Add trade below"
                    style={{ padding: 2, visibility: draft ? "hidden" : "visible" }}
                  >
                    <Plus size={13} color={C.inkFaint} />
                  </button>
                  <Pencil size={13} color={C.inkFaint} />
                </div>
              </div>
              <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 3, paddingLeft: 118 }}>
                {natural !== null && (isZero(r.line.amount)
                  ? <>Cost adjustment {fmtPlain(r.line.cashValue, r.line.cashCurrency)} · </>
                  : <>Value {fmtPlain(natural, r.line.cashCurrency)} · </>)}
                Cost {fmtPlain(round(r.runningCost, places.moneyPlaces), tradingCurrency)} · Worth {fmtPlain(round(r.runningValue, places.moneyPlaces), tradingCurrency)}
                {r.others.length > 0 ? ` · ${r.others.map((a) => displayAccountName(a)).join(", ")}` : " · unmatched"}
              </div>
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
}
