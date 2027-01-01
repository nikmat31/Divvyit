import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reviewScan } from "../src/review.js";

const items = [
  { name: "Paneer Tikka", price: 320 },
  { name: "Butter Naan", price: 180 },
  { name: "Ultra Beer", price: 580 },
];
const charges = { tax: 60.5, tip: 0, service: 60.5, discount: 0 };

describe("reviewScan", () => {
  it("stays quiet when confidence is high and the printed total matches", () => {
    const result = reviewScan({
      items,
      charges,
      printedTotal: 1201,
      confidence: "high",
      grand: 1201,
    });
    assert.equal(result.needsReview, false);
    assert.equal(result.message, "");
  });

  it("asks for a check when confidence is low, even if the total matches", () => {
    const result = reviewScan({
      items,
      charges,
      printedTotal: 1201,
      confidence: "low",
      grand: 1201,
    });
    assert.equal(result.needsReview, true);
    assert.match(result.message, /unclear/i);
    assert.deepEqual(result.itemFlags, [true, true, true]);
  });

  it("highlights the row whose price matches the total gap", () => {
    const result = reviewScan({
      items,
      charges,
      printedTotal: 1021,
      confidence: "high",
      grand: 1201,
    });
    assert.equal(result.mismatch, true);
    assert.deepEqual(result.itemFlags, [false, true, false]);
    assert.match(result.message, /printed total/i);
  });

  it("highlights a charge when the gap matches tax or service", () => {
    const result = reviewScan({
      items,
      charges,
      printedTotal: 1140.5,
      confidence: "medium",
      grand: 1201,
    });
    assert.equal(result.chargeFlags.tax || result.chargeFlags.service, true);
  });
});
