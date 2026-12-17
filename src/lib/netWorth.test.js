import { describe, expect, it } from "vitest";
import { monthEnds, netWorthPoints } from "./netWorth";
import { buildDailySeries } from "./chartSeries";

const bucket = (opening, changes = []) => ({ opening, changes: changes.map(([date, amount]) => ({ date, amount })) });

describe("netWorthPoints", () => {
  const entry = {
    currency: "GBP",
    assets: bucket("100", [["2026-05-02", "50"]]),
    investments: bucket("10", [["2026-05-03", "0.5"]]),
    liabilities: bucket("-30", [["2026-05-03", "30"]]),
  };

  it("adds investments to assets and takes what is owed off", () => {
    const points = netWorthPoints(entry, { customStart: "2026-05-01", customEnd: "2026-05-03" }, "custom");
    expect(points.map((p) => [p.assets, p.liabilities, p.netWorth])).toEqual([
      ["110", "30", "80"],
      ["160", "30", "130"],
      ["160.5", "0", "160.5"],
    ]);
  });

  it("keeps one point per month end, plus the last day", () => {
    const points = netWorthPoints(entry, { customStart: "2026-04-29", customEnd: "2026-05-03" }, "custom");
    expect(monthEnds(points).map((p) => p.date)).toEqual(["2026-04-30", "2026-05-03"]);
  });
});

describe("buildDailySeries", () => {
  // Meaningful under a zone with clock changes: TZ=Europe/London.
  it("has every day once across both clock changes, and keeps counting", () => {
    for (const [start, change, end] of [["2026-03-28", "2026-03-29", "2026-03-31"], ["2026-10-24", "2026-10-25", "2026-10-27"]]) {
      const points = buildDailySeries("0", [{ date: change, amount: "1" }, { date: end, amount: "1" }], start, end);
      expect(points.map((p) => p.value)).toEqual(["0", "1", "1", "2"]);
      expect(points.map((p) => p.date)).toContain(change);
    }
  });
});
