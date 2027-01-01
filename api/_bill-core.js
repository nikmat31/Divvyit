// Provider call + validation for bill parsing. Pure Web-standard code (fetch,
// Request, Response) so the same file runs on Cloudflare Pages Functions,
// Netlify Functions, Vercel Node.js, Deno Deploy, etc.
//
// The API key NEVER reaches the browser — it lives in the platform's env vars.

import { checkRateLimit } from "./_ratelimit.js";
import { coolingModels, cooldownFor, updateCooldowns } from "./_cooldown.js";
import { callGroq, groqCooldownId, groqModelId } from "./_groq.js";

// Models are tried in order until one answers. A single model is a single point
// of failure: the provider answers "this model is currently experiencing high
// demand" often enough that one-shot calls fail most of the time, so overload
// has to be survivable rather than fatal.
//
// Order comes from measurement, not inference.
// 2026-10-01: 3.6-flash and 3.5-flash answered in ~2s; lite was the spare.
// 2027-01-01, same key, live POST /api/parse-bill:
//   gemini-3.6-flash        504 after the 7s stall timeout
//   gemini-3.5-flash        504 after the 7s stall timeout
//   gemini-3.1-flash-lite   200 in ~0.9s, correct bill
// GET /api/parse-bill?models still lists those three plus 3.5-flash-lite,
// 2.5-flash, 2.5-flash-lite, and the -latest aliases. Leading with the models
// that currently stall costs every cold scan ~14s before lite is tried.
// Lite models go first because that is where capacity is today. The flash
// pins and aliases stay on the chain so a lite outage still has a fallback.
//
// GET /api/parse-bill?models lists what the deployed key can call; check it
// and x-ai-trace before reordering. GEMINI_MODEL (comma-separated) overrides.
const DEFAULT_MODEL_CHAIN = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-2.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-3.6-flash",
  "gemini-flash-latest",
];

// A single attempt is capped so one slow model can't eat the whole budget; the
// budget caps the handler as a whole, keeping us inside the platform's function
// limit even after retries. Healthy lite answers on 2027-01-01 were ~0.9–1.1s.
// Stalls still run until the abort, so 5s cuts a stall sooner than 7s while
// leaving room for a dense bill. 20s fits three stalls and a fourth try, and
// stays under a 30s Node function maxDuration, with room for the response.
const DEFAULT_ATTEMPT_MS = 5000;
const DEFAULT_BUDGET_MS = 20000;
const ATTEMPTS_PER_MODEL = 2;
const MIN_ATTEMPT_MS = 2500; // no point starting an attempt we can't finish

// Vercel rejects bodies over 4.5 MB with a plain-text 413 before this handler
// runs. Cap the JSON body below that so we can still answer with JSON, and cap
// the decoded image so a normal scan never approaches the platform limit.
export const MAX_BODY_BYTES = 4_200_000;
const MAX_IMAGE_BYTES = Math.floor(2.5 * 1024 * 1024);
const ALLOWED_MIME = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/i;
const MAX_UPLOADS = 3;
// Leave room for base64 expansion inside the 4.2 MB JSON body cap.
const MAX_TOTAL_UPLOAD_BYTES = Math.floor(2.6 * 1024 * 1024);

// Gemini structured-output schema. Forcing a schema is what stops the model
// from returning prose or inventing extra fields.
const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    restaurant: { type: "STRING" },
    date: { type: "STRING" }, // yyyy-mm-dd when legible, else ""
    currencySymbol: { type: "STRING" },
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          qty: { type: "INTEGER" },
          amount: { type: "NUMBER" },
        },
        required: ["name", "amount"],
      },
    },
    tax: { type: "NUMBER" },
    tip: { type: "NUMBER" },
    service: { type: "NUMBER" },
    discount: { type: "NUMBER" },
    printedTotal: { type: "NUMBER" },
    confidence: { type: "STRING" }, // "high" | "medium" | "low"
  },
  required: ["items"],
};

const PROMPT = `You are reading a photograph of a restaurant or food bill. Extract the ordered line items and the charges.

Rules — follow exactly:
1. Many bills print three numeric columns: Qty, Rate (unit price), Amount (line total). "amount" MUST be the line total actually charged, i.e. qty x rate — NOT the unit rate. If only one number is present, that is the amount.
2. "qty" is the number of units ordered for that row. Use 1 when no quantity is printed.
3. Include only things that were actually ordered — food, drinks, alcohol. Include every section (e.g. a separate liquor or bar section).
4. NEVER include: subtotals, section totals ("Food Total", "Liquor Total"), grand totals, tax lines, service charges, tips, discounts, round-off, table/bill/order numbers, GST/VAT/FSSAI/CIN registration numbers, phone numbers, addresses, dates, times, or "thank you" text.
5. Sum ALL tax lines into a single "tax" number. Indian bills often list SGST and CGST and VAT separately — add them together.
6. "service" is service/packing/delivery/convenience charges. "tip" is gratuity. "discount" is a positive number representing money taken off.
7. "printedTotal" is the single final total printed on the bill (the amount actually payable). This is used to verify the extraction, so read it carefully.
8. All numbers must be plain — no currency symbols, no thousands separators. Use a dot for decimals.
9. Do NOT guess. If a row's amount is genuinely illegible, omit that row rather than inventing a number. Set "confidence" to "low" if significant parts of the bill are unreadable.
10. Keep item names as printed (abbreviations are fine). Preserve non-Latin scripts as-is.
11. If more than one photo or page is attached, they are parts of the SAME bill. Read every part, merge them into one list, and do not repeat a dish that appears in the overlap between photos. Use the printed total from whichever part shows the final payable amount.`;

function json(body, status, origin) {
  const headers = { "content-type": "application/json; charset=utf-8" };
  if (origin) {
    headers["access-control-allow-origin"] = origin;
    headers["vary"] = "origin";
  }
  return new Response(JSON.stringify(body), { status, headers });
}

// Same-origin needs no CORS. Extra origins (e.g. a local dev server) can be
// allowed explicitly via the ALLOWED_ORIGINS env var — comma separated.
function pickOrigin(request, env) {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  const allowed = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** Normalise + sanity-check whatever the model returned. */
function dedupeItems(items) {
  const seen = new Set();
  return items.filter((it) => {
    const key = `${it.name.toLowerCase()}|${it.qty}|${it.price}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function clean(raw, { dedupe = false } = {}) {
  let items = (Array.isArray(raw?.items) ? raw.items : [])
    .map((it) => ({
      name: String(it?.name ?? "").trim().slice(0, 80),
      qty: Number.isFinite(Number(it?.qty)) ? Math.max(1, Math.round(Number(it.qty))) : 1,
      price: num(it?.amount),
    }))
    .filter((it) => it.name && it.price > 0 && it.price < 1_000_000);
  if (dedupe) items = dedupeItems(items);

  return {
    restaurant: String(raw?.restaurant ?? "").trim().slice(0, 80),
    date: /^\d{4}-\d{2}-\d{2}$/.test(raw?.date || "") ? raw.date : "",
    currencySymbol: String(raw?.currencySymbol ?? "").trim().slice(0, 4),
    items,
    charges: {
      tax: num(raw?.tax),
      tip: num(raw?.tip),
      service: num(raw?.service),
      discount: num(raw?.discount),
    },
    printedTotal: num(raw?.printedTotal),
    confidence: ["high", "medium", "low"].includes(raw?.confidence)
      ? raw.confidence
      : "medium",
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readUploads(body) {
  const raw = Array.isArray(body?.images) && body.images.length
    ? body.images
    : body?.imageBase64
      ? [{ imageBase64: body.imageBase64, mimeType: body.mimeType }]
      : [];
  return raw
    .map((part) => ({
      imageBase64: typeof part?.imageBase64 === "string" ? part.imageBase64 : "",
      mimeType: String(part?.mimeType || "").toLowerCase(),
    }))
    .filter((part) => part.imageBase64);
}

/**
 * Read a JSON body without letting an oversized upload crash the function.
 * Reject on Content-Length when the platform forwards it, then read with a
 * hard cap so a chunked upload cannot grow without bound. Any read failure
 * becomes the same JSON 413.
 */
export async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  const tooLarge = {
    ok: false,
    status: 413,
    error: "Image too large — resize and retry.",
  };
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes) return tooLarge;

  let raw = "";
  try {
    if (!request.body) {
      raw = await request.text();
    } else {
      const reader = request.body.getReader();
      const chunks = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* the 413 below is what the client needs */
          }
          return tooLarge;
        }
        chunks.push(value);
      }
      const buf = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        buf.set(chunk, offset);
        offset += chunk.byteLength;
      }
      raw = new TextDecoder().decode(buf);
    }
  } catch {
    return tooLarge;
  }
  if (raw.length > maxBytes) return tooLarge;
  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, error: "Expected a JSON body." };
  }
}

/** Ordered list of models to try for one request. */
function modelChain(env) {
  const pinned = String(env.GEMINI_MODEL || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(pinned.length ? pinned : DEFAULT_MODEL_CHAIN)];
}

function requestBody(uploads, sendThinkingConfig) {
  const generationConfig = {
    temperature: 0, // deterministic extraction, not creative writing
    responseMimeType: "application/json",
    responseSchema: RESPONSE_SCHEMA,
  };
  // Reading a bill is transcription, not reasoning. On the thinking-enabled
  // Flash builds the reasoning pass adds seconds per call for no accuracy gain
  // here, and latency is precisely what used to push us past the function
  // limit. Models that refuse the field are handled by the "no-thinking"
  // outcome in the loop below.
  if (sendThinkingConfig) generationConfig.thinkingConfig = { thinkingBudget: 0 };

  return JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { text: PROMPT },
          ...uploads.map((part) => ({
            inline_data: { mime_type: part.mimeType, data: part.imageBase64 },
          })),
        ],
      },
    ],
    generationConfig,
  });
}

/**
 * What to do about a failed attempt.
 *   "retry"       transient — same model again
 *   "next"        this model is unusable — move down the chain
 *   "stop"        our request or our key is wrong — more attempts can't help
 *   "no-thinking" the model rejected thinkingConfig — resend without it
 */
function classify(status, detail) {
  // The lite models reject thinkingBudget with a bare "Request contains an
  // invalid argument." that never mentions thinking, so matching only on the
  // word missed exactly the models that needed the fallback. The driver tries
  // this once per model, so a generic 400 that isn't about thinking just costs
  // one quick call before moving on.
  if (status === 400 && /thinking|invalid argument/i.test(detail)) return "no-thinking";
  // Only two 4xx causes are the same on every model: a bad key, and a content
  // block on this image. Anything else is one model refusing something about
  // our request — a parameter, the schema, access for this key — and the next
  // model may well accept it. Stopping there used to strand scans with most of
  // the budget unspent.
  if (status === 401 || /api.?key|credential/i.test(detail)) return "stop";
  if (/returned nothing/i.test(detail) && status === 400) return "stop";
  if (status === 400 || status === 403) return "next";
  if (status === 404 || /no longer available|not found|not supported|does not exist/i.test(detail)) {
    return "next";
  }
  // Every 429 moves down the chain. Both ceilings the provider enforces — the
  // per-minute one and the daily one — are metered per project AND per model
  // (the quota ids read "...PerProjectPerModel"), so one model running out says
  // nothing about the allowance left on the next. Stopping the whole chain on
  // the first 429 stranded scans a second model would have served. Which
  // ceiling was hit only changes the wording — see sawDailyCap.
  if (status === 429) return "next";
  // A stalled model rarely answers on the very next try, and waiting on it
  // twice used to consume the whole budget before any other model was asked.
  if (status === 504) return "next";
  if (status >= 500 || /high demand|overload|unavailable|try again/i.test(detail)) return "retry";
  return "next";
}

/** One call to one model. Never throws; failures come back as data. */
async function callModel({ apiKey, model, body, timeoutMs }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent`;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      signal: abort.signal,
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body,
    });
    const payload = await res.json().catch(() => null);

    if (!res.ok) {
      const message = payload?.error?.message || `HTTP ${res.status}`;
      // The quota id is the only thing that says whether a 429 is the
      // per-minute ceiling or the daily one, and it lives in the details rather
      // than the message. Carried along so classify() can tell them apart.
      const quotaIds = (payload?.error?.details || [])
        .flatMap((d) => d?.violations || [])
        .map((v) => v?.quotaId || v?.quotaMetric || "")
        .filter(Boolean)
        .join(" ");
      return {
        ok: false,
        status: res.status,
        detail: quotaIds ? `${message} [${quotaIds}]` : message,
      };
    }

    const text = payload?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("")
      .trim();

    if (!text) {
      const reason =
        payload?.promptFeedback?.blockReason ||
        payload?.candidates?.[0]?.finishReason ||
        "empty response";
      // A refusal returns the same way every time, so treat it as terminal;
      // an otherwise-empty candidate is usually a blip worth retrying.
      const terminal = /safety|recitation|blocklist|prohibited/i.test(reason);
      return {
        ok: false,
        status: terminal ? 400 : 502,
        detail: `Model returned nothing (${reason}).`,
      };
    }

    try {
      return { ok: true, parsed: JSON.parse(text) };
    } catch {
      return { ok: false, status: 502, detail: "Model returned malformed JSON." };
    }
  } catch (e) {
    const timedOut = e?.name === "AbortError";
    return {
      ok: false,
      timedOut,
      status: timedOut ? 504 : 502,
      detail: timedOut
        ? `No response within ${Math.round(timeoutMs / 1000)}s.`
        : "Couldn't reach the model provider.",
    };
  } finally {
    clearTimeout(timer);
  }
}

// GET /api/parse-bill?models — which models this deployment's key can call
// generateContent on, straight from the provider. Guessing this from attempt
// counts is how the chain ended up led by models the key had never had. Model
// ids only; the key never appears in the response. Cached so repeated hits
// can't turn into a stream of upstream calls.
let modelsCache = null;
async function listModels(apiKey) {
  if (modelsCache && Date.now() - modelsCache.at < 10 * 60 * 1000) return modelsCache.body;
  try {
    const res = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
      { headers: { "x-goog-api-key": apiKey } },
    );
    const data = await res.json().catch(() => null);
    if (!res.ok) return { error: data?.error?.message || `HTTP ${res.status}` };
    const body = {
      chain: DEFAULT_MODEL_CHAIN,
      models: (data?.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
        .map((m) => String(m.name || "").replace(/^models\//, ""))
        .sort(),
    };
    modelsCache = { at: Date.now(), body };
    return body;
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

export async function handleParseBill(request, env) {
  const origin = pickOrigin(request, env);

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: origin
        ? {
            "access-control-allow-origin": origin,
            "access-control-allow-methods": "POST, OPTIONS",
            "access-control-allow-headers": "content-type",
            "access-control-max-age": "86400",
          }
        : {},
    });
  }
  const wantsModels =
    request.method === "GET" && new URL(request.url).searchParams.has("models");
  if (request.method !== "POST" && !wantsModels) {
    return json({ error: "Use POST." }, 405, origin);
  }

  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return json(
      { error: "Server is missing GEMINI_API_KEY. Set it in your host's environment variables." },
      500,
      origin,
    );
  }

  if (wantsModels) return json(await listModels(apiKey), 200, origin);

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return json({ error: parsedBody.error }, parsedBody.status, origin);
  }
  const body = parsedBody.body;

  const uploads = readUploads(body);
  if (!uploads.length) {
    return json({ error: "Missing imageBase64." }, 400, origin);
  }
  if (uploads.length > MAX_UPLOADS) {
    return json({ error: "Send at most 3 photos of the same bill." }, 400, origin);
  }
  let totalBytes = 0;
  for (const part of uploads) {
    if (!ALLOWED_MIME.test(part.mimeType)) {
      return json({ error: "Unsupported image type." }, 415, origin);
    }
    const bytes = part.imageBase64.length * 0.75;
    if (bytes > MAX_IMAGE_BYTES) {
      return json({ error: "Image too large — resize and retry." }, 413, origin);
    }
    totalBytes += bytes;
  }
  if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
    return json({ error: "Image too large — resize and retry." }, 413, origin);
  }
  const imageBase64 = uploads[0].imageBase64;
  const mimeType = uploads[0].mimeType;
  const hasPdf = uploads.some((part) => part.mimeType === "application/pdf");
  const dedupe = uploads.length > 1;

  // Metered only once the payload is known-good, so malformed requests can't
  // burn someone's allowance, and always before the billable model call.
  const limit = await checkRateLimit(request, env);

  // Non-sensitive diagnostics: says whether limiting is switched on and how
  // much allowance is left. Also the only way to tell "configured" apart from
  // "silently failing open" without reading platform logs.
  const withLimitHeaders = (res) => {
    res.headers.set("x-ratelimit-state", limit.state || "unknown");
    if (limit.state === "active") {
      res.headers.set("x-ratelimit-limit", String(limit.limit));
      res.headers.set("x-ratelimit-remaining", String(limit.remaining));
      res.headers.set("x-ratelimit-day-remaining", String(limit.dayRemaining));
    }
    return res;
  };

  if (!limit.ok) {
    const body = {
      error:
        limit.reason === "ip"
          ? "You've scanned a lot of bills in the last hour. Give it a few minutes — you can still add dishes by hand in the meantime."
          : "Divvy has hit its daily scanning limit. Scans fall back to your device for now, or add dishes by hand.",
    };
    const res = json(body, 429, origin);
    res.headers.set("retry-after", String(limit.retryAfter));
    return withLimitHeaders(res);
  }

  // Work down the chain, retrying each model while the whole thing stays inside
  // the budget. Bounding it matters: if we run into the platform's own function
  // limit it kills us mid-flight and the host's HTML error page goes back
  // instead of our JSON, so the client waits the full limit before it can fall
  // the client can offer manual entry. Answering ourselves is always faster.
  // Models another scan just found overloaded, capped or retired go to the
  // back, so only the scan that discovered the problem pays for it.
  const configuredChain = modelChain(env);
  const groqModel = groqModelId(env);
  const groqId = groqCooldownId(groqModel);
  const groqEnabled = Boolean(env.GROQ_API_KEY);
  const cooling = await coolingModels(
    env,
    groqEnabled ? [...configuredChain, groqId] : configuredChain,
  );
  const chain = [
    ...configuredChain.filter((m) => !cooling.has(m)),
    ...configuredChain.filter((m) => cooling.has(m)),
  ];
  const pendingCooldowns = [];
  const recovered = [];
  const finish = async (res) => {
    await updateCooldowns(env, { set: pendingCooldowns, clear: recovered });
    if (cooling.size) {
      res.headers.set(
        "x-ai-cooling",
        [...cooling].map(([m, why]) => `${m}=${why}`).join(", "),
      );
    }
    return withLimitHeaders(res);
  };
  const attemptCap = Number(env.GEMINI_TIMEOUT_MS) || DEFAULT_ATTEMPT_MS;
  const deadline = Date.now() + (Number(env.GEMINI_BUDGET_MS) || DEFAULT_BUDGET_MS);

  // Models that rejected thinkingConfig. Per model, because one refusing it
  // says nothing about the next — a global flag let one lite model switch
  // thinking back on, slowly, for every model after it.
  const rejectsThinkingConfig = new Set();
  let attempts = 0;
  let lastStatus = 502;
  let lastDetail = "Couldn't reach the model provider.";
  let lastModel = chain[0] ? `gemini:${chain[0]}` : "";
  let sawOverload = false;
  let sawDailyCap = false;
  // One entry per upstream call. Without it a failure only shows its final
  // summary, and one flag can mask what the other models actually said.
  const trace = [];
  const traceHeader = () =>
    trace.map((t) => `${t.model}:${t.status}:${t.ms}ms`).join(", ");
  const geminiLabel = (model) => `gemini:${model}`;

  // Groq's free plan is about 100 vision scans a day, and each image is about
  // 2,048 tokens. Calling it on every scan would burn that cap. Calling it only
  // after the whole Gemini chain fails would spend the request budget on a
  // Google slowdown first. So Groq is tried once, after the first Gemini model
  // that was actually attempted fails, and before the rest of the Gemini chain.
  // If every Gemini model is already cooling, Groq goes first. A missing
  // GROQ_API_KEY skips all of this and leaves the Gemini path unchanged.
  let groqTried = false;
  const tryGroq = async () => {
    if (!groqEnabled || groqTried) return null;
    // Groq vision accepts images only. PDFs stay on the Gemini chain.
    if (hasPdf) return null;
    groqTried = true;
    if (cooling.has(groqId)) return null;
    const left = deadline - Date.now();
    if (left < MIN_ATTEMPT_MS) return null;

    attempts++;
    lastModel = groqId;
    const startedAt = Date.now();
    const attempt = await callGroq({
      apiKey: env.GROQ_API_KEY,
      model: groqModel,
      prompt: PROMPT,
      imageBase64,
      mimeType,
      images: uploads,
      timeoutMs: Math.min(attemptCap, left),
    });

    if (attempt.ok) {
      const result = clean(attempt.parsed, { dedupe });
      const res = result.items.length
        ? json(result, 200, origin)
        : json({ error: "No line items were readable in that image.", ...result }, 422, origin);
      trace.push({ model: groqId, status: result.items.length ? 200 : 422, ms: Date.now() - startedAt });
      res.headers.set("x-ai-model", groqId);
      res.headers.set("x-ai-attempts", String(attempts));
      res.headers.set("x-ai-trace", traceHeader());
      if (cooling.has(groqId)) recovered.push(groqId);
      return finish(res);
    }

    trace.push({
      model: groqId,
      status: attempt.status,
      ms: Date.now() - startedAt,
      detail: String(attempt.detail).slice(0, 240),
    });
    lastStatus = attempt.status;
    lastDetail = attempt.detail;
    if (attempt.status === 429 && /per ?day|daily/i.test(attempt.detail)) sawDailyCap = true;
    if (/high demand|overload|unavailable/i.test(attempt.detail) || attempt.status === 503) {
      sawOverload = true;
    }
    const cool = cooldownFor(attempt.status, attempt.detail);
    if (cool) pendingCooldowns.push({ model: groqId, ...cool });
    return null;
  };

  // The client shows this text and offers manual entry either way, so
  // it should say what went wrong and whether trying again is worth it.
  const failure = async () => {
    let status = lastStatus === 504 ? 504 : 502;
    let error;
    // Ordered by what the caller can do about it, most recent cause first.
    if (sawDailyCap) {
      // Nothing a retry can fix today, so don't imply one will help. Named as
      // the key's ceiling rather than the app's, since that is where the fix is.
      status = 429;
      error =
        "The API key's daily quota is used up. Scans fall back to your device until it resets.";
    } else if (lastStatus === 429) {
      status = 429;
      error = "Scans are being throttled — wait a few seconds and try again.";
    } else if (sawOverload) {
      status = 503;
      error = "The model provider is busy right now. Give it a few seconds and scan again.";
    } else if (lastStatus === 504) {
      error = "Reading the bill took too long. Trying again usually works.";
    } else if (/no longer available|not found|not supported|does not exist/i.test(lastDetail)) {
      // Google retires model versions; make the fix obvious rather than cryptic.
      error = `None of these models worked with this API key (${chain.join(
        ", ",
      )}). Set GEMINI_MODEL to one your key can use. (${lastDetail})`;
    } else {
      error = `Model provider error: ${lastDetail}`;
    }
    const res = json({ error, trace }, status, origin);
    if (status === 503) res.headers.set("retry-after", "5");
    res.headers.set("x-ai-trace", traceHeader());
    res.headers.set("x-ai-model", lastModel);
    res.headers.set("x-ai-attempts", String(attempts));
    return finish(res);
  };

  const geminiAllCooling =
    configuredChain.length > 0 && configuredChain.every((m) => cooling.has(m));
  if (geminiAllCooling) {
    const groqRes = await tryGroq();
    if (groqRes) return groqRes;
  }

  let geminiModelsFinished = 0;
  for (const model of chain) {
    let tries = 0;
    while (tries < ATTEMPTS_PER_MODEL) {
      const left = deadline - Date.now();
      if (left < MIN_ATTEMPT_MS) return failure();

      tries++;
      attempts++;
      lastModel = geminiLabel(model);

      const startedAt = Date.now();
      const attempt = await callModel({
        apiKey,
        model,
        body: requestBody(uploads, !rejectsThinkingConfig.has(model)),
        timeoutMs: Math.min(attemptCap, left),
      });

      if (attempt.ok) {
        const result = clean(attempt.parsed, { dedupe });
        const res = result.items.length
          ? json(result, 200, origin)
          : json({ error: "No line items were readable in that image.", ...result }, 422, origin);
        trace.push({ model: geminiLabel(model), status: 200, ms: Date.now() - startedAt });
        res.headers.set("x-ai-model", geminiLabel(model));
        res.headers.set("x-ai-attempts", String(attempts));
        res.headers.set("x-ai-trace", traceHeader());
        if (cooling.has(model)) recovered.push(model);
        return finish(res);
      }

      trace.push({
        model: geminiLabel(model),
        status: attempt.status,
        ms: Date.now() - startedAt,
        // Provider messages name the model and the reason, never the key.
        detail: String(attempt.detail).slice(0, 240),
      });
      lastStatus = attempt.status;
      lastDetail = attempt.detail;

      if (attempt.status === 429 && /per ?day|daily/i.test(attempt.detail)) sawDailyCap = true;
      if (/high demand|overload|unavailable/i.test(attempt.detail) || attempt.status === 503) {
        sawOverload = true;
      }

      const verdict = classify(attempt.status, attempt.detail);
      if (verdict === "stop") return failure();
      if (verdict === "next") break;
      if (verdict === "no-thinking") {
        // Second refusal without the field: the 400 was about something else.
        if (rejectsThinkingConfig.has(model)) break;
        // A config mismatch, not a real attempt — resend without the field and
        // give the model its full allowance.
        rejectsThinkingConfig.add(model);
        tries--;
        continue;
      }
      // Transient: pause briefly so a demand spike has a moment to clear.
      if (tries < ATTEMPTS_PER_MODEL) {
        await sleep(Math.max(0, Math.min(500, deadline - Date.now() - MIN_ATTEMPT_MS)));
      }
    }
    // Reaching here means this model was given up on — say so for the next scan.
    const cool = cooldownFor(lastStatus, lastDetail);
    if (cool) pendingCooldowns.push({ model, ...cool });
    geminiModelsFinished++;
    if (geminiModelsFinished === 1 && !geminiAllCooling) {
      const groqRes = await tryGroq();
      if (groqRes) return groqRes;
    }
  }

  return failure();
}
