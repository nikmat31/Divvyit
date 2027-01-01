<div align="center">

<img src="icon.svg" width="88" height="88" alt="Divvy">

# Divvy

**Split any food bill, dish by dish.**

Scan a bill, tag who ate what, and get exactly what each person owes —
including a fair share of tax, tip and service.

### 🍽️ [Open Divvy](https://www.divvyit.online/app) · [divvyit.online](https://www.divvyit.online)

</div>

---

## What it does

Splitting a restaurant bill fairly is annoying: someone had two beers, three people
shared the naan, and the tax needs spreading over all of it. Divvy does the
bookkeeping.

1. **Add the bill.** Photograph it, paste a screenshot, paste the text, or type
   dishes in by hand. Every parsed row stays editable.
2. **Add the people.** Just first names.
3. **Tag who had what.** Tap a name under a dish. Use **−/+** for uneven splits —
   a plate of three where one person had two and another had one.
4. **Read off the totals.** Tax, tip and service are spread in proportion to what
   each person actually ate, and totals update as you type.
5. **Share it.** A receipt-style card with everyone's amount, ready for the group chat.

Nothing to install, no account, no sign-up.

## What makes it accurate

Bill splitting is only useful if the numbers are right, so most of the work is in
getting them right and in **telling you when they might not be**.

**It checks its own arithmetic.** Divvy reads the total printed on the bill and
compares it against the sum of what it extracted. Agreement gets a green ✓;
disagreement gets a loud warning naming the exact gap. A visible mismatch beats a
silently wrong split.

**It understands bill layouts.** Restaurant bills usually print `Qty | Rate |
Amount`. Divvy validates that `qty × rate == amount` before trusting a row — far
more robust than grabbing the right-most number — and carries the quantity through
(`CHEESE PAKODA ×4`) so you know how many portions to divide.

**It sums every tax line.** An Indian bill listing SGST *and* CGST *and* VAT adds
up correctly instead of capturing only the first.

**Its money parsing is locale-aware.** `1,250` is twelve hundred and fifty, not
one-point-two-five. `1,234.56` and `1.234,56` both work. Percentage rates like
`CGST 2.5%` aren't mistaken for amounts.

**Shared amounts use the currency's minor unit and still add up.** Per-person
totals are rounded to paise, cents, or yen using largest-remainder rounding, so
the split always sums to exactly the bill total — and the share card matches
the amounts on screen.

## Reading the bill

Two engines, and it picks the best available automatically.

**AI vision** — the image goes to a small server-side function that calls Google
Gemini and returns structured line items. This handles the hard cases: crumpled
thermal receipts, angled photos, faded print, poor lighting. It also reads the
restaurant name and the printed total off the bill. If `GROQ_API_KEY` is set and
the first Gemini model fails or every Gemini model is cooling, the same function
tries Groq's vision model once before walking the rest of the Gemini chain.
Without that key, scanning behaves exactly as it does with Gemini alone.

**On-device OCR** — Tesseract.js running entirely in your browser, used
automatically whenever the AI service is unavailable or busy. Before recognition,
each image is oriented from its EXIF data, **auto-cropped to the receipt** (so the
table underneath isn't read as text), rescaled so characters land in a legible
range, inverted if it's a dark-mode screenshot, and passed through an adaptive
local threshold that copes with uneven lighting. If the first pass finds nothing, it
retries with different settings and orientations.

Between them: **JPEG, PNG, WebP, GIF, BMP, AVIF, HEIC/HEIF**. Drag an image in, paste
one with ⌘V, or pick several at once. Non-Latin dish names (Devanagari, Tamil, CJK)
are preserved.

> **For best results**, shoot the bill flat, straight-on and well lit, filling the
> frame. For emailed or PDF bills, pasting the text is more accurate than any scan.

## Privacy

- Your bills, people and splits are stored **only in your browser** (`localStorage`).
  There's no account, no database and no server-side copy of a split.
- On the **OCR** path, the image never leaves your device.
- On the **AI** path, the image is sent to Google's Gemini API to be read, and is
  not retained by Divvy. If you'd rather nothing left your device, self-host
  without the AI function — the app works fully on OCR alone.
- The hosted site at divvyit.online runs **Vercel Web Analytics**, which counts
  page views without cookies and without profiling individuals. It sees no bill
  contents. Self-hosted copies have none of this unless you add it.

## Self-hosting

Static files plus one serverless function. **No build step, no bundler, no
dependencies to install** — the browser loads the source directly as ES modules.

### Run locally

```bash
python3 -m http.server 8777
```

The landing page is at `http://localhost:8777` and the app itself at
`http://localhost:8777/app`. It must be served over HTTP — opening `index.html`
via `file://` won't work, because browsers block module loading there. The AI
function doesn't run locally, so scans fall back to on-device OCR.

Parser and split maths have a small Node test suite (no extra packages):

```bash
npm test
```

### Deploy

Works on any host that serves static files and functions.

| Host | Notes |
|---|---|
| **Vercel** | Import the repo, framework preset **Other**, no build command. `api/` becomes endpoints automatically. |
| **Cloudflare Pages** | Dashboard **Direct Upload** works with no Git. The adapter in `functions/` is picked up automatically. |
| **Netlify** | Add a 3-line adapter importing `api/_bill-core.js`. |

Then set the environment variable:

| Variable | Required | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | for AI scanning | Free key from [Google AI Studio](https://aistudio.google.com/apikey). Server-side only — it is never sent to the browser. |
| `GEMINI_MODEL` | no | Comma-separated chain, tried in order. Defaults to `gemini-3.1-flash-lite, gemini-3.5-flash-lite, gemini-flash-lite-latest, gemini-2.5-flash-lite, gemini-3.5-flash, gemini-3.6-flash, gemini-flash-latest`. Prefer leaving this unset — a single pinned model has no fallback when the provider is overloaded. Check `GET /api/parse-bill?models` before changing it. |
| `GEMINI_TIMEOUT_MS` | no | Cap on one attempt. Default 5000. A model that stalls is handed off to the next one rather than retried. |
| `GEMINI_BUDGET_MS` | no | Cap on the whole request, retries included. Default 20000 — keep it under your host's function limit. |
| `GROQ_API_KEY` | no | Optional cross-provider backup. Free key from [Groq Console](https://console.groq.com/keys). Used only after the first Gemini model fails, or first when every Gemini model is cooling. Leave unset to keep Gemini-only scanning. |
| `GROQ_MODEL` | no | Groq vision model. Defaults to `qwen/qwen3.8-27b`. |
| `ALLOWED_ORIGINS` | no | Comma-separated extra origins permitted to call the proxy. Same-origin always works. |
| `UPSTASH_REDIS_REST_URL` | no | Enables rate limiting. Free database at [upstash.com](https://upstash.com). |
| `UPSTASH_REDIS_REST_TOKEN` | no | Paired with the URL above. Without both, rate limiting is skipped entirely. |
| `RATE_PER_IP_HOURLY` | no | Scans allowed per IP per hour. Default 30 — mobile carriers put many users behind one public IP, so this is per network, not per person. |
| `RATE_PER_DAY` | no | Global scans per day, protecting the provider quota. Default 500. |

Rate limiting is checked after input validation but before the billable model
call, so rejected requests cost nothing. If Redis is unreachable it fails open —
a metering outage shouldn't take the product down. After repeated Redis
failures the proxy backs off for a minute so a dead database cannot add its
timeout to every scan. Limited clients get a 429 and the app quietly falls
back to on-device OCR.

Every response carries `x-ai-model`, `x-ai-attempts` and `x-ai-trace` — one
`model:status:ms` entry per upstream call — so a single `curl -i` against
`/api/parse-bill` tells you which models were tried, what each one answered and
how long it took. Failed scans also return the provider's own message for each
attempt in a `trace` field. That is the fastest way to tell a provider problem
apart from an app problem.

When a model is overloaded, rate limited, out of daily quota or retired, the
proxy records a cooldown (in the same Upstash, plus in memory) and every scan
after it tries that model last instead of first — so only the scan that found
the problem pays for it. Cooldowns last 60s for overload and rate limits, until
midnight Pacific for a daily quota, and 6h for a retired model. A cooling model
is moved to the back, never removed, so a stale cooldown can't block scanning.
The `x-ai-cooling` header lists what was deprioritised for that request.

`GET /api/parse-bill?models` lists the models your deployed key can actually
call (names only, cached for ten minutes). Google retires models for new keys
without notice, so check it before reordering the chain.

HTTPS is required for the camera, clipboard and native share sheet — all the hosts
above provide it.

> **Deploying publicly?** Set the Upstash variables above. Without them the
> proxy has input validation but no access control, and anyone who finds the
> endpoint can spend your provider quota.

## How it's built

Vanilla JavaScript, no framework, no build tooling. The logic that matters lives
in pure functions that are easy to reason about and test.

The marketing page is served at `/` and the app at `/app`; they share nothing but
the icon and the domain.

| File | Purpose |
|---|---|
| **App** | |
| `app/index.html` | App shell |
| `src/main.js` | UI rendering, state, share card |
| `src/split.js` | The splitting maths — pure functions |
| `src/parser.js` | Text → line items and charges — pure functions |
| `src/ocr.js` | Image decode, auto-crop, preprocessing, Tesseract |
| `src/ai.js` | AI client, with automatic fallback to OCR |
| `src/style.css` | App styling, light and dark |
| **Landing** | |
| `index.html` | Landing page |
| `site/landing.js` | The four-step demo and the fair-share chart |
| `site/landing.css` | Landing styling |
| **Server** | |
| `api/_bill-core.js` | Gemini call, prompt, response validation, Groq fallback |
| `api/_groq.js` | Groq vision call used only when `GROQ_API_KEY` is set |
| `api/_ratelimit.js` | Optional per-IP and daily limits via Upstash |
| `api/parse-bill.js` | Vercel endpoint |
| `functions/api/parse-bill.js` | Cloudflare Pages endpoint |

Files under `api/` beginning with `_` are shared modules, not routes — Vercel
ignores them when mapping endpoints.

Tesseract.js loads from a CDN on first scan. Everything else is local. Installable
to a phone home screen via the web manifest, and themed for light and dark.

## Limitations

- **Photo scans aren't perfect.** A badly degraded receipt will misread some
  amounts. The reconciliation check will tell you, and every row is editable — but
  check the numbers on a bad scan.
- **PDFs aren't read directly.** Screenshot the itemised section, or paste the text.
- **One bill at a time.** There's no saved history yet.
- **No offline support yet** — the first OCR scan fetches the engine.

## Licence

[MIT](LICENSE) — do what you like with it.
