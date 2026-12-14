import { describe, expect, it } from "vitest";
import { accountRows, placeNewLine } from "./grouping";

const record = (id, extra = {}) => ({ transactionId: null, lines: [{ id, accountId: "a", date: "2025-05-01", ...extra }] });
const orders = (patches) => patches.map((p) => [p.lineId, p.line.order]);

describe("placeNewLine", () => {
  it("leaves order unset on an empty date", () => {
    expect(placeNewLine([record(1)], "a", "2025-05-02")).toEqual({ order: undefined, patches: [] });
  });

  it("goes to the bottom of its date without touching other lines", () => {
    const records = [record(1), record(2)];
    expect(placeNewLine(records, "a", "2025-05-01")).toEqual({ order: 1, patches: [] });
    expect(placeNewLine(records, "a", "2025-05-01", "line-2")).toEqual({ order: 1, patches: [] });
  });

  it("goes directly under the named row, renumbering around it", () => {
    const { order, patches } = placeNewLine([record(1), record(2), record(3)], "a", "2025-05-01", "line-1");
    expect(order).toBe(1);
    expect(orders(patches)).toEqual([[2, 2], [3, 3]]);
  });

  it("follows the existing order rather than the record order", () => {
    const { order, patches } = placeNewLine([record(1, { order: 2 }), record(2, { order: 0 })], "a", "2025-05-01", "line-2");
    expect(order).toBe(1);
    expect(patches).toEqual([]);
  });
});

describe("accountRows", () => {
  const line = (id, accountId, date = "2025-05-01") => ({ id, accountId, date });

  it("gives every line of one account its own row", () => {
    const records = [{ transactionId: "t", lines: [line(1, "a"), line(2, "a"), line(3, "b")] }];
    expect(accountRows(records, "a").map((r) => r.key)).toEqual(["line-1", "line-2"]);
  });

  it("lets a new entry go between two lines of one transaction", () => {
    const records = [{ transactionId: "t", lines: [line(1, "a"), line(2, "a")] }];
    const { order, patches } = placeNewLine(records, "a", "2025-05-01", "line-1");
    expect(order).toBe(1);
    expect(orders(patches)).toEqual([[2, 2]]);
  });
});
