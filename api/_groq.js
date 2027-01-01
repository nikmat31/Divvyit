// Groq vision fallback for bill parsing. Used only when GROQ_API_KEY is set
// and the Gemini attempt that should have answered did not.
//
// Docs checked 2027-01-01:
//   https://console.groq.com/docs/vision
//   https://console.groq.com/docs/rate-limits
//   https://console.groq.com/docs/structured-outputs
// qwen/qwen3.8-27b accepts a base64 data URL, JSON mode, and strict JSON
// schema. Free-plan limits are about 10 requests/minute, 100 requests/day,
// and 8K tokens/minute. Each image counts as about 2,048 input tokens, so a
// scan is expensive relative to that daily cap. That is why Groq is a backup,
// not the primary reader.

export const DEFAULT_GROQ_MODEL = "qwen/qwen3.8-27b";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

// Strict mode requires every field and additionalProperties: false.
// The Gemini path asks for the same fields; clean() still sanity-checks both.
export const GROQ_BILL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "restaurant",
    "date",
    "currencySymbol",
    "items",
    "tax",
    "tip",
    "service",
    "discount",
    "printedTotal",
    "confidence",
  ],
  properties: {
    restaurant: { type: "string" },
    date: { type: "string" },
    currencySymbol: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "qty", "amount"],
        properties: {
          name: { type: "string" },
          qty: { type: "integer" },
          amount: { type: "number" },
        },
      },
    },
    tax: { type: "number" },
    tip: { type: "number" },
    service: { type: "number" },
    discount: { type: "number" },
    printedTotal: { type: "number" },
    confidence: { type: "string" },
  },
};

export function groqModelId(env) {
  return String(env.GROQ_MODEL || DEFAULT_GROQ_MODEL).trim() || DEFAULT_GROQ_MODEL;
}

export function groqCooldownId(model) {
  return `groq:${model}`;
}

function groqBody(model, prompt, images, schemaMode) {
  const body = {
    model,
    temperature: 0,
    reasoning_effort: "none",
    reasoning_format: "hidden",
    max_completion_tokens: 2048,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          ...images.map((part) => ({
            type: "image_url",
            image_url: { url: `data:${part.mimeType};base64,${part.imageBase64}` },
          })),
        ],
      },
    ],
  };
  if (schemaMode) {
    body.response_format = {
      type: "json_schema",
      json_schema: { name: "bill", strict: true, schema: GROQ_BILL_SCHEMA },
    };
  } else {
    body.response_format = { type: "json_object" };
  }
  return JSON.stringify(body);
}

function parseContent(payload) {
  const text = String(payload?.choices?.[0]?.message?.content || "").trim();
  if (!text) return { ok: false, status: 502, detail: "Groq returned nothing." };
  try {
    return { ok: true, parsed: JSON.parse(text) };
  } catch {
    return { ok: false, status: 502, detail: "Groq returned malformed JSON." };
  }
}

/** One Groq vision call. Never throws; failures come back as data. */
export async function callGroq({
  apiKey,
  model,
  prompt,
  imageBase64,
  mimeType,
  images,
  timeoutMs,
}) {
  const uploads =
    Array.isArray(images) && images.length
      ? images
      : [{ imageBase64, mimeType }];
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);

  const post = async (schemaMode) => {
    const res = await fetch(GROQ_URL, {
      method: "POST",
      signal: abort.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: groqBody(model, prompt, uploads, schemaMode),
    });
    const payload = await res.json().catch(() => null);
    return { res, payload };
  };

  try {
    let { res, payload } = await post(true);
    // A schema the model rejects should not burn the fallback. JSON object
    // mode still returns parseable JSON, and clean() validates it.
    if (res.status === 400) {
      ({ res, payload } = await post(false));
    }
    if (!res.ok) {
      const message = payload?.error?.message || `HTTP ${res.status}`;
      const remaining = res.headers.get("x-ratelimit-remaining-requests");
      const daily = res.status === 429 && (remaining === "0" || /day|daily|rpd/i.test(message));
      return {
        ok: false,
        status: res.status,
        detail: daily ? `${message} daily` : message,
      };
    }
    return parseContent(payload);
  } catch (e) {
    const timedOut = e?.name === "AbortError";
    return {
      ok: false,
      timedOut,
      status: timedOut ? 504 : 502,
      detail: timedOut
        ? `No response within ${Math.round(timeoutMs / 1000)}s.`
        : "Couldn't reach Groq.",
    };
  } finally {
    clearTimeout(timer);
  }
}
