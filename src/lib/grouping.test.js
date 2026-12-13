import { describe, expect, it } from "vitest";
import { placeNewLine } from "./grouping";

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
