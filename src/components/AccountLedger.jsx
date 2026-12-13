import { useEffect, useMemo, useState } from "react";
import { Plus, Trash2, Check, X, ArrowLeftRight, AlertTriangle, Pencil, Unlink2, TrendingUp, TableProperties, FileUp, Link2, ListChecks, ChevronUp, ChevronDown, GripVertical } from "lucide-react";
import { C, TYPES } from "../lib/theme";
import { fmt, todayISO, fmtDate, displayAccountName, fracWidth } from "../lib/format";
import { parseOrZero, add, sub, neg, abs, isZero, isNegative, isPositive, isNonZero } from "../lib/decimal";
import { reorderSameDate, placeNewLine } from "../lib/grouping";
import { formatCandidateAmount, candidateIsNegative, balanceHint } from "../lib/matching";
import { dateOutsideTaxYear, taxYearBounds, defaultEntryDate } from "../lib/isa";
import { buildSaveOperations, buildUnlinkOperations, buildDeleteOperations, buildReorderOperations } from "../lib/ledgerOperations";
import { blankOtherLine, useOtherLines, OtherLinesEditor } from "./otherLines";
import { StatementImport } from "./StatementImport";
import { TradeImport } from "./TradeImport";
import { QuickLink } from "./QuickLink";
import { BulkMatch } from "./BulkMatch";
import { useAccountLedger } from "./useAccountLedger";
import { useMatchCandidates } from "./useMatchCandidates";
import { useLedgerRowAnimation } from "./useLedgerRowAnimation";
import { BalanceChart } from "./charts";
import { iconBtn, miniInput, ImbalanceBadge, TagChips, TagsEditor, Amount, ledgerPage, ledgerTable, ledgerColumnTitles } from "./ui";

// A record's stable row identity: its transaction id when linked, or
// "line-<id>" for a standalone one — used for React keys, row refs, and
// the currently-editing comparison. Never sent to the backend; purely a
// client-side convenience for telling rows apart.
function rowKey(record) {
  return record.transactionId || `line-${record.lines[0].id}`;
}

function blankDraft(date, presetOtherId) {
  return {
    mode: "new",
    transactionId: null,
    lineId: null,
    date,
    description: "",
    tags: [],
    otherLines: presetOtherId ? [blankOtherLine(presetOtherId)] : [],
    splitOffLines: [],
    inAmountStr: "",
    outAmountStr: "",
    exchangeChecked: false,
    exchangeOutStr: "",
    exchangeInStr: "",
    exchangeCurrency: "",
  };
}

export function AccountLedger({ account, accounts, currencies, symbols, groupLevels, activeTaxYearStart, balance, knownTags = [], onEditAccount, onLedgerOperations, onNewAccount, onStatementImported, guardRef }) {
  const [draft, setDraft] = useState(null);
  const [draftError, setDraftError] = useState("");
  const [view, setView] = useState("ledger");
  const [importing, setImporting] = useState(false);
  const [importingTrades, setImportingTrades] = useState(false);
  const [quickLinking, setQuickLinking] = useState(false);
  const [bulkMatching, setBulkMatching] = useState(false);

  // This account's own records — fetched on mount and whenever the
  // account changes, discarded on navigating away. reload() is called
  // after this ledger's own mutations succeed.
  const { records, loaded, reload, reorder } = useAccountLedger(account.id);

  // If both In and Out are filled, the saved line is their difference —
  // e.g. In 50 / Out 20 saves as an increase of 30. Amounts are canonical
  // decimal strings (see CLAUDE.md); blank or unparseable counts as zero.
  function draftDelta(d) {
    return sub(parseOrZero(d.inAmountStr), parseOrZero(d.outAmountStr));
  }

  function exchangeDelta(d) {
    return sub(parseOrZero(d.exchangeInStr), parseOrZero(d.exchangeOutStr));
  }

  const { otherLineFromLine, resolveOtherLine, addOtherLine, removeOtherLine, updateOtherLine, otherLineCandidates, selectMatchForOtherLine } = useOtherLines(
    account, accounts, draft, setDraft,
    (d) => {
      const delta = draftDelta(d);
      return !isZero(delta) ? { isOut: isPositive(delta), amountStr: abs(delta) } : null;
    }
  );

  // This account's own line plus whichever other legs are active — the
  // full lines array a save of this record would carry. No `id` here:
  // ledgerOperations.js decides the record's identity (transactionId or
  // lineId) separately from this content.
  // A new entry's place among the lines already on its date — see
  // lib/grouping.js's placeNewLine().
  const placement = useMemo(
    () => (draft && draft.mode === "new" ? placeNewLine(records, account.id, draft.date, draft.afterKey) : null),
    [records, draft, account]
  );

  function draftLines(d) {
    const delta = draftDelta(d);
    const line1 = { accountId: account.id, amount: delta, date: d.date || todayISO(), description: (d.description || "").trim() };
    if (d.tags && d.tags.length) line1.tags = d.tags;

    // Keep this line's place among its same-date neighbours — without
    // its `order` it would sort first while being edited, and saving
    // would clear it (updateLine replaces the whole line). Only while the
    // date is unchanged: a different date is a different group, where the
    // old position means nothing.
    const original = d.mode === "edit" ? d.originalRecord.lines.find((l) => l.accountId === account.id) : null;
    if (original && original.order !== undefined && original.date === line1.date) line1.order = original.order;
    if (d.mode === "new" && placement?.order !== undefined) line1.order = placement.order;

    // The exchange tag is kept regardless of whether this leg is linked —
    // it's useful as a record of the rate at entry time even once a real
    // counterpart line exists, not just while still searching for one.
    if (d.exchangeChecked && d.exchangeCurrency && (d.exchangeOutStr !== "" || d.exchangeInStr !== "")) {
      line1.exchangeAmount = exchangeDelta(d);
      line1.exchangeCurrency = d.exchangeCurrency;
    }

    const activeOtherLines = d.otherLines.filter((ol) => {
      if (!ol.accountId) return false;
      if (ol.matchedLineId) return true;
      const olAcc = accounts.find((a) => a.id === ol.accountId);
      return olAcc && olAcc.type === "investment" ? ol.unitsStr !== "" : ol.amountStr !== "";
    });
    return [line1, ...activeOtherLines.map((ol) => resolveOtherLine(d, ol))];
  }

  const editingKey = draft ? (draft.mode === "edit" ? (draft.transactionId || `line-${draft.lineId}`) : "DRAFT_NEW") : null;

  // Live balance status for the entry being edited — built from the exact
  // lines that would be saved (matched/preserved amounts included), so
  // the imbalance shown here always matches what a saved row would show.
  const draftHint = useMemo(() => {
    if (!draft || isZero(draftDelta(draft))) return null;
    return balanceHint(draftLines(draft), accounts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, accounts]);

  // Match candidates for the row currently being edited — only offered
  // before any other account has been added, since matching decides what
  // that first link should be. Search parameters depend on whether an
  // exchange tag is set:
  //   - no exchange tag: look for the opposite amount in another account
  //     that shares this account's currency
  //   - exchange tag set: look for the opposite of the *exchange* amount,
  //     in an account of the *exchange* currency
  // Either way: never the same account, and within 3 days either side.
  // Searched server-side (mirrored mode), so this also picks up the cash
  // side of stock trades automatically — see api.getMatchCandidates.
  const matchParams = useMemo(() => {
    if (!draft || draft.otherLines.length > 0) return null;
    const delta = draftDelta(draft);
    if (isZero(delta) || !draft.date) return null;

    let targetAmount = neg(delta);
    let targetCurrency = account.currency;
    if (draft.exchangeChecked && draft.exchangeCurrency && (draft.exchangeOutStr !== "" || draft.exchangeInStr !== "")) {
      targetAmount = neg(exchangeDelta(draft));
      targetCurrency = draft.exchangeCurrency;
    }

    return { currency: targetCurrency, amount: targetAmount, date: draft.date, excludeAccountIds: [account.id] };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, account]);
  const matchCandidates = useMatchCandidates(matchParams);

  // Once a split has more than one leg, each not-yet-assigned leg also
  // gets its own candidate search — see useOtherLines.

  // Substitutes/appends the in-progress draft's own record into the
  // fetched list, so the row being edited (and its running-balance
  // effect on rows after it) previews live without waiting on a save.
  const effectiveRecords = useMemo(() => {
    let list = records;
    if (draft && draft.mode === "edit") {
      const key = draft.transactionId || `line-${draft.lineId}`;
      list = list.map((r) => {
        if (rowKey(r) !== key) return r;
        const lines = draftLines(draft);
        if (!draft.transactionId) lines[0] = { ...lines[0], id: draft.lineId };
        return { transactionId: draft.transactionId, lines };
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

  // Each row is sorted and balanced by *its own account's line's own
  // date* — different legs of a linked entry can carry different dates,
  // so the record itself no longer has one date to sort by.
  const rows = useMemo(() => {
    const relevant = effectiveRecords
      .filter((r) => r.lines.some((l) => l.accountId === account.id))
      .map((r) => ({ record: r, line: r.lines.find((l) => l.accountId === account.id) }));
    const sorted = relevant.sort((a, b) => {
      if (a.line.date !== b.line.date) return a.line.date < b.line.date ? -1 : 1;
      const ao = a.line.order ?? 0, bo = b.line.order ?? 0;
      if (ao !== bo) return ao - bo;
      return rowKey(a.record).localeCompare(rowKey(b.record));
    });
    let running = account.openingBalance ?? "0";
    return sorted.map(({ record, line }) => {
      running = add(running, line.amount ?? "0");
      const others = record.lines.filter((l) => l.accountId !== account.id).map((l) => accounts.find((a) => a.id === l.accountId)).filter(Boolean);
      return { record, line, running, others, key: rowKey(record) };
    });
  }, [effectiveRecords, account, accounts]);

  const { rowRefs, pendingSettleId, startDrag, isDragClick } = useLedgerRowAnimation(rows, editingKey, { onReorder: moveRow });

  // One width for the Out/In/Balance columns: the running balance can't
  // have more decimals than the amounts that built it.
  const amountWidth = useMemo(
    () => fracWidth([account.openingBalance, ...rows.flatMap((r) => [r.line.amount, r.running])].map((value) => ({ value, code: account.currency }))),
    [rows, account.openingBalance, account.currency]
  );

  // Pure builder so the same construction can be used both to actually
  // start an edit and, from isDraftDirty, to compute what a "clean"
  // (freshly-opened, unedited) draft for this record would look like —
  // comparing the two is how a dirty edit is detected.
  function buildDraftFromRecord(record) {
    const line = record.lines.find((l) => l.accountId === account.id);
    const others = record.lines.filter((l) => l.accountId !== account.id);
    return {
      mode: "edit",
      transactionId: record.transactionId,
      lineId: record.transactionId ? null : line.id,
      originalRecord: record,
      date: line.date,
      description: line.description || "",
      tags: line.tags || [],
      inAmountStr: isPositive(line.amount) ? line.amount : "",
      outAmountStr: isNegative(line.amount) ? neg(line.amount) : "",
      exchangeChecked: line.exchangeAmount !== undefined,
      exchangeOutStr: isNegative(line.exchangeAmount) ? neg(line.exchangeAmount) : "",
      exchangeInStr: isPositive(line.exchangeAmount) ? line.exchangeAmount : "",
      exchangeCurrency: line.exchangeCurrency ? line.exchangeCurrency : "",
      otherLines: others.map((o) => otherLineFromLine(o, o)),
      splitOffLines: [],
    };
  }

  function startEdit(record) {
    setDraft(buildDraftFromRecord(record));
    setDraftError("");
  }

  // True if the row being edited has actually changed since it was
  // opened (or, for a new entry, has anything entered at all) — used to
  // decide whether navigating away should just quietly drop it or ask
  // first. `key` is stripped from otherLines before comparing since it's
  // a fresh random id every time, not a real content difference.
  function isDraftDirty() {
    if (!draft) return false;
    if (draft.mode === "new") {
      return !!(
        draft.description.trim() || draft.inAmountStr !== "" || draft.outAmountStr !== "" ||
        draft.otherLines.length > 0 || (draft.exchangeChecked && (draft.exchangeOutStr !== "" || draft.exchangeInStr !== ""))
      );
    }
    if (!draft.originalRecord) return false;
    const fresh = buildDraftFromRecord(draft.originalRecord);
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

  // Splits an already-linked entry back into separate, unlinked records —
  // the exact reverse of a match. No side's data (including its own date)
  // is touched; each just goes back to standing alone.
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

  // This account's own line's existing id — whether the record was
  // already standalone (draft.lineId) or already linked (not tracked on
  // draft directly; found from the original record's own lines) — or
  // null for a brand-new entry.
  function primaryLineIdOf(d) {
    if (d.mode !== "edit") return null;
    if (d.lineId) return d.lineId;
    const line = d.originalRecord.lines.find((l) => l.accountId === account.id);
    return line ? line.id : null;
  }

  function commit() {
    if (!draft) return false;
    const delta = draftDelta(draft);
    if (isZero(delta)) { setDraftError("Enter an amount in In or Out."); return false; }
    const newLines = draftLines(draft);
    // Hard-blocked client-side (matching the backend's own independent
    // check — see LedgerStateService::assertOperationDatesInActiveTaxYear())
    // before ever hitting the network, so the error is immediate and
    // specific. Checks every line about to be saved, not just draft.date
    // — a matched existing line keeps its own original date (see
    // otherLines.jsx's resolveOtherLine), which can differ from it.
    const offender = newLines.find((l) => dateOutsideTaxYear(l.date, activeTaxYearStart));
    if (offender) {
      setDraftError(`${fmtDate(offender.date)} is outside the ${taxYearBounds(activeTaxYearStart).label} tax year.`);
      return false;
    }
    const operations = buildSaveOperations({
      primaryLineId: primaryLineIdOf(draft),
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
    // The row is about to snap back to its original date/position — keep
    // following it with the same scroll-sync treatment it had while being
    // edited, even though `draft` (and so `editingKey`) is about to clear.
    if (draft && draft.mode === "edit") pendingSettleId.current = editingKey;
    setDraft(null);
    setDraftError("");
  }

  function deleteEntry() {
    if (!draft || !draft.originalRecord) return;
    onLedgerOperations(buildDeleteOperations(draft.originalRecord, account.id)).then(reload);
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

  return (
    <div style={view === "ledger" ? ledgerPage : undefined}>
      <div className="flex items-start justify-between mb-5">
        <div>
          <div style={{ fontSize: 10.5, color: C.inkFaint, textTransform: "uppercase", letterSpacing: 0.8 }}>
            {[TYPES.find((t) => t.key === account.type)?.label, account.currency, account.counterparty, account.subtype].filter(Boolean).join(" · ")}
          </div>
          <h2 className="ll-serif" style={{ fontSize: 24, marginTop: 2 }}>{displayAccountName(account)}</h2>
          <div className="ll-mono" style={{ fontSize: 22, marginTop: 6, color: isNegative(balance) ? C.debit : C.ink }}>{fmt(balance, account.currency)}</div>
          <ImbalanceBadge account={account} currency={account.currency} />
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <div className="flex rounded overflow-hidden" style={{ border: `1px solid ${C.line}` }}>
            <button onClick={() => setView("ledger")} title="Ledger" className="flex items-center gap-1.5 px-3" style={{ background: view === "ledger" ? C.paperDim : "transparent", color: view === "ledger" ? C.ink : C.inkFaint, fontSize: 13 }}>
              <TableProperties size={14} /> Ledger
            </button>
            <button onClick={() => setView("chart")} title="Chart" className="flex items-center gap-1.5 px-3" style={{ background: view === "chart" ? C.paperDim : "transparent", color: view === "chart" ? C.ink : C.inkFaint, fontSize: 13 }}>
              <TrendingUp size={14} /> Chart
            </button>
          </div>
          <button onClick={onEditAccount} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}`, fontSize: 13 }}>Edit account</button>
          {(account.type === "asset" || account.type === "liability") && (
            <button onClick={() => setImporting(true)} disabled={!!draft || !loaded} className="flex items-center gap-1.5 px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}`, fontSize: 13, color: draft || !loaded ? C.inkFaint : C.ink }}>
              <FileUp size={14} /> Import statement
            </button>
          )}
          {account.type === "asset" && account.isaKind && (
            <button onClick={() => setImportingTrades(true)} disabled={!!draft || !loaded} className="flex items-center gap-1.5 px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}`, fontSize: 13, color: draft || !loaded ? C.inkFaint : C.ink }}>
              <FileUp size={14} /> Import trades
            </button>
          )}
          <button onClick={() => setQuickLinking(true)} disabled={!!draft || !loaded} className="flex items-center gap-1.5 px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}`, fontSize: 13, color: draft || !loaded ? C.inkFaint : C.ink }}>
            <Link2 size={14} /> Quick link
          </button>
          <button onClick={() => setBulkMatching(true)} disabled={!!draft || !loaded} className="flex items-center gap-1.5 px-3 py-1.5 rounded" style={{ border: `1px solid ${C.line}`, fontSize: 13, color: draft || !loaded ? C.inkFaint : C.ink }}>
            <ListChecks size={14} /> Bulk match
          </button>
          <button
            onClick={() => { setDraft(blankDraft(defaultEntryDate(records, account.id, activeTaxYearStart, todayISO()))); setDraftError(""); }}
            disabled={!!draft || !loaded}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded"
            style={{ background: draft || !loaded ? C.inkFaint : C.ink, color: C.paper, fontSize: 13, cursor: draft || !loaded ? "default" : "pointer" }}
          >
            <Plus size={14} /> Add entry
          </button>
        </div>
      </div>

      {importingTrades && (
        <TradeImport wrapper={account} accounts={accounts} onClose={() => setImportingTrades(false)} onImported={() => onStatementImported().then(reload)} />
      )}

      {importing && (
        <StatementImport account={account} onClose={() => setImporting(false)} onImported={() => onStatementImported().then(reload)} />
      )}

      {quickLinking && (
        <QuickLink
          onNewAccount={onNewAccount}
          account={account}
          accounts={accounts}
          symbols={symbols}
          groupLevels={groupLevels}
          records={records}
          activeTaxYearStart={activeTaxYearStart}
          onClose={() => setQuickLinking(false)}
          onLink={(operations) => onLedgerOperations(operations).then(reload)}
        />
      )}

      {bulkMatching && (
        <BulkMatch account={account} onClose={() => setBulkMatching(false)} onLink={(operations) => onLedgerOperations(operations).then(reload)} />
      )}

      {view === "chart" ? (
        <BalanceChart account={account} transactions={records} activeTaxYearStart={activeTaxYearStart} />
      ) : (
      <div style={ledgerTable}>
        <div className="grid" style={{ ...ledgerColumnTitles, gridTemplateColumns: "120px 1fr 170px 100px 100px 120px 100px", fontSize: 10.5, textTransform: "uppercase", letterSpacing: 0.6, color: C.inkFaint, padding: "10px 16px", borderBottom: `1px solid ${C.line}` }}>
          <div>Date</div><div>Description</div><div>Transfer</div><div className="text-right">Out</div><div className="text-right">In</div><div className="text-right">Balance</div><div />
        </div>

        {!loaded && <div style={{ padding: "24px 16px", fontSize: 13, color: C.inkFaint }}>Loading…</div>}

        {loaded && isNonZero(account.openingBalance) && (
          <div
            className="grid"
            style={{ gridTemplateColumns: "120px 1fr 170px 100px 100px 120px 100px", fontSize: 13.5, padding: "10px 16px", borderBottom: `1px solid ${C.lineSoft}`, alignItems: "center", color: C.inkFaint }}
          >
            <div style={{ fontSize: 12.5 }}>—</div>
            <div style={{ fontStyle: "italic" }}>Opening balance</div>
            <div />
            <div className="ll-mono text-right">{isNegative(account.openingBalance) ? <Amount value={neg(account.openingBalance)} code={account.currency} fracWidth={amountWidth} /> : "—"}</div>
            <div className="ll-mono text-right">{isPositive(account.openingBalance) ? <Amount value={account.openingBalance} code={account.currency} fracWidth={amountWidth} /> : "—"}</div>
            <div className="ll-mono text-right" style={{ fontWeight: 600 }}><Amount value={account.openingBalance} code={account.currency} fracWidth={amountWidth} /></div>
            <div />
          </div>
        )}

        {loaded && rows.length === 0 && !draft && <div style={{ padding: "24px 16px", fontSize: 13, color: C.inkFaint }}>No entries yet in this account.</div>}

        {rows.map((r, idx) => {
          const key = r.key;
          const isEditing = key === editingKey;
          const out = isNegative(r.line.amount) ? neg(r.line.amount) : null;
          const inn = isPositive(r.line.amount) ? r.line.amount : null;
          const hint = balanceHint(r.record.lines, accounts);
          const unbalanced = hint.type === "unbalanced";
          // "single-fx" is still an unpaired line (it just also carries an
          // exchange-tag rate to show — see lib/matching.js) and must get
          // the same "still needs a match" highlight a plain single-sided
          // line does, unlike "fx" (a genuinely linked, already-resolved
          // two-line pair), which deliberately gets no highlight at all.
          const single = hint.type === "single" || hint.type === "single-fx";
          const iconColor = unbalanced ? C.debit : C.gold;
          const flagBg = unbalanced ? C.debitBg : single ? C.goldBg : "transparent";
          const flagBorder = unbalanced ? C.debit : single ? C.gold : "transparent";
          const hasAbove = !draft && idx > 0 && rows[idx - 1].line.date === r.line.date;
          const hasBelow = !draft && idx < rows.length - 1 && rows[idx + 1].line.date === r.line.date;

          if (isEditing) {
            return (
              <div key={key} ref={(el) => (rowRefs.current[key] = el)} style={{ borderBottom: `1px solid ${C.lineSoft}`, background: C.paperDim, padding: "10px 16px" }}>
                <div className="grid items-center" style={{ gridTemplateColumns: "120px 1fr 170px 100px 100px 120px 100px", gap: 8 }}>
                  <input type="date" autoFocus value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} style={miniInput} />
                  <input type="text" placeholder="Description" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} style={miniInput} />
                  <div style={{ fontSize: 12, color: C.inkFaint, fontStyle: draft.otherLines.length === 0 ? "italic" : "normal" }}>
                    {draft.otherLines.length === 0 ? "unmatched" : draft.otherLines.length === 1 ? "linked below" : `${draft.otherLines.length}-way split below`}
                  </div>
                  <input
                    type="number" step="any" placeholder="Out" value={draft.outAmountStr}
                    onChange={(e) => setDraft({ ...draft, outAmountStr: e.target.value })}
                    className="ll-mono text-right" style={{ ...miniInput, color: C.debit }}
                    onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") cancel(); }}
                  />
                  <input
                    type="number" step="any" placeholder="In" value={draft.inAmountStr}
                    onChange={(e) => setDraft({ ...draft, inAmountStr: e.target.value })}
                    className="ll-mono text-right" style={{ ...miniInput, color: C.credit }}
                    onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") cancel(); }}
                  />
                  <div className="ll-mono text-right" style={{ fontWeight: 600, fontSize: 13.5, color: isNegative(r.running) ? C.debit : C.ink }}><Amount value={r.running} code={account.currency} fracWidth={amountWidth} /></div>
                  <div className="flex gap-1 justify-end">
                    <button onClick={commit} title="Save" style={iconBtn(C.credit)}><Check size={15} /></button>
                    <button onClick={cancel} title="Cancel" style={iconBtn(C.inkFaint)}><X size={15} /></button>
                  </div>
                </div>

                <div className="mt-2" style={{ paddingLeft: 128 }}>
                  <TagsEditor tags={draft.tags} onChange={(tags) => setDraft({ ...draft, tags })} knownTags={knownTags} />
                </div>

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
                  paddingLeft={128}
                />

                <div className="mt-2" style={{ paddingLeft: 128 }}>
                  <label className="flex items-center gap-2" style={{ fontSize: 12, color: C.inkSoft }}>
                    <input type="checkbox" checked={!!draft.exchangeChecked} onChange={(e) => setDraft({ ...draft, exchangeChecked: e.target.checked })} />
                    Exchange
                    <span style={{ fontSize: 11, color: C.inkFaint }}>
                      {draft.otherLines.length === 0 ? "— the equivalent in another currency, for matching" : "— kept for reference"}
                    </span>
                  </label>
                  {draft.exchangeChecked && (
                    <div className="grid items-center mt-1.5" style={{ gridTemplateColumns: "120px 1fr 170px 100px 100px 120px 100px", gap: 8 }}>
                      <div />
                      <select value={draft.exchangeCurrency} onChange={(e) => setDraft({ ...draft, exchangeCurrency: e.target.value })} style={{ ...miniInput, width: 90 }}>
                        <option value="">currency…</option>
                        {currencies.filter((c) => c.code !== account.currency).map((c) => (
                          <option key={c.code} value={c.code}>{c.code}</option>
                        ))}
                      </select>
                      <div />
                      <input
                        type="number" step="any" placeholder="Out" value={draft.exchangeOutStr}
                        onChange={(e) => setDraft({ ...draft, exchangeOutStr: e.target.value })}
                        className="ll-mono text-right" style={{ ...miniInput, color: C.debit }}
                      />
                      <input
                        type="number" step="any" placeholder="In" value={draft.exchangeInStr}
                        onChange={(e) => setDraft({ ...draft, exchangeInStr: e.target.value })}
                        className="ll-mono text-right" style={{ ...miniInput, color: C.credit }}
                      />
                      <div />
                      <div />
                    </div>
                  )}
                </div>

                {draft.otherLines.length === 0 && matchCandidates.length > 0 && (
                  <div className="mt-2" style={{ paddingLeft: 128 }}>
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

                {draft.splitOffLines.length > 0 && (
                  <div className="mt-2" style={{ paddingLeft: 128, fontSize: 11.5, color: C.inkFaint }}>
                    {draft.splitOffLines.length} removed line{draft.splitOffLines.length > 1 ? "s" : ""} will be saved as separate, unlinked entries — not deleted.
                  </div>
                )}

                <div className="flex items-center justify-between mt-2">
                  <span style={{ fontSize: 12, color: draftError ? C.debit : draftHint && draftHint.type === "unbalanced" ? C.debit : draftHint && (draftHint.type === "balanced" || draftHint.type === "fx") ? C.credit : C.inkFaint }}>
                    {draftError || (draftHint ? draftHint.message : "Enter an amount to see balance status") + (draft.inAmountStr && draft.outAmountStr ? " · saving the difference" : "")}
                  </span>
                  {draft.mode === "edit" && (
                    <div className="flex items-center gap-3">
                      {draft.originalRecord && draft.originalRecord.lines.length >= 2 && (
                        <button onClick={unlinkNow} title="Split back into separate, unlinked entries" className="flex items-center gap-1" style={{ fontSize: 12, color: C.gold }}><Unlink2 size={12} /> Unlink all</button>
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
              onClick={() => (draft || isDragClick() ? null : startEdit(r.record))}
              className="grid ll-row cursor-pointer"
              style={{
                gridTemplateColumns: "120px 1fr 170px 100px 100px 120px 100px",
                fontSize: 13.5,
                padding: "10px 16px 10px 13px",
                borderBottom: `1px solid ${C.lineSoft}`,
                borderLeft: `3px solid ${flagBorder}`,
                background: flagBg,
                alignItems: "center",
              }}
            >
              <div style={{ color: C.inkSoft, fontSize: 12.5 }}>{fmtDate(r.line.date)}</div>
              <div className="flex items-center gap-2" style={{ minWidth: 0 }}>
                <span style={{ color: unbalanced ? C.debit : C.ink }}>{r.line.description || <span style={{ color: C.inkFaint }}>—</span>}</span>
                {hint.type !== "balanced" && hint.type !== "empty" && (
                  <span title={hint.message}><AlertTriangle size={12} color={iconColor} /></span>
                )}
                <TagChips tags={r.line.tags} />
              </div>
              <div style={{ color: C.inkFaint, fontSize: 12.5, display: "flex", alignItems: "center", gap: 4 }}>
                {r.others.length > 0 ? (<><ArrowLeftRight size={11} /> {r.others.map((a) => displayAccountName(a)).join(", ")}</>) : <span style={{ fontStyle: "italic" }}>unmatched</span>}
              </div>
              <div className="ll-mono text-right" style={{ color: out ? C.debit : C.inkFaint }}>{out ? <Amount value={out} code={account.currency} fracWidth={amountWidth} /> : "—"}</div>
              <div className="ll-mono text-right" style={{ color: inn ? C.credit : C.inkFaint }}>{inn ? <Amount value={inn} code={account.currency} fracWidth={amountWidth} /> : "—"}</div>
              <div className="ll-mono text-right" style={{ fontWeight: 600, color: isNegative(r.running) ? C.debit : C.ink }}><Amount value={r.running} code={account.currency} fracWidth={amountWidth} /></div>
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
                  onClick={(e) => { e.stopPropagation(); setDraft({ ...blankDraft(r.line.date), afterKey: r.key }); setDraftError(""); }}
                  disabled={!!draft}
                  title="Add entry below"
                  style={{ padding: 2, visibility: draft ? "hidden" : "visible" }}
                >
                  <Plus size={13} color={C.inkFaint} />
                </button>
                <Pencil size={13} color={C.inkFaint} />
              </div>
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
}
