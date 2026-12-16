import { describe, it, expect } from "vitest";
import cases from "../../tests/fixtures/decimal-cases.json";
import { applyCostBasisLine, applyPortfolioValueLine, stockPlaces } from "./stockMath";

describe("stockPlaces (shared fixture)", () => {
  it.each(cases.stockPlaces.map((c, i) => [i, c]))("case %i", (_i, c) => {
    const lines = c.lines.map((l) => (l.cashValue == null ? { amount: l.amount } : l));
    const opening = {
      ...(c.openingBalance != null ? { openingBalance: c.openingBalance } : {}),
      ...(c.openingBalanceCashValue != null ? { openingBalanceCashValue: c.openingBalanceCashValue } : {}),
    };
    expect(stockPlaces(c.cashScale, opening, lines)).toEqual({ moneyPlaces: c.money, unitPlaces: c.units, pricePlaces: c.price });
  });
});

describe("cost adjustments (zero units)", () => {
  const buy = { amount: "4", cashValue: "100" };

  it("moves the cost basis and leaves units and portfolio value alone", () => {
    const cost = { units: "0", cost: "0" };
    const value = { units: "0", lastCashValue: "0", lastUnits: "0", value: "0" };
    for (const l of [buy, { amount: "0", cashValue: "0.6" }, { amount: "0", cashValue: "-0.1" }]) {
      applyCostBasisLine(cost, l);
      applyPortfolioValueLine(value, l);
    }
    expect(cost).toEqual({ units: "4", cost: "100.5" });
    expect(value.units).toBe("4");
    expect(value.value).toBe("100");
  });

  it("is ignored once nothing is held", () => {
    const cost = { units: "0", cost: "0" };
    for (const l of [buy, { amount: "-4", cashValue: "-110" }, { amount: "0", cashValue: "0.6" }]) applyCostBasisLine(cost, l);
    expect(cost).toEqual({ units: "0", cost: "0" });
  });
});
