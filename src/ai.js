// Talks to our own /api/parse-bill proxy, which holds the provider keys server
// side. If the API fails, main.js asks the user to add dishes manually.

import { prepareForUpload } from "./image.js";

// Same-origin by default. Point at a deployed proxy while developing locally:
//   localStorage.setItem("divvy.aiEndpoint", "https://your-app.vercel.app/api/parse-bill")
export function endpoint() {
  try {
    return localStorage.getItem("divvy.aiEndpoint") || "/api/parse-bill";
  } catch {
    return "/api/parse-bill";
  }
}

export class AIError extends Error {
  constructor(message, { status = 0, tooLarge = false, rateLimited = false } = {}) {
    super(message);
    this.status = status;
    this.tooLarge = tooLarge;
    this.rateLimited = rateLimited;
  }
}

const TIMEOUT_MS = 45000;
// Keep the JSON body under the server's 4.2 MB cap, with margin so a scan
// never rides the platform's 4.5 MB request limit.
const MAX_JSON_BODY_BYTES = 3_600_000;

/**
 * @returns {{ items: {name,qty,price}[], charges: object, printedTotal: number,
 *             restaurant: string, date: string, currencySymbol: string,
 *             confidence: string }}
 */
export async function parseBillWithAI(fileOrFiles, { onStatus } = {}) {
  const files = (Array.isArray(fileOrFiles) ? fileOrFiles : [fileOrFiles]).slice(0, 3);
  onStatus?.(files.length > 1 ? "Preparing photos…" : "Preparing image…");
  const images = [];
  for (const file of files) {
    const prepared = await prepareForUpload(file);
    images.push({ imageBase64: prepared.base64, mimeType: prepared.mimeType });
  }

  const payload = JSON.stringify(
    images.length === 1 ? images[0] : { images },
  );
  if (payload.length > MAX_JSON_BODY_BYTES) {
    throw new AIError("That photo is too large to scan.", {
      status: 413,
      tooLarge: true,
    });
  }

  onStatus?.("Reading the bill with AI…");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  // The proxy walks a model chain. A stall is aborted after ~5s, so if the
  // first model has not answered by then the UI should say we moved on.
  const hop1 = setTimeout(() => onStatus?.("Trying another model…"), 5000);
  const hop2 = setTimeout(() => onStatus?.("Trying another model…"), 10000);

  let res;
  try {
    res = await fetch(endpoint(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    // Network error / aborted / no such host -> treat as "not available".
    throw new AIError(
      e?.name === "AbortError" ? "AI request timed out." : "AI service unreachable.",
    );
  } finally {
    clearTimeout(timer);
    clearTimeout(hop1);
    clearTimeout(hop2);
  }

  const ctype = res.headers.get("content-type") || "";
  const data = ctype.includes("application/json") ? await res.json().catch(() => null) : null;
  if (res.status === 413 || /too large/i.test(data?.error || "")) {
    throw new AIError(data?.error || "That photo is too large to scan.", {
      status: 413,
      tooLarge: true,
    });
  }
  if (res.status === 429) {
    throw new AIError(data?.error || "AI reading is busy right now.", {
      status: 429,
      rateLimited: true,
    });
  }
  if (!res.ok || !data) {
    throw new AIError(data?.error || `AI request failed (${res.status}).`, { status: res.status });
  }
  const out = normalize(data);
  if (!out.items.length) {
    throw new Error(data?.error || "The AI couldn't read any items on that bill.");
  }
  return out;
}

const n = (v) => {
  const x = Number(v);
  return Number.isFinite(x) && x > 0 ? x : 0;
};

/**
 * Force whatever came back into one canonical shape. Defensive on purpose: the
 * model's own field name is `amount` while our proxy normalises to `price`, and
 * charges may arrive nested or flat. Accepting both means a contract change on
 * either side degrades gracefully instead of throwing.
 */
function normalize(data) {
  const d = data || {};
  const c = d.charges && typeof d.charges === "object" ? d.charges : d;
  return {
    items: (Array.isArray(d.items) ? d.items : [])
      .map((it) => ({
        name: String(it?.name ?? "").trim(),
        qty: Math.max(1, Math.round(Number(it?.qty) || 1)),
        price: n(it?.price ?? it?.amount),
      }))
      .filter((it) => it.name && it.price > 0),
    charges: {
      tax: n(c.tax),
      tip: n(c.tip),
      service: n(c.service),
      discount: n(c.discount),
    },
    printedTotal: n(d.printedTotal),
    restaurant: String(d.restaurant ?? "").trim(),
    date: /^\d{4}-\d{2}-\d{2}$/.test(d.date || "") ? d.date : "",
    currencySymbol: String(d.currencySymbol ?? "").trim(),
    confidence: ["high", "medium", "low"].includes(d.confidence) ? d.confidence : "medium",
  };
}
