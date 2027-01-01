import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { handleParseBill } from "../api/_bill-core.js";
import { resetCooldowns } from "../api/_cooldown.js";
import { resetRedisBackoff } from "../api/_ratelimit.js";

const BILL = {
  restaurant: "Test Cafe",
  date: "2027-01-01",
  currencySymbol: "₹",
  items: [
    { name: "Paneer Tikka", qty: 2, amount: 320 },
    { name: "Paneer Tikka", qty: 2, amount: 320 },
    { name: "Butter Naan", qty: 4, amount: 180 },
  ],
  tax: 16,
  tip: 0,
  service: 0,
  discount: 0,
  printedTotal: 516,
  confidence: "high",
};

const realFetch = globalThis.fetch;

function geminiOk() {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(BILL) }] } }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

afterEach(() => {
  globalThis.fetch = realFetch;
  resetCooldowns();
  resetRedisBackoff();
});

describe("bill upload formats", () => {
  it("accepts a PDF and sends it to Gemini as application/pdf", async () => {
    let geminiBody = null;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(String(url));
      if (String(url).includes("groq.com")) throw new Error("Groq should not see a PDF");
      geminiBody = JSON.parse(init.body);
      return geminiOk();
    };
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ imageBase64: "JVBERi0x", mimeType: "application/pdf" }),
    });
    const res = await handleParseBill(request, {
      GEMINI_API_KEY: "g",
      GROQ_API_KEY: "q",
    });
    assert.equal(res.status, 200);
    const part = geminiBody.contents[0].parts.find((p) => p.inline_data);
    assert.equal(part.inline_data.mime_type, "application/pdf");
    assert.equal(calls.some((url) => url.includes("groq.com")), false);
  });

  it("does not fall back to Groq when Gemini fails on a PDF", async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("groq.com")) throw new Error("Groq should not see a PDF");
      return new Response(JSON.stringify({ error: { message: "high demand" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    };
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ imageBase64: "JVBERi0x", mimeType: "application/pdf" }),
    });
    const res = await handleParseBill(request, {
      GEMINI_API_KEY: "g",
      GROQ_API_KEY: "q",
      GEMINI_MODEL: "gemini-3.1-flash-lite",
      GEMINI_TIMEOUT_MS: "20",
      GEMINI_BUDGET_MS: "40",
    });
    assert.equal(calls.some((url) => url.includes("groq.com")), false);
    assert.equal(res.status === 502 || res.status === 503 || res.status === 504, true);
  });

  it("sends two photos in one Gemini request and drops the overlapped row", async () => {
    let geminiBody = null;
    globalThis.fetch = async (_url, init) => {
      geminiBody = JSON.parse(init.body);
      return geminiOk();
    };
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        images: [
          { imageBase64: "aaaa", mimeType: "image/jpeg" },
          { imageBase64: "bbbb", mimeType: "image/jpeg" },
        ],
      }),
    });
    const res = await handleParseBill(request, { GEMINI_API_KEY: "g" });
    assert.equal(res.status, 200);
    const images = geminiBody.contents[0].parts.filter((p) => p.inline_data);
    assert.equal(images.length, 2);
    const body = await res.json();
    assert.equal(body.items.length, 2);
    assert.deepEqual(
      body.items.map((it) => it.name),
      ["Paneer Tikka", "Butter Naan"],
    );
  });
});
