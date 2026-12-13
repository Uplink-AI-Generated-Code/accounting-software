import { describe, it, expect } from "vitest";
import { quickLinkMatches, quickLinkModeFor, initialBulkSelection } from "./matching";
import { buildQuickLinkOperations } from "./ledgerOperations";

const rec = (id, description, extra = {}, transactionId = null) => ({
  transactionId,
  lines: [{ id, accountId: "bank", amount: "-3.5", date: "2026-05-01", description, ...extra }],
});

describe("quickLinkMatches", () => {
  const records = [
    rec(1, "TESCO STORES 123"),
    rec(2, "Tesco"),
    rec(3, "Card payment Tesco"),
    rec(4, "Tesco", {}, "t1"),
    rec(5, "Tesco", { exchangeAmount: "-4" }),
    rec(6, "Tesco", { accountId: "other" }),
  ];
  const ids = (mode, text) => quickLinkMatches(records, "bank", mode, text).map((l) => l.id);

  it("compares by mode, ignoring case, over unmatched lines only", () => {
    expect(ids("equals", "tesco")).toEqual([2]);
    expect(ids("begins", "tesco")).toEqual([1, 2]);
    expect(ids("ends", "tesco")).toEqual([2, 3]);
    expect(ids("contains", "tesco")).toEqual([1, 2, 3]);
  });

  it("matches nothing for blank text", () => {
    expect(ids("contains", "  ")).toEqual([]);
  });
});

describe("quickLinkModeFor", () => {
  it("maps the two anchors to a condition", () => {
    expect([[false, false], [true, false], [false, true], [true, true]].map(([s, e]) => quickLinkModeFor(s, e))).toEqual(["contains", "begins", "ends", "equals"]);
  });
});

describe("buildQuickLinkOperations", () => {
  it("creates the opposite line and links the pair", () => {
    const [create, link] = buildQuickLinkOperations([rec(7, "Tesco", { order: 2 }).lines[0]], "food");
    expect(create).toMatchObject({ op: "createLine", accountId: "food", amount: "3.5", date: "2026-05-01", description: "Tesco", order: 2 });
    expect(link).toEqual({ op: "linkLines", lineIds: [7, create.tempId] });
  });
});

describe("initialBulkSelection", () => {
  const cand = (lineId, date) => ({ lineId, line: { date } });
  const row = (id, date, ...candidates) => ({ line: { id, date }, candidates });

  it("ticks only pairs with no alternative, and spreads shared candidates", () => {
    const a = cand(10, "2026-05-01"), b = cand(11, "2026-05-03"), c = cand(12, "2026-05-09");
    const sel = initialBulkSelection([row(1, "2026-05-02", a, b), row(2, "2026-05-03", a, b), row(3, "2026-05-09", c)]);
    expect(sel).toEqual({
      1: { candidateId: 10, ticked: false },
      2: { candidateId: 11, ticked: false },
      3: { candidateId: 12, ticked: true },
    });
  });

  it("leaves a candidate wanted by two rows unticked", () => {
    const a = cand(10, "2026-05-01");
    const sel = initialBulkSelection([row(1, "2026-05-01", a), row(2, "2026-05-02", a)]);
    expect([sel[1].ticked, sel[2].ticked]).toEqual([false, false]);
  });
});
