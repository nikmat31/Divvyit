import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { handleParseBill, readJsonBody, MAX_BODY_BYTES } from "../api/_bill-core.js";

describe("readJsonBody", () => {
  it("returns JSON 413 when Content-Length is over the cap", async () => {
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: { "content-length": "4250000", "content-type": "application/json" },
      body: "{}",
    });
    const result = await readJsonBody(request, 4_200_000);
    assert.equal(result.ok, false);
    assert.equal(result.status, 413);
    assert.match(result.error, /too large/i);
  });

  it("returns JSON 413 when the body itself exceeds the cap", async () => {
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(50),
    });
    const result = await readJsonBody(request, 20);
    assert.equal(result.status, 413);
  });

  it("parses a small JSON body", async () => {
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mimeType: "image/jpeg" }),
    });
    const result = await readJsonBody(request, 4_200_000);
    assert.equal(result.ok, true);
    assert.equal(result.body.mimeType, "image/jpeg");
  });

  it("returns JSON 413 when a chunked body has no Content-Length and exceeds the cap", async () => {
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(40),
    });
    request.headers.delete("content-length");
    const result = await readJsonBody(request, 20);
    assert.equal(result.ok, false);
    assert.equal(result.status, 413);
  });
});

describe("handleParseBill body cap", () => {
  const env = { GEMINI_API_KEY: "test-key" };

  it("returns the app JSON 413 for a ~4.25 MB Content-Length", async () => {
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "4250011",
      },
      body: "{}",
    });
    const res = await handleParseBill(request, env);
    assert.equal(res.status, 413);
    assert.match(res.headers.get("content-type") || "", /application\/json/);
    const body = await res.json();
    assert.match(body.error, /too large/i);
  });

  it("returns the app JSON 413 when the body itself is over the cap", async () => {
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"pad":"${"A".repeat(MAX_BODY_BYTES)}"}`,
    });
    const res = await handleParseBill(request, env);
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.match(body.error, /too large/i);
  });

  it("still parses a body under the cap and asks for an image", async () => {
    const request = new Request("https://divvy.test/api/parse-bill", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mimeType: "image/jpeg" }),
    });
    const res = await handleParseBill(request, env);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /Missing imageBase64/);
  });
});
