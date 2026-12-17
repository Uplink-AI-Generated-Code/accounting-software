import { useEffect, useMemo, useState } from "react";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from "recharts";
import * as api from "../api";
import { C } from "../lib/theme";
import { fmt, displayAccountName, maxPlaces, scaleForCurrency, todayISO } from "../lib/format";
import { fromNumber, round, sub, toNumber, isPositive, isZero } from "../lib/decimal";
import { taxYearBounds } from "../lib/isa";
import { monthEnds, netWorthPoints } from "../lib/netWorth";
import { IntervalControls } from "./charts";
import { Amount, miniInput } from "./ui";

const SERIES = [
  { key: "assets", label: "Assets", color: C.credit, width: 2 },
  { key: "liabilities", label: "Liabilities", color: C.debit, width: 2, dash: "6 4" },
  { key: "netWorth", label: "Net worth", color: C.plum, width: 3 },
];

const fmtDay = (iso) => new Date(iso + "T00:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

// Leaves out currencies with nothing in them, and puts the busiest first.
function byActivity(entries) {
  const buckets = (e) => [e.assets, e.investments, e.liabilities];
  const count = (e) => buckets(e).reduce((n, b) => n + b.changes.length, 0);
  return entries
    .filter((e) => buckets(e).some((b) => !isZero(b.opening) || b.changes.some((c) => !isZero(c.amount))))
    .sort((a, b) => count(b) - count(a));
}

const EXCLUDED_KEY = "ledger-networth-excluded";
const INSTANT_KEY = "ledger-networth-instant-transfers";
const GROUPS = [
  { type: "asset", label: "Assets" },
  { type: "investment", label: "Investments" },
  { type: "liability", label: "Liabilities" },
];

// Which accounts are left out is a per-browser view preference, like the last
// selected account, so it lives in localStorage rather than the ledger.
function loadExcluded() {
  try {
    const ids = JSON.parse(localStorage.getItem(EXCLUDED_KEY) || "[]");
    return Array.isArray(ids) ? ids.filter((x) => typeof x === "string") : [];
  } catch (e) {
    return [];
  }
}

// What tells two same-named accounts apart: where it is held, what kind, and
// its currency (or ticker, for an investment).
function accountDetail(a) {
  const name = displayAccountName(a);
  const parts = [a.counterparty, a.subtype, a.type === "investment" ? a.symbolTicker : a.currency];
  return parts.filter((p) => p && !name.includes(p)).join(" · ");
}

function AccountFilter({ accounts, excluded, onChange }) {
  const [open, setOpen] = useState(excluded.length > 0);
  const [query, setQuery] = useState("");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const groups = GROUPS.map((g) => ({
    ...g,
    items: accounts
      .filter((a) => a.type === g.type)
      .filter((a) => { const text = `${displayAccountName(a)} ${accountDetail(a)}`.toLowerCase(); return words.every((w) => text.includes(w)); })
      .sort((a, b) => displayAccountName(a).localeCompare(displayAccountName(b))),
  })).filter((g) => g.items.length > 0);
  const set = new Set(excluded);
  const setMany = (ids, leaveOut) => onChange(leaveOut ? [...new Set([...excluded, ...ids])] : excluded.filter((id) => !ids.includes(id)));

  return (
    <div style={{ margin: "14px 0 4px" }}>
      <button type="button" onClick={() => setOpen(!open)} style={{ fontSize: 12.5, color: C.inkSoft, textDecoration: "underline" }}>
        {open ? "Hide" : "Choose"} which accounts count{excluded.length > 0 && ` · ${excluded.length} left out`}
      </button>
      {open && (
        <div className="rounded" style={{ background: C.card, border: `1px solid ${C.line}`, padding: "12px 14px", marginTop: 8, maxHeight: 320, overflowY: "auto" }}>
          <p style={{ fontSize: 12, color: C.inkFaint, marginBottom: 10 }}>
            Untick an account to leave it out of every figure — a home and its mortgage, say, to see your liquid position.
          </p>
          <input
            value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search accounts…"
            style={{ ...miniInput, width: 220, padding: "5px 8px", marginBottom: 10 }}
          />
          {groups.length === 0 && <p style={{ fontSize: 12.5, color: C.inkFaint }}>No accounts match.</p>}
          {groups.map((g) => (
            <div key={g.type} style={{ marginBottom: 10 }}>
              <div className="flex items-center gap-3" style={{ fontSize: 12, fontWeight: 600, color: C.inkSoft, marginBottom: 4 }}>
                {g.label}
                <button type="button" onClick={() => setMany(g.items.map((a) => a.id), false)} style={{ fontWeight: 400, textDecoration: "underline" }}>all</button>
                <button type="button" onClick={() => setMany(g.items.map((a) => a.id), true)} style={{ fontWeight: 400, textDecoration: "underline" }}>none</button>
              </div>
              <div style={{ columnWidth: 220, fontSize: 12.5 }}>
                {g.items.map((a) => (
                  <label key={a.id} className="flex items-center gap-1.5" style={{ breakInside: "avoid", padding: "1px 0", cursor: "pointer", color: set.has(a.id) ? C.inkFaint : C.ink }}>
                    <input type="checkbox" checked={!set.has(a.id)} onChange={(e) => setMany([a.id], !e.target.checked)} />
                    <span>
                      {displayAccountName(a)}
                      {accountDetail(a) && <span style={{ color: C.inkFaint }}> · {accountDetail(a)}</span>}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function NetWorthView({ accounts, activeTaxYearStart }) {
  const [excluded, setExcludedState] = useState(loadExcluded);
  const [instantTransfers, setInstantTransfersState] = useState(() => {
    try { return localStorage.getItem(INSTANT_KEY) === "1"; } catch (e) { return false; }
  });
  function setInstantTransfers(on) {
    setInstantTransfersState(on);
    try { localStorage.setItem(INSTANT_KEY, on ? "1" : "0"); } catch (e) { /* just not remembered */ }
  }
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [interval, setIntervalKey] = useState("taxyear");
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");

  const countable = useMemo(() => accounts.filter((a) => GROUPS.some((g) => g.type === a.type)), [accounts]);
  // Ids of accounts that no longer exist are dropped rather than kept forever.
  const effective = useMemo(() => {
    const known = new Set(countable.map((a) => a.id));
    return excluded.filter((id) => known.has(id));
  }, [excluded, countable]);
  const effectiveKey = effective.join(",");

  function setExcluded(ids) {
    setExcludedState(ids);
    try { localStorage.setItem(EXCLUDED_KEY, JSON.stringify(ids)); } catch (e) { /* just not remembered */ }
  }

  useEffect(() => {
    let current = true;
    api.getNetWorth({ excluded: effective, instantTransfers }).then((entries) => { if (current) { setData(byActivity(entries)); setFailed(false); } }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveKey, instantTransfers]);

  // As on the account charts: "Custom" starts from the tax year's own bounds.
  function selectInterval(key) {
    if (key === "custom" && !customStart && !customEnd && activeTaxYearStart != null) {
      const { start, end } = taxYearBounds(activeTaxYearStart);
      const today = todayISO();
      setCustomStart(start);
      setCustomEnd(end < today ? end : today);
    }
    setIntervalKey(key);
  }

  return (
    <div>
      <h2 className="ll-serif" style={{ fontSize: 20, marginBottom: 4 }}>Net worth</h2>
      <p style={{ fontSize: 13, color: C.inkFaint, marginBottom: 16, maxWidth: 640 }}>
        Assets less liabilities{effective.length > 0 ? `, leaving out ${effective.length} account${effective.length === 1 ? "" : "s"} you've chosen` : ""}. Investments count towards assets at the price of your own most recent trade, not a live market value. Currencies are shown separately, never converted.
      </p>
      <label className="flex items-center gap-1.5" style={{ fontSize: 12.5, color: C.inkSoft, marginBottom: 12, cursor: "pointer" }} title="A transfer between two of your own cash or credit accounts is often dated a few days apart — money leaving one account on Friday and arriving in the other on Monday. This moves both sides to the day it left, so the weekend doesn't show as a dip.">
        <input type="checkbox" checked={instantTransfers} onChange={(e) => setInstantTransfers(e.target.checked)} />
        Treat transfers between my own accounts as instant
      </label>
      {countable.length > 0 && <AccountFilter accounts={countable} excluded={effective} onChange={setExcluded} />}
      {failed && <p style={{ fontSize: 13, color: C.debit }}>Couldn't load the net worth figures.</p>}
      {!failed && data === null && <p style={{ fontSize: 13, color: C.inkFaint }}>Loading…</p>}
      {data && data.length === 0 && <p style={{ fontSize: 13, color: C.inkFaint }}>{effective.length > 0 ? "Nothing left to show — every account is left out." : "No asset, liability or investment accounts yet."}</p>}
      {data && data.length > 0 && (
        <>
          <IntervalControls
            interval={interval} setInterval={selectInterval}
            customStart={customStart} setCustomStart={setCustomStart} customEnd={customEnd} setCustomEnd={setCustomEnd}
          />
          {data.map((entry) => (
            <CurrencySection key={entry.currency} entry={entry} interval={interval} rangeCtx={{ taxYearStart: activeTaxYearStart, customStart, customEnd }} />
          ))}
        </>
      )}
    </div>
  );
}

function CurrencySection({ entry, interval, rangeCtx }) {
  const { currency } = entry;
  const { taxYearStart, customStart, customEnd } = rangeCtx;
  const points = useMemo(
    () => netWorthPoints(entry, { taxYearStart, customStart, customEnd }, interval),
    [entry, interval, taxYearStart, customStart, customEnd]
  );
  const chartData = useMemo(
    () => points.map((p) => ({ date: p.date, assets: toNumber(p.assets), liabilities: toNumber(p.liabilities), netWorth: toNumber(p.netWorth) })),
    [points]
  );

  if (points.length === 0) {
    return <p style={{ fontSize: 13, color: C.inkFaint, marginTop: 20 }}>{currency}: nothing to show in this range.</p>;
  }

  const first = points[0];
  const last = points[points.length - 1];
  // Recharts hands floats back to the formatters; round them to the most
  // decimals the figures themselves use.
  const places = maxPlaces(scaleForCurrency(currency), points.flatMap((p) => [p.assets, p.liabilities]));
  const formatMoney = (v) => fmt(round(fromNumber(v), places), currency);

  return (
    <section style={{ marginTop: 24 }}>
      <h3 className="ll-serif" style={{ fontSize: 16, marginBottom: 10 }}>{currency}</h3>
      <div className="flex flex-wrap gap-3 mb-4">
        {SERIES.map((s) => {
          const change = sub(last[s.key], first[s.key]);
          return (
            <div key={s.key} className="rounded" style={{ background: C.card, border: `1px solid ${C.line}`, padding: "10px 14px", minWidth: 180 }}>
              <div style={{ fontSize: 12, color: C.inkSoft }}>{s.label}</div>
              <div className="ll-mono" style={{ fontSize: 20, fontWeight: 600 }}>{fmt(last[s.key], currency)}</div>
              <div style={{ fontSize: 11.5, color: C.inkFaint }}>
                <span className="ll-mono">{isPositive(change) ? "+" : ""}{fmt(change, currency)}</span> since {fmtDay(first.date)}
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ height: 340 }}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={chartData} margin={{ top: 8, right: 16, left: 8, bottom: 0 }}>
            <CartesianGrid stroke={C.lineSoft} vertical={false} />
            <XAxis dataKey="date" tickFormatter={fmtDay} tick={{ fontSize: 11, fill: C.inkFaint }} axisLine={{ stroke: C.line }} tickLine={false} minTickGap={40} />
            <YAxis tickFormatter={formatMoney} tick={{ fontSize: 11, fill: C.inkFaint }} axisLine={false} tickLine={false} width={100} />
            <Tooltip
              formatter={(v, name) => [formatMoney(v), name]}
              labelFormatter={fmtDay}
              contentStyle={{ background: C.card, border: `1px solid ${C.line}`, borderRadius: 6, fontSize: 12.5 }}
              itemStyle={{ color: C.ink }}
            />
            <Legend wrapperStyle={{ fontSize: 12 }} formatter={(name) => <span style={{ color: C.inkSoft }}>{name}</span>} />
            {[...SERIES].reverse().map((s) => (
              <Line key={s.key} type="stepAfter" dataKey={s.key} name={s.label} stroke={s.color} strokeWidth={s.width} strokeDasharray={s.dash} dot={false} isAnimationActive={false} />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
      <table style={{ marginTop: 16, fontSize: 12.5, borderCollapse: "collapse" }}>
        <thead>
          <tr style={{ color: C.inkSoft, textAlign: "right" }}>
            <th style={{ textAlign: "left", padding: "4px 12px 4px 0" }}>Date</th>
            {["Assets", "of which investments", "Liabilities", "Net worth"].map((h) => <th key={h} style={{ padding: "4px 0 4px 24px" }}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {monthEnds(points).map((p) => (
            <tr key={p.date} style={{ borderTop: `1px solid ${C.lineSoft}`, textAlign: "right" }}>
              <td style={{ textAlign: "left", padding: "4px 12px 4px 0" }}>{fmtDay(p.date)}</td>
              {[p.assets, p.investments, p.liabilities, p.netWorth].map((v, i) => (
                <td key={i} className="ll-mono" style={{ padding: "4px 0 4px 24px" }}><Amount value={v} code={currency} kind="currency" fracWidth={places} /></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
