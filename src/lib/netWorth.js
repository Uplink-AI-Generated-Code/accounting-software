import { add, neg } from "./decimal";
import { buildDailySeries, intervalRange } from "./chartSeries";

// Turns one currency's entry from GET /api/net-worth into a point per day.
// Net worth is assets (cash plus investments at portfolio value) less what is
// owed. A liability's balance is negative while money is owed (spending on a
// card is an "Out"), so `liabilities` — the amount owed — is its negation.
export function netWorthPoints(entry, rangeCtx, interval) {
  const buckets = [entry.assets, entry.investments, entry.liabilities];
  const earliest = buckets.flatMap((b) => b.changes.slice(0, 1).map((c) => c.date)).sort()[0];
  const { start, end } = intervalRange(interval, { earliestISO: earliest, ...rangeCtx });
  const [cash, investments, liabilities] = buckets.map((b) => buildDailySeries(b.opening, b.changes, start, end));
  return cash.map((p, i) => {
    const assets = add(p.value, investments[i].value);
    return {
      date: p.date,
      assets,
      investments: investments[i].value,
      liabilities: neg(liabilities[i].value),
      netWorth: add(assets, liabilities[i].value),
    };
  });
}

// The last point of each month in the range — the chart's table view.
export function monthEnds(points) {
  return points.filter((p, i) => i === points.length - 1 || points[i + 1].date.slice(0, 7) !== p.date.slice(0, 7));
}
