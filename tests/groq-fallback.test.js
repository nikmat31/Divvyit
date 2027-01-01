import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { handleParseBill } from "../api/_bill-core.js";
import { resetCooldowns } from "../api/_cooldown.js";
import { resetRedisBackoff } from "../api/_ratelimit.js";

const BILL = {
  restaurant: "Test Cafe",
  date: "2027-01-01",
  currencySymbol: "₹",
  items: [{ name: "Paneer Tikka", qty: 2, amount: 320 }],
  tax: 16,
  tip: 0,
  service: 0,
  discount: 0,
  printedTotal: 336,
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

function geminiFail(status, message) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function groqOk() {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify(BILL) } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function groqFail(status, message, headers = {}) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function request() {
  return new Request("https://divvy.test/api/parse-bill", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ imageBase64: "aaaa", mimeType: "image/jpeg" }),
  });
}

afterEach(() => {
  globalThis.fetch = realFetch;
  resetCooldowns();
  resetRedisBackoff();
});

describe("Groq fallback", () => {
  it("does not call Groq when GROQ_API_KEY is absent", async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return geminiOk();
    };
    const res = await handleParseBill(request(), { GEMINI_API_KEY: "g" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ai-model"), "gemini:gemini-3.1-flash-lite");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /generativelanguage\.googleapis\.com/);
  });

  it("does not call Groq when the first Gemini model succeeds", async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("groq.com")) throw new Error("Groq should not be called");
      return geminiOk();
    };
    const res = await handleParseBill(request(), {
      GEMINI_API_KEY: "g",
      GROQ_API_KEY: "q",
    });
    assert.equal(res.status, 200);
    assert.equal(calls.some((u) => u.includes("groq.com")), false);
    const body = await res.json();
    assert.equal(body.items[0].name, "Paneer Tikka");
    assert.equal(body.items[0].price, 320);
  });

  it("falls back to Groq after the first Gemini model fails", async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("googleapis.com")) {
        return geminiFail(503, "high demand");
      }
      return groqOk();
    };
    const res = await handleParseBill(request(), {
      GEMINI_API_KEY: "g",
      GROQ_API_KEY: "q",
      GEMINI_MODEL: "gemini-3.1-flash-lite,gemini-3.5-flash",
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ai-model"), "groq:qwen/qwen3.8-27b");
    assert.match(res.headers.get("x-ai-trace"), /gemini:gemini-3\.1-flash-lite:503:/);
    assert.match(res.headers.get("x-ai-trace"), /groq:qwen\/qwen3\.8-27b:200:/);
    assert.equal(calls.filter((u) => u.includes("googleapis.com")).length, 2);
    assert.equal(calls.filter((u) => u.includes("groq.com")).length, 1);
    const body = await res.json();
    assert.equal(body.printedTotal, 336);
  });

  it("continues the Gemini chain when Groq is rate limited", async () => {
    globalThis.fetch = async (url) => {
      const href = String(url);
      if (href.includes("groq.com")) {
        return groqFail(429, "Rate limit reached", {
          "x-ratelimit-remaining-requests": "0",
        });
      }
      if (href.includes("gemini-3.1-flash-lite")) {
        return geminiFail(504, "No response within 5s.");
      }
      return geminiOk();
    };
    const res = await handleParseBill(request(), {
      GEMINI_API_KEY: "g",
      GROQ_API_KEY: "q",
      GROQ_MODEL: "qwen/qwen3.8-27b",
      GEMINI_MODEL: "gemini-3.1-flash-lite,gemini-3.5-flash",
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ai-model"), "gemini:gemini-3.5-flash");
    assert.match(res.headers.get("x-ai-trace"), /groq:qwen\/qwen3\.8-27b:429:/);
  });

  it("tries Groq first when every Gemini model is cooling", async () => {
    const { updateCooldowns } = await import("../api/_cooldown.js");
    await updateCooldowns(
      {},
      { set: [{ model: "gemini-3.1-flash-lite", seconds: 60, reason: "slow" }] },
    );
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("googleapis.com")) {
        throw new Error("Gemini should not be needed");
      }
      return groqOk();
    };
    const res = await handleParseBill(request(), {
      GEMINI_API_KEY: "g",
      GROQ_API_KEY: "q",
      GEMINI_MODEL: "gemini-3.1-flash-lite",
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ai-model"), "groq:qwen/qwen3.8-27b");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /api\.groq\.com/);
  });
});
