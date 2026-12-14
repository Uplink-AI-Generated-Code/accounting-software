import { TYPES, GROUP_DIMENSIONS } from "./theme";
import { add } from "./decimal";

// An ISA subaccount doesn't set its own counterparty — it inherits its
// wrapper's, the same way it inherits flexibility. Always resolved
// against the *full* account list, since a nested grouping level may be
// working with a subset that doesn't include the wrapper itself.
export function counterpartyOf(account, allAccounts) {
  if (account.counterparty) return account.counterparty;
  if (account.parentId) {
    const parent = allAccounts.find((a) => a.id === account.parentId);
    if (parent && parent.counterparty) return parent.counterparty;
  }
  return "";
}

// Splits one set of accounts into labelled buckets along a single
// dimension. `allAccounts` is only needed to resolve inherited
// counterparties correctly inside a nested/filtered subset. `symbols` is
// only needed to resolve an investment account's trading currency (which
// lives on its Symbol, not the account itself — see CLAUDE.md) for the
// "currency" dimension.
export function bucketBy(subset, dim, allAccounts, symbols = []) {
  if (dim === "type") {
    return TYPES.map((t) => ({ key: t.key, label: t.label, items: subset.filter((a) => a.type === t.key) })).filter((g) => g.items.length);
  }
  if (dim === "currency") {
    const byCur = {};
    const wrappers = [];
    subset.forEach((a) => {
      if (a.type === "investment-parent") { wrappers.push(a); return; }
      const cur = (a.type === "investment" ? a.symbolCurrency : a.currency) || "—";
      byCur[cur] = byCur[cur] || [];
      byCur[cur].push(a);
    });
    const order = Object.keys(byCur).sort((a, b) => (a === "GBP" ? -1 : b === "GBP" ? 1 : a.localeCompare(b)));
    const groups = order.map((cur) => ({ key: cur, label: cur, items: byCur[cur] }));
    if (wrappers.length) groups.push({ key: "__isa", label: "Stocks & Shares ISAs", items: wrappers });
    return groups;
  }
  if (dim === "subtype") {
    // No inheritance from an ISA wrapper (unlike counterparty) — subtype is
    // a property of the individual account/product, not something a
    // wrapper meaningfully has one of on behalf of its subaccounts.
    const bySub = {};
    subset.forEach((a) => {
      const sub = a.subtype || "No subtype";
      bySub[sub] = bySub[sub] || [];
      bySub[sub].push(a);
    });
    const keys = Object.keys(bySub).sort((a, b) => (a === "No subtype" ? 1 : b === "No subtype" ? -1 : a.localeCompare(b)));
    return keys.map((k) => ({ key: k, label: k, items: bySub[k] }));
  }
  // counterparty
  const byCounterparty = {};
  subset.forEach((a) => {
    const cp = counterpartyOf(a, allAccounts) || "No counterparty";
    byCounterparty[cp] = byCounterparty[cp] || [];
    byCounterparty[cp].push(a);
  });
  const keys = Object.keys(byCounterparty).sort((a, b) => (a === "No counterparty" ? 1 : b === "No counterparty" ? -1 : a.localeCompare(b)));
  return keys.map((k) => ({ key: k, label: k, items: byCounterparty[k] }));
}

// Recursively buckets accounts through up to four chosen dimensions —
// levels like ["counterparty", "currency"] produce one counterparty
// section per top level, each split into currency sub-sections underneath.
// Every node (leaf or not) keeps its full flattened `items` list, so a
// subtotal can be shown at any level, not just the deepest one.
export function buildNestedGroups(subset, levels, allAccounts, symbols = []) {
  const [dim, ...rest] = levels;
  const buckets = bucketBy(subset, dim, allAccounts, symbols);
  return buckets.map((b) => ({
    key: `${dim}:${b.key}`,
    label: b.label,
    dim,
    items: b.items,
    leaf: rest.length === 0,
    children: rest.length === 0 ? null : buildNestedGroups(b.items, rest, allAccounts, symbols),
  }));
}

// Flattens the account list into one search entry per account, each
// carrying all four grouping dimensions (Type, Counterparty, Subtype,
// Currency) as its "path", regardless of which ones the currently active
// grouping actually nests by — so a free-text query (the account picker
// in otherLines.jsx, and the sidebar/Overview searches) can match on e.g.
// counterparty even when the tree on screen is grouped by Type alone.
// Browsing the tree itself still follows the active grouping
// (buildNestedGroups) — this is only for the free-text match.
export function flattenAllAccounts(accounts, allAccounts, symbols = []) {
  return accounts.map((a) => {
    const typeLabel = TYPES.find((t) => t.key === a.type)?.label || a.type;
    const counterparty = counterpartyOf(a, allAccounts) || "No counterparty";
    const subtype = a.subtype || "No subtype";
    const currency = (a.type === "investment" ? a.symbolCurrency : a.currency) || "—";
    return { account: a, path: [typeLabel, counterparty, subtype, currency] };
  });
}

// Every whitespace-separated search word must appear somewhere in the
// leaf's path + account name (an AND match, order-independent) — lets
// "barclays current" find an account named "Current" grouped under
// institution "Barclays" without the words needing to appear in that
// order, or all in the same field.
export function leafMatchesQuery(leaf, query) {
  const haystack = [...leaf.path, leaf.account.name].join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every((word) => haystack.includes(word));
}

export function subtotalsForItems(items) {
  const sub = {};
  items.filter((a) => a.type !== "investment" && a.type !== "investment-parent").forEach((a) => { sub[a.currency] = add(sub[a.currency] ?? "0", a.balance ?? "0"); });
  return sub;
}

// A compact cascading picker for up to four nested grouping levels — the
// first is always active (defaulting to Type); each subsequent one offers
// "—" to stop nesting there, plus whichever dimensions aren't already
// used earlier in the chain. Changing a level resets anything after it,
// so the chain can never end up with a dimension repeated or a gap.
export function groupLevelsLabel(levels) {
  return levels.map((k) => GROUP_DIMENSIONS.find((d) => d.key === k)?.label || k).join(" › ");
}

// The inclusive [start, end] index range of the run of rows sharing
// rows[idx]'s own line date — the only span a same-date reorder (button
// or drag) can move a row within. start === end means it has no
// same-date neighbour at all.
export function sameDateRange(rows, idx) {
  const date = rows[idx].line.date;
  let start = idx, end = idx;
  while (start > 0 && rows[start - 1].line.date === date) start--;
  while (end < rows.length - 1 && rows[end + 1].line.date === date) end++;
  return { start, end };
}

// Computes the renumbered `order` values needed to move one row from
// `fromIdx` to `toIdx` among its same-date neighbours in this account's
// ledger (both indexes into `rows`; the up/down buttons pass idx ± 1, a
// drag passes wherever the row was dropped). Rows with the same date
// otherwise have no inherent order, so this stamps a fresh 0..n-1
// sequence across the whole same-date group rather than just adjusting
// one value — which stays correct even when three or more rows share a
// date. Returns null if `toIdx` isn't a different row within the same
// same-date group.
//
// Each row must carry `record` (the full `{transactionId, lines}` this
// row belongs to) and `line` (this account's own line within it, the
// exact same object reference as one entry of `record.lines` — used
// below to patch only that one line's `order`, keeping the rest of a
// linked record's lines untouched). Returns record-shaped patches ready
// for lib/ledgerOperations.js's buildReorderOperations().
export function reorderSameDate(rows, fromIdx, toIdx) {
  const { start, end } = sameDateRange(rows, fromIdx);
  if (toIdx === fromIdx || toIdx < start || toIdx > end) return null;
  const groupIdxs = [];
  for (let i = start; i <= end; i++) groupIdxs.push(i);
  const [moved] = groupIdxs.splice(fromIdx - start, 1);
  groupIdxs.splice(toIdx - start, 0, moved);
  return groupIdxs.map((absIdx, seq) => {
    const r = rows[absIdx];
    const { id: lineId, ...line } = r.line;
    return { lineId, line: { ...line, order: seq } };
  });
}

// One ledger row per line on this account, in ledger order: date, then
// `order`, then the transaction (or lone line) it belongs to. A record can
// hold several lines of one account — one transfer arriving as two
// deposits, say — so a row is identified by its line, never its record.
// A line not saved yet has no id and takes its record's own key.
export function accountRows(records, accountId) {
  const tie = (r) => r.record.transactionId || `line-${r.line.id}`;
  return records
    .flatMap((record) =>
      record.lines
        .filter((line) => line.accountId === accountId)
        .map((line) => ({ record, line, key: line.id != null ? `line-${line.id}` : record.transactionId }))
    )
    .sort(
      (a, b) =>
        a.line.date.localeCompare(b.line.date) ||
        (a.line.order ?? 0) - (b.line.order ?? 0) ||
        tie(a).localeCompare(tie(b)) ||
        (a.line.id ?? 0) - (b.line.id ?? 0)
    );
}

// Where a new entry goes among this account's same-date lines: directly
// under the row `afterKey` names, or at the bottom of its date when that
// row isn't on this date (or none was named). Returns the `order` to give
// the new line (undefined when it's alone on its date) and patches for any
// existing lines that must be renumbered to make room, in the same shape
// as reorderSameDate()'s.
export function placeNewLine(records, accountId, date, afterKey) {
  const group = accountRows(records, accountId).filter((r) => r.line.date === date);
  if (group.length === 0) return { order: undefined, patches: [] };
  const anchor = group.findIndex((r) => r.key === afterKey);
  if (anchor === -1 || anchor === group.length - 1) {
    return { order: (group[group.length - 1].line.order ?? 0) + 1, patches: [] };
  }
  const order = anchor + 1;
  const patches = group.flatMap(({ line }, i) => {
    const seq = i < order ? i : i + 1;
    if ((line.order ?? 0) === seq) return [];
    const { id: lineId, ...rest } = line;
    return [{ lineId, line: { ...rest, order: seq } }];
  });
  return { order, patches };
}
