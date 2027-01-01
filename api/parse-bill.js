// POST /api/parse-bill — Vercel Node.js Function (Fluid compute).
// Thin adapter; all logic lives in _bill-core.js (files prefixed with "_" are
// not turned into routes by Vercel).
//
// This route used to run on the Edge runtime. Production POSTs of ~4.2–4.45 MB
// usually killed that isolate with a plain-text 500 before the handler could
// return JSON 413. Node.js has the memory headroom to read those bodies and
// reject them in the app. Edge stays unused here on purpose.
//
// Requires the GEMINI_API_KEY environment variable, set in the Vercel dashboard
// under Settings -> Environment Variables. Optional: GEMINI_MODEL, ALLOWED_ORIGINS,
// GEMINI_TIMEOUT_MS, GEMINI_BUDGET_MS.
import { handleParseBill } from "./_bill-core.js";

export const config = { runtime: "nodejs", maxDuration: 30 };

function envFromProcess() {
  return {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_MODEL: process.env.GEMINI_MODEL,
    GEMINI_TIMEOUT_MS: process.env.GEMINI_TIMEOUT_MS,
    GEMINI_BUDGET_MS: process.env.GEMINI_BUDGET_MS,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    GROQ_MODEL: process.env.GROQ_MODEL,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    // Optional — rate limiting is skipped entirely when these are absent.
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
    RATE_PER_IP_HOURLY: process.env.RATE_PER_IP_HOURLY,
    RATE_PER_DAY: process.env.RATE_PER_DAY,
  };
}

async function handler(request) {
  try {
    return await handleParseBill(request, envFromProcess());
  } catch {
    return new Response(JSON.stringify({ error: "Bill scan failed." }), {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
}

// Web handler so the same Request/Response core still runs on Node.
export default { fetch: handler };
