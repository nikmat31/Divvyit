import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseReceipt, toNumber } from "../src/parser.js";

describe("toNumber", () => {
  it("treats Indian grouping as thousands", () => {
    assert.equal(toNumber("1,250"), 1250);
    assert.equal(toNumber("1,234.56"), 1234.56);
    assert.equal(toNumber("1.234,56"), 1234.56);
  });
});

describe("parseReceipt", () => {
  it("reads name-then-qty restaurant rows and sums GST", () => {
    const parsed = parseReceipt(`
DIVVY TEST CAFE
Paneer Tikka  2  160.00  320.00
Butter Naan  4  45.00  180.00
Ultra Beer  2  290.00  580.00
Mango Lassi  1  130.00  130.00
Subtotal 1210.00
CGST 2.5% 30.25
SGST 2.5% 30.25
Service Charge 60.50
Grand Total 1331.00
`);
    assert.equal(parsed.items.length, 4);
    assert.equal(parsed.items[0].name, "Paneer Tikka");
    assert.equal(parsed.items[0].qty, 2);
    assert.equal(parsed.items[0].price, 320);
    assert.equal(parsed.items[1].qty, 4);
    assert.equal(parsed.charges.tax, "60.5");
    assert.equal(parsed.charges.service, "60.5");
    assert.equal(parsed.detected.total, 1331);
  });

  it("keeps the dish name when qty is the first token", () => {
    const parsed = parseReceipt(`
2 Paneer Tikka 160.00 320.00
4 Butter Naan 45.00 180.00
`);
    assert.deepEqual(
      parsed.items.map((it) => [it.name, it.qty, it.price]),
      [
        ["Paneer Tikka", 2, 320],
        ["Butter Naan", 4, 180],
      ],
    );
  });

  it("drops address and date lines that OCR as priced dishes", () => {
    const parsed = parseReceipt(`
12 MG Road
01 Jan 2027
Road 01 Jan 2027
Paneer Tikka 320.00
CGST 30.25
SGST 30.25
Grand Total 380.50
`);
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].name, "Paneer Tikka");
    assert.equal(parsed.detected.total, 380.5);
  });

  it("classifies Service Tax as tax, not a service charge", () => {
    const parsed = parseReceipt(`
Paneer 320
Service Tax 14.40
Total 334.40
`);
    assert.equal(parsed.charges.tax, "14.4");
    assert.equal(parsed.charges.service, "");
  });

  it("turns a percent-only tip into an amount from the food subtotal", () => {
    const parsed = parseReceipt(`
Paneer 320
Tip 10%
Total 352
`);
    assert.equal(parsed.charges.tip, "32");
  });

  it("still ignores a GST registration line", () => {
    const parsed = parseReceipt(`
GST NO:27AAAFH0148N1ZD (12:48 AM)
Paneer Tikka 320
`);
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.charges.tax, "");
  });
});
