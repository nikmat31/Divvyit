// GET /api/keepalive — cheap Upstash ping so a free Redis database is not
// archived for inactivity. Safe to call publicly: it only runs PING, returns
// no credentials, and does no writes. If CRON_SECRET is set, Vercel Cron
// sends it as a Bearer token and other callers are rejected.
//
// Optional. Rate limiting and cooldowns still fail open if Redis is down.

export const config = { runtime: "edge" };

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export default async function handler(request) {
  if (request.method !== "GET") return json({ error: "Use GET." }, 405);

  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = request.headers.get("authorization") || "";
    if (auth !== `Bearer ${secret}`) return json({ error: "Unauthorized." }, 401);
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    return json({ ok: false, state: "disabled" }, 503);
  }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 1500);
  try {
    const res = await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify([["PING"]]),
      signal: abort.signal,
    });
    const payload = await res.json().catch(() => null);
    const pong = Array.isArray(payload) ? payload[0]?.result : null;
    if (!res.ok || String(pong).toUpperCase() !== "PONG") {
      return json({ ok: false, state: "unavailable" }, 503);
    }
    return json({ ok: true, state: "active" }, 200);
  } catch {
    return json({ ok: false, state: "unavailable" }, 503);
  } finally {
    clearTimeout(timer);
  }
}
