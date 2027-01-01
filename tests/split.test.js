import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeTotals, parseMoney } from "../src/split.js";

const members = [
  { id: "a", name: "Nikhil", color: "#000" },
  { id: "b", name: "Priya", color: "#111" },
  { id: "c", name: "Arjun", color: "#222" },
];

describe("parseMoney", () => {
  it("accepts grouped thousands and rejects negatives", () => {
    assert.equal(parseMoney("1,250"), 1250);
    assert.equal(parseMoney("12.5"), 12.5);
    assert.equal(parseMoney("-40"), 0);
    assert.equal(parseMoney(""), 0);
  });
});

describe("computeTotals", () => {
  it("splits the sample bill in proportion to what each person ate", () => {
    const totals = computeTotals({
      members,
      items: [
        { id: "1", name: "Paneer", price: 320, shares: { a: 1, b: 1, c: 1 } },
        { id: "2", name: "Naan", price: 180, shares: { a: 1, b: 1, c: 1 } },
        { id: "3", name: "Beer", price: 580, shares: { a: 2 } },
        { id: "4", name: "Lassi", price: 130, shares: { c: 1 } },
      ],
      charges: { tax: 60.5, tip: 0, service: 60.5, discount: 0 },
    });
    assert.equal(totals.grand, 1331);
    assert.ok(Math.abs(totals.perMember[0].total - 821.333333) < 1e-4);
    assert.ok(Math.abs(totals.perMember[1].total - 183.333333) < 1e-4);
    assert.ok(Math.abs(totals.perMember[2].total - 326.333333) < 1e-4);
  });

  it("reads a grouped price and clamps a negative dish to zero", () => {
    const totals = computeTotals({
      members: members.slice(0, 2),
      items: [
        { id: "1", name: "Thali", price: "1,250", shares: { a: 1, b: 1 } },
        { id: "2", name: "Bad", price: -40, shares: { a: 1 } },
      ],
      charges: { tax: "10", tip: "", service: "", discount: "-5" },
    });
    assert.equal(totals.subtotal, 1250);
    assert.equal(totals.perMember[0].food, 625);
    assert.equal(totals.extras, 10);
  });
});
