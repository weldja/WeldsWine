/* ══════════════════════════════════════════════════════════════
   Welds Wine Wisdoms — Shelf Scanner worker
   ──────────────────────────────────────────────────────────────
   A separate Cloudflare worker, used only by shelf.html.
   It is completely independent of the main worker (worker.js):
   if this one breaks, the journal carries on as normal.

   What it does:
     POST /scan    Takes 1–6 photos of the same shelf, sends them to
                   Claude together, and returns every wine found, its
                   price, and the best-value picks. The page can
                   ask for one colour only ("want": red, white or
                   rose), and then the picks only come from that colour.
     GET  /health  Says "ok" — handy to check it is deployed.

   After each scan it also keeps the top 3 picks, the shop and the
   scores in shelf_picks (sql/run-in-order/7-shelf-picks.sql).

   Setup (secrets: Cloudflare → this worker → Settings → Variables
   and Secrets → Add → type "Secret"):
     ANTHROPIC_API_KEY     your Claude API key
     SUPABASE_SERVICE_KEY  the same service key the main worker uses;
                           needed for usage tracking and scan limits

   Who can use it:
     Only signed-in Welds Wine members. While ADMIN_ONLY is true,
     only admins (profiles.is_admin = true). To open it up to every
     member later, change ADMIN_ONLY to false and redeploy.
   ══════════════════════════════════════════════════════════════ */

const ADMIN_ONLY = false;

// The model that reads the shelf. Sonnet reads small price tags far
// more reliably than Haiku, which matters here.
const MODEL = "claude-sonnet-5-5";

// Same Supabase project as the journal. The publishable key is public
// (it is already in app.html), so it is fine to keep it here.
const SUPABASE_URL = "https://phcnswuwrqarikzjvfqd.supabase.co";
const SUPABASE_KEY = "sb_publishable_6FvpnoWmZ8pSFy-GWZfFQw_ciawP5aA";

const MAX_PHOTOS = 6;

// Room for the AI's thinking AND its answer together. A busy shelf over
// several photos produces a long answer (every wine, plus a box for each
// photo it appears in), and 20,000 was not always enough.
const MAX_TOKENS = 32000;
const MAX_PHOTO_BYTES = 4 * 1024 * 1024; // per photo, after base64 decoding (Claude's limit is 5 MB)

const ALLOWED_ORIGINS = [
  "https://weldswine.co.uk",
  "https://www.weldswine.co.uk",
  "https://james-weld.github.io",
  "http://localhost",
  "http://127.0.0.1"
];

/* ── Helpers ─────────────────────────────────────────────────── */

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = ALLOWED_ORIGINS.some((o) => origin === o || origin.startsWith(o + ":"));
  return {
    "Access-Control-Allow-Origin": allowed ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Scan-Place",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "Content-Type": "application/json"
  };
}

function originAllowed(request) {
  const origin = request.headers.get("Origin") || "";
  // No Origin header = not a browser page (e.g. a test from the command line).
  // Those still need a valid sign-in token, so they are safe to let through.
  if (!origin) return true;
  return ALLOWED_ORIGINS.some((o) => origin === o || origin.startsWith(o + ":"));
}

function reply(request, status, body) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders(request) });
}

// Who is calling? Checks the Supabase sign-in token, and (while ADMIN_ONLY)
// that the person is an admin. Returns { user } or { error, status }.
async function checkCaller(request) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { error: "NOT_SIGNED_IN", status: 401 };

  let user;
  try {
    const res = await fetch(SUPABASE_URL + "/auth/v1/user", {
      headers: { apikey: SUPABASE_KEY, Authorization: "Bearer " + token }
    });
    if (!res.ok) return { error: "NOT_SIGNED_IN", status: 401 };
    user = await res.json();
  } catch (e) {
    return { error: "AUTH_CHECK_FAILED", status: 502 };
  }
  if (!user || !user.id) return { error: "NOT_SIGNED_IN", status: 401 };

  if (ADMIN_ONLY) {
    try {
      // Read the person's own profile using their own sign-in (the journal does the same)
      const res = await fetch(
        SUPABASE_URL + "/rest/v1/profiles?id=eq." + encodeURIComponent(user.id) + "&select=is_admin",
        { headers: { apikey: SUPABASE_KEY, Authorization: "Bearer " + token } }
      );
      const rows = res.ok ? await res.json() : [];
      if (!rows.length || rows[0].is_admin !== true) return { error: "ADMIN_ONLY", status: 403 };
    } catch (e) {
      return { error: "AUTH_CHECK_FAILED", status: 502 };
    }
  }
  return { user };
}

/* ── AI usage tracking and per-user limits ───────────────────────
   Same tables as the journal (supabase-usage-limits.sql). Needs the
   SUPABASE_SERVICE_KEY secret on this worker. Without it, or if
   Supabase can't be reached, scans are allowed and not recorded. */

// US dollars per million tokens (estimates; keep in step with worker.js)
const AI_PRICES = {
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { in: 2, out: 10 }
};
const WEB_SEARCH_PRICE = 0.01;

// prefer: "return=minimal" when nothing needs to come back (a smaller, quicker write)
async function sbService(env, path, method, body, prefer = "return=representation") {
  const key = env && env.SUPABASE_SERVICE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_KEY not set on the shelf worker");
  const res = await fetch(SUPABASE_URL + "/rest/v1" + path, {
    method,
    headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json", Prefer: prefer },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!res.ok) throw new Error("Supabase " + res.status + ": " + (await res.text().catch(() => "")).slice(0, 200));
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// Where a scan was made, for the admin Activity tab (same as worker.js). No IP addresses or coordinates are kept.
// 1. The town from the phone's own location, sent by shelf.html in the X-Scan-Place header
//    ("Town|GB", town URI-encoded), only when the person has already allowed location.
// 2. Otherwise Cloudflare's guess from the network, marked "≈" (mobile networks often route through London).
function scanPlace(request) {
  const cf = (request && request.cf) || {};
  const netCountry = cf.country ? String(cf.country).slice(0, 2).toUpperCase() : null;
  try {
    const raw = request && request.headers && request.headers.get("X-Scan-Place");
    if (raw) {
      const [c, cc] = raw.split("|");
      const city = decodeURIComponent(c || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 80);
      if (city) return { city, country: /^[A-Za-z]{2}$/.test(cc || "") ? cc.toUpperCase() : netCountry };
    }
  } catch (_) { /* a bad header: fall back to the network guess */ }
  return { city: cf.city ? ("≈ " + String(cf.city)).slice(0, 80) : null, country: netCountry };
}

// Returns { allowed, id, used, limit, resets_at }, or { allowed: true } if the check couldn't run.
// claim.note collects details for the admin Activity tab (supabase-scan-activity.sql).
// A scan turned away by a limit is noted in usage_denials (best effort).
async function claimUsage(env, userId, feature, request) {
  const place = scanPlace(request);
  try {
    const r = await sbService(env, "/rpc/claim_usage", "POST", { p_user: userId, p_feature: feature });
    if (r && typeof r.allowed === "boolean") {
      if (r.allowed) {
        r.note = { city: place.city, country: place.country, summary: null };
      } else {
        try {
          await sbService(env, "/usage_denials", "POST", {
            user_id: userId, feature, reason: r.reason || "limit", trial: !!r.trial,
            used: Number.isFinite(r.used) ? r.used : null, limit: Number.isFinite(r.limit) ? r.limit : null,
            city: place.city, country: place.country
          });
        } catch (e) {
          console.warn("usage_denials: not saved (run supabase-scan-activity.sql?):", e.message);
        }
      }
      return r;
    }
  } catch (e) {
    console.error("claimUsage: check failed, allowing the scan:", e.message);
  }
  return { allowed: true, id: null };
}

// "Tesco · 24 wines · top pick: Viña Esmeralda £7.50", for the admin Activity tab
function shelfScanSummary(result) {
  const wines = (result && result.wines) || [];
  const bits = [result && result.shop ? result.shop : "Shop not known", wines.length + (wines.length === 1 ? " wine" : " wines")];
  const top = result && result.picks && result.picks[0] && wines.find((w) => w.id === result.picks[0].wine_id);
  if (top) bits.push("top pick: " + top.name + (top.price ? " £" + Number(top.price).toFixed(2) : ""));
  return bits.join(" · ").slice(0, 200);
}

async function finishUsage(env, claim, data, ok) {
  if (!claim || !claim.id) return;
  try {
    const u = (data && data.usage) || {};
    const model = (data && data.model) || MODEL;
    const p = AI_PRICES[model] || AI_PRICES[MODEL];
    const n = {
      model,
      input_tokens: u.input_tokens || 0,
      output_tokens: u.output_tokens || 0,
      cache_read_tokens: u.cache_read_input_tokens || 0,
      cache_write_tokens: u.cache_creation_input_tokens || 0,
      web_searches: (u.server_tool_use && u.server_tool_use.web_search_requests) || 0
    };
    const tokenCost = (n.input_tokens * p.in + n.output_tokens * p.out +
      n.cache_read_tokens * (p.cacheRead != null ? p.cacheRead : p.in / 10) +
      n.cache_write_tokens * p.in * 1.25) / 1e6;
    n.cost_usd = Math.round((tokenCost + n.web_searches * WEB_SEARCH_PRICE) * 1e6) / 1e6;
    n.status = ok ? "ok" : "failed";
    const path = "/api_usage?id=eq." + encodeURIComponent(claim.id);
    const c = claim.note;
    if (c && (c.summary || c.city || c.country)) {
      // One write, so the alerts job never sees a finished scan without its details
      try {
        await sbService(env, path, "PATCH", { ...n, summary: c.summary ? String(c.summary).slice(0, 200) : null, city: c.city || null, country: c.country || null });
        return;
      } catch (e) {
        // The detail columns aren't there yet (supabase-scan-activity.sql not run): save the rest
      }
    }
    await sbService(env, path, "PATCH", n);
  } catch (e) {
    console.error("finishUsage: could not record usage:", e.message);
  }
}

// Approximate size in bytes of a base64 string once decoded
function base64Bytes(b64) {
  const len = b64.length;
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((len * 3) / 4) - pad;
}

/* ── The person's taste, from their own tasting journal ─────────
   Read with the person's own sign-in (so row-level security applies),
   only wines they scored themselves (scores are out of 10). Turned into
   a few lines for the prompt: wines and grapes/regions they like and
   don't, and what they usually pay. Wines they scored DISLIKE_AT or
   below are also never picked (matched by name, see tasteMatch).
   Fewer than TASTE_MIN_RATED scores, or any problem: no profile, and
   the scan works exactly as before. */

const TASTE_MIN_RATED = 3;
const DISLIKE_AT = 5;     // a score of 5/10 or less = didn't like it
const LIKE_AT = 7.5;      // a score of 7.5/10 or more = liked it

async function loadTaste(request, userId) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token || !userId) return null;
  try {
    const me = encodeURIComponent(userId);
    const res = await fetch(SUPABASE_URL + "/rest/v1/wines?select=name,winery,grape,region,country,style,rating,price" +
      "&rating=not.is.null&or=(added_by.eq." + me + ",and(added_by.is.null,user_id.eq." + me + "))&order=created_at.desc&limit=1000",
      { headers: { apikey: SUPABASE_KEY, Authorization: "Bearer " + token } });
    if (!res.ok) { console.warn("taste: journal not read:", res.status); return null; }
    const rows = (await res.json()).filter((r) => r && r.name && Number(r.rating) > 0);
    if (rows.length < TASTE_MIN_RATED) return null;
    return buildTaste(rows);
  } catch (e) {
    console.warn("taste: skipped:", e.message);
    return null;
  }
}

function buildTaste(rows) {
  const r1 = (n) => Math.round(n * 10) / 10;
  const inName = (r, v) => v && String(r.name).toLowerCase().includes(String(v).toLowerCase());
  const label = (r) => [r.name, r.winery && !inName(r, r.winery) ? "(" + r.winery + ")" : "",
    [inName(r, r.grape) ? null : r.grape, inName(r, r.region || r.country) ? null : (r.region || r.country)].filter(Boolean).join(", ")]
    .filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 120);
  const wines = rows.map((r) => ({ ...r, rating: Number(r.rating) }));
  const liked = wines.filter((r) => r.rating >= LIKE_AT).sort((a, b) => b.rating - a.rating).slice(0, 12);
  const disliked = wines.filter((r) => r.rating <= DISLIKE_AT).sort((a, b) => a.rating - b.rating).slice(0, 8);

  // Grapes, regions and styles they have scored at least twice, with the average
  const groups = (field) => {
    const m = new Map();
    wines.forEach((r) => {
      const v = String(r[field] || "").trim();
      if (!v) return;
      const k = v.toLowerCase();
      const g = m.get(k) || { name: v, sum: 0, n: 0 };
      g.sum += r.rating; g.n++; m.set(k, g);
    });
    return [...m.values()].filter((g) => g.n >= 2).map((g) => ({ name: g.name, avg: r1(g.sum / g.n), n: g.n }));
  };
  const all = [...groups("grape"), ...groups("region"), ...groups("style")];
  const fav = all.filter((g) => g.avg >= LIKE_AT).sort((a, b) => b.avg - a.avg || b.n - a.n).slice(0, 6);
  const notFav = all.filter((g) => g.avg <= 5.5).sort((a, b) => a.avg - b.avg || b.n - a.n).slice(0, 6);

  const prices = wines.map((r) => parseFloat(String(r.price || "").replace(/[^0-9.]/g, ""))).filter((p) => p >= 2 && p <= 500).sort((a, b) => a - b);
  const mid = prices.length >= 3 ? prices[Math.floor(prices.length / 2)] : null;

  const lines = [];
  if (fav.length) lines.push("Scores highly on average: " + fav.map((g) => `${g.name} (${g.avg}/10 over ${g.n})`).join("; "));
  if (notFav.length) lines.push("Scores low on average: " + notFav.map((g) => `${g.name} (${g.avg}/10 over ${g.n})`).join("; "));
  if (liked.length) lines.push("Wines they loved: " + liked.map((r) => `${label(r)} ${r1(r.rating)}/10`).join("; "));
  if (disliked.length) lines.push("Wines they did not like: " + disliked.map((r) => `${label(r)} ${r1(r.rating)}/10`).join("; "));
  if (mid) lines.push(`They usually pay around £${mid.toFixed(2)} a bottle.`);
  if (!lines.length) return null;
  return {
    text: `(${wines.length} wines scored in their journal, out of 10)\n` + lines.map((l) => "   • " + l).join("\n"),
    dislikedTokens: wines.filter((r) => r.rating <= DISLIKE_AT).map((r) => ({ tokens: nameTokens(r.name, r.winery), rating: r.rating }))
      .filter((d) => d.tokens.size)
  };
}

// Words that don't help tell one wine from another (same list as shelf.html)
const NAME_SKIP = new Set(["the", "and", "de", "du", "des", "la", "le", "les", "di", "del", "della", "da", "do", "dos", "das", "el", "et", "wine", "wines", "vin", "vino", "vinho",
  "red", "white", "rose", "rosado", "rosato", "tinto", "blanco", "bianco", "rosso", "rouge", "blanc", "cl", "ml", "aoc", "aop", "doc", "docg", "igp", "igt", "dop",
  "tesco", "sainsbury", "sainsburys", "asda", "aldi", "lidl", "morrisons", "waitrose", "majestic", "marks", "spencer", "coop"]);
function nameTokens(...parts) {
  const s = parts.filter(Boolean).join(" ").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ");
  return new Set(s.split(" ").filter((t) => t.length > 1 && !/^\d+$/.test(t) && !NAME_SKIP.has(t)));
}
// Same wine by name? (The same rule as knownFor in shelf.html: most words
// agree, and at least two, so "Malbec" alone isn't a match.)
function tasteMatch(a, b) {
  let both = 0;
  a.forEach((t) => { if (b.has(t)) both++; });
  if (!both) return false;
  if (both === a.size && both === b.size) return true;
  const small = Math.min(a.size, b.size), big = Math.max(a.size, b.size);
  return both >= 2 && both / small >= 0.8 && both / big >= 0.5;
}
// Mark the shelf wines this person scored low before ("disliked": their score)
function markDisliked(result, taste) {
  if (!taste || !taste.dislikedTokens.length) return;
  result.wines.forEach((w) => {
    const t = nameTokens(w.name, w.producer);
    if (!t.size) return;
    const hit = taste.dislikedTokens.find((d) => tasteMatch(t, d.tokens));
    if (hit) w.disliked = hit.rating;
  });
}

/* ── The instructions given to Claude ────────────────────────── */

// The colours the page can ask for, and how to name them in the prompt
const WANT_WORDS = { red: "red", white: "white", rose: "rosé" };

// What kind of pick the person wants. "value" is the default.
const MODES = ["value", "budget", "treat"];

// Picks must be at least this good (quality_score), unless no wine
// that could be picked reaches it. Stops a cheap but dull wine winning.
const QUALITY_FLOOR = 6;

// How to choose the picks, for each mode
function pickRules(mode, budget, priceWord) {
  if (mode === "budget") return `
   - The person has a budget of £${budget} a bottle. Only pick wines whose ${priceWord} is £${budget} or less.
   - Among those, pick the wines with the most quality for the money, as described for value above. Do not just pick the cheapest wines under the budget: a wine near the top of the budget that drinks well above its price is a better pick than a cheaper, plainer one.
   - If no wine with a readable price is within the budget, leave "picks" empty.`;
  if (mode === "treat") return `
   - The person wants a treat: the best wine on this shelf for a special occasion. Pick the wines with the highest quality, best first.
   - Price still matters a little: between two wines of similar quality, prefer the one that is fairer value, and avoid wines whose price is mostly for a famous name or fancy packaging.
   - Your reason should say what makes the wine special.`;
  return `
   - Pick the wines that give the most quality per pound. Best value is NOT the lowest price.`;
}

// What the AI is told about the person's own taste (task 5)
function tasteRules(taste, mode) {
  if (!taste) return "";
  return `
   - This person keeps a tasting journal. What it shows about their taste:
${taste.text}
   - Use their taste to choose between wines that are close: between wines within about 1 point of each other for ${mode === "treat" ? "quality" : "value"}, prefer the one that suits their taste (a grape, region or style they score highly, or a wine like ones they loved). Do not pick a much weaker wine just because it suits their taste.
   - Never pick a wine they did not like (listed above), or the same wine from another vintage. Be wary of a grape, region or style they score low on average.
   - Their taste must NOT change any quality_score or value_score: those are your fair judgement of the wine and its price, the same for everyone.
   - When their taste helped decide a pick, say so briefly in its reason, for example "you score Ribera del Duero highly". Only say they have had a wine if it is listed above.`;
}

function buildPrompt(photoCount, hasLoyaltyCard, shop, want, mode, budget, taste) {
  const w = WANT_WORDS[want];   // undefined means any colour
  const priceWord = hasLoyaltyCard ? "loyalty price (or normal price if there is no loyalty price)" : "normal price";
  const colourRule = w ? `
   - IMPORTANT: the person only wants a ${w} wine today. Your picks and your poor-value wines must ALL be ${w} wines ("style": "${w === "rosé" ? "Rosé" : w[0].toUpperCase() + w.slice(1)}"). Do not pick any other style, and do not pick a wine if you cannot tell whether it is ${w}. If no ${w} wine has a readable price, leave "picks" empty.
   - Still list EVERY wine on the shelf in "wines", whatever its colour, and still give every wine a quality score and a value score.` : "";
  const pickHeading = mode === "treat" ? "Pick the best wine for a treat." : mode === "budget" ? `Pick the best value within the budget of £${budget}.` : "Pick the best value.";
  const scoreOrderRule = mode === "value" && taste
    ? `
   - Your picks must be among the highest value scores on the shelf, best first; only the person's taste (task 5) may put a wine ahead of one with a value score at most 1 point higher. Your poor-value wines must have the lowest scores.`
    : mode === "value"
    ? `
   - Your picks must have the highest value scores on the shelf, in order: pick 1 the highest, then pick 2, then pick 3. Your poor-value wines must have the lowest scores.`
    : `
   - Your poor-value wines must have the lowest value scores. (Your picks are chosen by the rules in task 5, so they need not have the highest value scores.)`;
  return `You are helping a wine lover in a UK shop find the best value wine on a shelf.

You have been given ${photoCount} photo${photoCount === 1 ? "" : "s"} of the SAME shelf, labelled Photo 1 to Photo ${photoCount}. They may overlap: one may be a wide shot and others close-ups of particular rows. ${shop ? `The shop is: ${shop}.` : `The shop was not given. Only fill in "shop" if you can see clear proof in the photos, such as the shop's name or logo on a sign, a price tag or an offer ticket. Do NOT guess the shop from the wines, the shelving, the style of the tags or the prices. If there is no clear proof, set "shop" to null.`}

YOUR TASKS

1. Read every wine you can see across all the photos.
   - The same wine often appears in more than one photo, and there are often several bottles of the same wine side by side. List each different wine ONCE.
   - Where a wine or its price appears in more than one photo, use the clearest reading, and record every photo it appears in.
   - Number the shelves from the top: the top shelf is 1.
   - Wines are most often missed on the top and bottom shelves and at the left and right edges of the photos. Before you answer, go through every shelf row from top to bottom, including the very top and very bottom rows and bottles that are only partly in a photo, and check you have listed each one.
   - Every price tag you can see should belong to a wine in your list. If a tag names a wine you have not listed (for example a bottom-shelf wine that is hard to see), add that wine, using the name on the tag, even if you can hardly see its bottles. If the space above the tag is empty, still list it, and say "no bottles seen, may be out of stock" in "note".
   - Give each wine a "style". Use the colour of the wine and the glass, the grape, the label and what you know of the wine. Sparkling wines are "Sparkling" (not White or Rosé), sweet wines are "Dessert", and port, sherry and similar are "Fortified". If you cannot tell, use null.

2. Match each wine to its price tag.
   - Most UK shelf tags print a short product name next to the price (for example "Baron Amarillo Rioja Reserva"). Read it, and use it to match each tag to the bottles whose label it names. This is the most reliable way to match: tags are often off to one side of their bottles, so the nearest tag is often the wrong one.
   - Only when a tag's name cannot be read, match it by position: tags usually sit on the shelf edge just below their bottles, often at the left edge of them. Use the wide photo to see the layout and the close-ups to read the tags. If two tags could belong to the same bottles, give the wine "medium" or "low" confidence and say so in "note".
   - Tell apart the kinds of second price:
     • A loyalty-card price that only card holders get (Tesco Clubcard Prices, Sainsbury's Nectar Prices, Asda Rewards, Boots Advantage, Co-op Member, myWaitrose, M&S Sparks, Lidl Plus): record the normal price in "price" and the card price in "loyalty_price".
     • An offer price that everyone gets, with no card (for example "25% off", "Price drop", or a new price with the old price crossed out or in small print): the offer price IS the price. Record it in "price", leave "loyalty_price" null, and say in "note" what the offer is and the old price if you can read it, e.g. "25% off, was £7.49".
     • A multi-buy or mix-and-match offer (for example "Buy 6, save 25%"): record the single-bottle price in "price" and mention the offer in "note".
     • Aldi has no loyalty card, so a second price on an Aldi tag is always an offer price.
   - NEVER guess or invent a price. If you cannot see a tag for a wine, or cannot read it, set the prices to null and say why in "note".

3. Judge your confidence for each wine:
   - "high": wine and price clearly readable, and the tag clearly belongs to that wine (ideally seen in more than one photo).
   - "medium": readable, but the tag-to-bottle match or a detail is a reasonable judgement.
   - "low": partly hidden, blurred, glare, or the match is a guess. Explain in "note" what the person should check.

4. Judge how good each wine is, BEFORE you think about its price here.
   - "quality_score" is a whole number from 1 to 10 for how good the wine in the bottle is, ignoring the price on this shelf completely: 10 = exceptional, 8 = very good, 6 = good, 4 = ordinary, 2 = poor.
   - Base it on what you know: the producer's reputation, the region and appellation (and its classification, e.g. Cru, Reserva, DOCG), the grape, the vintage, critics' and wine writers' views, and whether it is a mass-market brand made to a price or a wine made with care.
   - Mass-market brands and basic supermarket own-labels are usually 3 to 5. Do not raise a score because the wine is cheap or on offer, and do not lower it because it is expensive.
   - If you can identify the wine, always give a score, even if you have to judge from the region, grape and style. If you cannot tell what the wine is, set it to null.

5. ${pickHeading}
   - The person ${hasLoyaltyCard ? "HAS" : "does NOT have"} a loyalty card${hasLoyaltyCard ? ", so use loyalty prices where shown" : ", so use normal prices, not loyalty prices"}.
   - Value means quality compared with the price here. A £12 wine that drinks like a £20 wine is better value than a £5 wine that drinks like a £5 wine. Use your quality scores and your knowledge of these wines' usual UK prices.
   - A discount only makes a wine good value if the wine is good at its normal price. A dull wine on offer is still a dull wine.
   - Mass-market brands and the very cheapest wines are rarely the best value, even when on offer.${pickRules(mode, budget, priceWord)}
   - Only pick wines with a price you could read. Prefer high or medium confidence wines.
   - Do not pick a wine with a quality score below ${QUALITY_FLOOR} unless no wine you could pick reaches ${QUALITY_FLOOR}.
   - Choose up to 3 picks, best first, each with a short reason (1 or 2 plain sentences, British English, no hype) that says why the wine is good, not just that it is cheap. Mention it if the price is worth double-checking.
   - Also list up to 3 wines that are poor value (for example, paying for a brand name), each with a short reason.
   - If you are not familiar with a wine, say so honestly in the reason rather than inventing facts about it.
   - In reasons, call a card-only price by its scheme's name (for example "the Clubcard price" or "the Nectar price") and an offer that everyone gets "the offer price". Never call an offer price a loyalty price.${tasteRules(taste, mode)}${colourRule}

6. Give every wine a value score.
   - "value_score" is a whole number from 1 to 10 for how good value the wine is at the price YOU would pay here, judged as quality for the money: 10 = outstanding value, 7 = good value, 5 = fair, 3 = poor, 1 = very poor value. A cheap, ordinary wine is fair value at best, not good value.${scoreOrderRule}
   - If no price could be read for a wine, set "value_score" to null.

7. Say where each wine is in the photos, so it can be marked on a picture of the shelf.
   - Choose the "overview_photo": the photo that shows the most of the shelf (usually the wide shot).
   - For each wine, give "locations": a list of boxes, ONE box for EACH photo the wine can be seen in. Each box goes around that wine's front-facing bottles in that photo (all of its bottles side by side, not the price tag).
   - Every photo is shown to the person, one under another, so mark each wine in every photo where it appears, not just one. Never give two boxes for the same photo.
   - Give the box as fractions of that photo's width and height, measured from its top-left corner: "x" and "y" are the top-left corner of the box, "w" and "h" its width and height. All four are between 0 and 1. For example, a wine in the top-left quarter of the photo might be {"photo": 1, "x": 0.05, "y": 0.02, "w": 0.2, "h": 0.22}.
   - Boxes for different wines must not overlap: neighbouring wines on the same shelf should sit side by side, each box ending where the next wine's bottles begin.
   - Be as accurate as you can. Leave out any photo where you cannot tell where the wine is. If you cannot place it in any photo, give an empty list.

8. Write a one-sentence summary of the shelf.

Return ONLY a valid JSON object — no markdown fences, no explanation, no line breaks or indentation inside it (write it compactly to save space) — exactly in this shape:
{
  "shop": "shop name or null",
  "summary": "one sentence",
  "overview_photo": 1,
  "wines": [
    {
      "id": "w1",
      "name": "wine name as you would ask for it in a shop",
      "producer": "producer or null",
      "grape": "grape or blend or null",
      "country": "country or null",
      "region": "region or null",
      "style": "Red, White, Rosé, Sparkling, Dessert, Fortified or null",
      "vintage": 2021 or null,
      "shelf": 1 or null,
      "price": 8.5 or null,
      "loyalty_price": 7.5 or null,
      "photos": [1, 3],
      "confidence": "high, medium or low",
      "quality_score": 7 or null,
      "value_score": 7 or null,
      "locations": [ { "photo": 1, "x": 0.05, "y": 0.02, "w": 0.2, "h": 0.22 }, { "photo": 3, "x": 0.4, "y": 0.1, "w": 0.3, "h": 0.5 } ],
      "note": "short note on anything to check, or null"
    }
  ],
  "picks": [ { "wine_id": "w1", "reason": "..." } ],
  "poor_value": [ { "wine_id": "w2", "reason": "..." } ]
}

Prices are numbers in pounds (8.5 means £8.50). Give each wine a unique id ("w1", "w2" and so on) and use those ids in "picks" and "poor_value".`;
}

/* ── Tidy up Claude's answer so the page can trust its shape ── */

function str(v, max = 200) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}
function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 && n < 10000 ? Math.round(n * 100) / 100 : null;
}

// Turn whatever the AI wrote for "style" into one of six labels (or null)
function cleanStyle(v) {
  const s = String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (!s) return null;
  if (s.includes("sparkl") || s.includes("champagne") || s.includes("prosecco") || s.includes("cava")) return "Sparkling";
  if (s.includes("rose") || s.includes("blush")) return "Rosé";
  if (s.includes("fortif") || s.includes("port") || s.includes("sherry")) return "Fortified";
  if (s.includes("dessert") || s.includes("sweet")) return "Dessert";
  if (s.includes("red")) return "Red";
  if (s.includes("white")) return "White";
  return null;
}
// The same, as the short key the page uses: red, white, rose …
function styleKey(style) {
  return { Red: "red", White: "white", "Rosé": "rose" }[style] || null;
}

// A box on a photo, as fractions (0–1) of the photo's width and height
function cleanLocation(loc, photoCount) {
  if (!loc || typeof loc !== "object") return null;
  const photo = parseInt(loc.photo, 10);
  if (!(photo >= 1 && photo <= photoCount)) return null;
  const f = (v) => { const n = typeof v === "number" ? v : parseFloat(v); return Number.isFinite(n) ? n : null; };
  let x = f(loc.x), y = f(loc.y), w = f(loc.w), h = f(loc.h);
  if (x === null || y === null || w === null || h === null) return null;
  // Some answers use percentages (0–100) instead of fractions
  if (Math.max(x, y, w, h) > 1.5) { x /= 100; y /= 100; w /= 100; h /= 100; }
  x = Math.min(Math.max(x, 0), 0.98); y = Math.min(Math.max(y, 0), 0.98);
  w = Math.min(Math.max(w, 0.01), 1 - x); h = Math.min(Math.max(h, 0.01), 1 - y);
  const r = (n) => Math.round(n * 1000) / 1000;
  return { photo, x: r(x), y: r(y), w: r(w), h: r(h) };
}

function cleanResult(raw, photoCount, want, mode, budget, loyaltyCard, taste) {
  const overview = parseInt(raw.overview_photo, 10);
  const out = {
    shop: str(raw.shop, 60), summary: str(raw.summary, 400),
    overview_photo: overview >= 1 && overview <= photoCount ? overview : 1,
    wines: [], picks: [], poor_value: []
  };
  const ids = new Set();
  (Array.isArray(raw.wines) ? raw.wines : []).slice(0, 80).forEach((w, i) => {
    if (!w || typeof w !== "object") return;
    let id = str(w.id, 20) || "w" + (i + 1);
    while (ids.has(id)) id = id + "x";
    ids.add(id);
    const conf = ["high", "medium", "low"].includes(String(w.confidence).toLowerCase())
      ? String(w.confidence).toLowerCase() : "medium";
    const vintage = parseInt(w.vintage, 10);
    const shelf = parseInt(w.shelf, 10);
    const photos = (Array.isArray(w.photos) ? w.photos : [])
      .map((p) => parseInt(p, 10))
      .filter((p) => p >= 1 && p <= photoCount);
    let price = num(w.price), loyalty = num(w.loyalty_price);
    if (!price && loyalty) { price = loyalty; loyalty = null; }        // only one price seen
    if (loyalty && price && loyalty >= price) loyalty = null;            // not actually a discount
    const score = parseInt(w.value_score, 10);
    const quality = parseInt(w.quality_score, 10);
    // Where the wine is: one box per photo it appears in. (Older answers
    // gave a single "location", so that is accepted too.)
    const rawLocs = Array.isArray(w.locations) ? w.locations : (w.location ? [w.location] : []);
    const locations = [];
    rawLocs.forEach((l) => {
      const c = cleanLocation(l, photoCount);
      if (c && !locations.some((x) => x.photo === c.photo)) locations.push(c);
    });
    locations.sort((a, b) => a.photo - b.photo);
    out.wines.push({
      id,
      name: str(w.name, 120) || "Unnamed wine",
      producer: str(w.producer, 80),
      grape: str(w.grape, 80),
      country: str(w.country, 40),
      region: str(w.region, 80),
      style: cleanStyle(w.style),
      vintage: vintage >= 1900 && vintage <= 2100 ? vintage : null,
      shelf: shelf >= 1 && shelf <= 20 ? shelf : null,
      price,
      loyalty_price: loyalty,
      photos: [...new Set(photos)].sort((a, b) => a - b),
      confidence: conf,
      quality_score: quality >= 1 && quality <= 10 ? quality : null,
      value_score: price && score >= 1 && score <= 10 ? score : null,
      locations,
      // Kept for older pages: the box on the overview photo, or the first one
      location: locations.find((l) => l.photo === out.overview_photo) || locations[0] || null,
      note: str(w.note, 200)
    });
  });
  // Wines this person scored low in their journal are never picked
  markDisliked(out, taste);
  const known = new Set(out.wines.map((w) => w.id));
  const used = new Set();
  // Keep only known wines, each wine once (and never both a pick and poor value)
  // If only one colour was wanted, never let a wine of another colour
  // through as a pick or poor-value wine (a safety net in case the AI
  // forgets). Wines with no style are kept: the AI was told not to pick
  // a wine unless it was sure of its colour.
  const byId = new Map(out.wines.map((w) => [w.id, w]));
  const wrongColour = (id) => want && byId.get(id).style && styleKey(byId.get(id).style) !== want;
  // The price this person would pay
  const payPrice = (w) => (loyaltyCard && w.loyalty_price) || w.price;
  // On a budget, a pick must be within it (a safety net, as above)
  const overBudget = (id) => mode === "budget" && budget && !(payPrice(byId.get(id)) <= budget);
  // Quality floor: picks must score at least QUALITY_FLOOR for quality,
  // unless no wine that could be picked (right colour, readable price,
  // within budget) reaches it, in which case there is no floor.
  const couldPick = out.wines.filter((w) => w.price && !wrongColour(w.id) && !overBudget(w.id) && !w.disliked);
  const floorOn = couldPick.some((w) => w.quality_score >= QUALITY_FLOOR);
  const belowFloor = (id) => floorOn && !(byId.get(id).quality_score >= QUALITY_FLOOR);
  const cleanList = (list, max, isPicks) => {
    const outList = [];
    for (const p of (Array.isArray(list) ? list : [])) {
      if (outList.length >= max) break;
      const id = p && String(p.wine_id);
      if (!id || !known.has(id) || used.has(id) || wrongColour(id)) continue;
      if (isPicks && (overBudget(id) || belowFloor(id) || byId.get(id).disliked)) continue;
      used.add(id);
      outList.push({ wine_id: id, reason: str(p.reason, 400) || "" });
    }
    return outList;
  };
  out.picks = cleanList(raw.picks, 3, true);
  out.poor_value = cleanList(raw.poor_value, 3, false);
  return out;
}

/* ── Read the JSON in the AI's answer ───────────────────────────
   Takes everything from the first "{" to the last "}". If that will
   not parse, it tries once more after removing trailing commas
   (e.g. [1, 2,]), a small slip the AI sometimes makes. Returns null
   if the answer still cannot be read. */

function readJson(text) {
  const cleaned = String(text || "").replace(/```json\s*/gi, "").replace(/```\s*/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  const candidate = cleaned.slice(start, end + 1);
  try { return JSON.parse(candidate); } catch (_) {}
  try { return JSON.parse(candidate.replace(/,\s*([}\]])/g, "$1")); } catch (_) {}
  return null;
}

/* ── Score memory (sql/run-in-order/6-wine-scores.sql) ───────────
   The AI judges each wine's quality afresh on every scan, so the same
   wine could score 6 one day and 8 the next, and the picks wobbled.
   After a scan, each wine is looked up in wine_scores. A wine seen at
   least MEMORY_MIN_SEEN times before (or locked by an admin) gets its
   settled score instead, and its value score moves by the same amount.
   If that changes the picks, the new ones go back with no reason and
   pending: true; the page then fetches just those reasons from /reasons
   (text only, a fraction of a cent). The AI's own scores are saved
   afterwards, so the settled scores keep learning. No extra AI cost on
   the scan itself, and if Supabase can't be reached the scan is
   returned exactly as the AI gave it. */

const MEMORY_MIN_SEEN = 2;

// The same wine gives the same key from scan to scan: its style, then
// the words of its producer and name, lower case, sorted, without years.
function scoreKey(w) {
  const words = `${w.producer || ""} ${w.name || ""}`.toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").split(" ")
    .filter((t) => t.length > 1 && !/^(19|20)\d\d$/.test(t));
  if (!words.length) return null;
  const style = styleKey(w.style) || (w.style ? w.style.toLowerCase() : "any");
  return (style + ":" + [...new Set(words)].sort().join(" ")).slice(0, 200);
}

// The best few wines from the scores (the same rules as localPicks in shelf.html)
function picksByScores(result, mode, budget, want, loyaltyCard) {
  const pay = (w) => (loyaltyCard && w.loyalty_price) || w.price;
  const poor = new Set(result.poor_value.map((p) => p.wine_id));
  let c = result.wines.filter((w) => pay(w) && !poor.has(w.id) && !w.disliked
    && (!want || styleKey(w.style) === want)
    && (mode !== "budget" || !budget || pay(w) <= budget));
  if (c.some((w) => (w.quality_score || 0) >= QUALITY_FLOOR)) c = c.filter((w) => (w.quality_score || 0) >= QUALITY_FLOOR);
  const q = (w) => w.quality_score || 0, v = (w) => w.value_score || 0, low = (w) => (w.confidence === "low" ? 1 : 0);
  c.sort((a, b) => low(a) - low(b)
    || (mode === "treat" ? (q(b) - q(a) || v(b) - v(a)) : (v(b) - v(a) || q(b) - q(a)))
    || pay(a) - pay(b));
  return c.slice(0, 3).map((w) => w.id);
}

// Swap in settled scores and re-pick if needed. Returns the rows to save (the AI's own scores).
async function applyScoreMemory(env, result, mode, budget, want, loyaltyCard) {
  const seen = new Set();
  const toSave = [];
  const entries = result.wines.map((w) => {
    const key = scoreKey(w);
    if (key && w.quality_score != null && !seen.has(key)) {
      seen.add(key);
      toSave.push({ key, name: w.name, producer: w.producer, style: w.style, quality_score: w.quality_score });
    }
    return { w, key };
  });
  const keys = [...new Set(entries.map((e) => e.key).filter(Boolean))];
  if (!keys.length) return toSave;

  let changed = false;
  try {
    const list = keys.map((k) => '"' + k + '"').join(",");
    const rows = await sbService(env, "/wine_scores?select=key,quality_score,times_seen,locked&key=in.(" + encodeURIComponent(list) + ")", "GET");
    const byKey = new Map((Array.isArray(rows) ? rows : []).map((r) => [r.key, r]));
    entries.forEach(({ w, key }) => {
      const row = key && byKey.get(key);
      if (!row || !(row.locked || row.times_seen >= MEMORY_MIN_SEEN)) return;
      const settled = Math.round(Number(row.quality_score));
      if (!(settled >= 1 && settled <= 10) || settled === w.quality_score) return;
      if (w.quality_score != null && w.value_score != null) {
        w.value_score = Math.max(1, Math.min(10, w.value_score + (settled - w.quality_score)));
      }
      w.quality_score = settled;
      w.score_from_memory = true;
      changed = true;
    });
  } catch (e) {
    console.warn("score memory: lookup skipped:", e.message);
    return toSave;
  }

  if (changed) {
    const next = picksByScores(result, mode, budget, want, loyaltyCard);
    if (next.length) {
      const reasonOf = new Map(result.picks.map((p) => [p.wine_id, p.reason]));
      result.picks = next.map((id) => reasonOf.get(id)
        ? { wine_id: id, reason: reasonOf.get(id) }
        : { wine_id: id, reason: "", pending: true });
      const pickIds = new Set(next);
      result.poor_value = result.poor_value.filter((p) => !pickIds.has(p.wine_id));
    }
  }
  return toSave;
}

/* ── Picks log (sql/run-in-order/7-shelf-picks.sql) ─────────────
   After each successful scan, one small row goes into shelf_picks: the
   shop, what was asked for, and the top 3 picks with their prices,
   scores and reasons. No photos and nothing about the person; the row
   is linked only to the scan's api_usage record. Saved after the reply
   has gone back (ctx.waitUntil), so it adds no waiting, and any problem
   (for example the table not created yet) is only logged. */

function picksRecord(result, scanId) {
  const byId = new Map(result.wines.map((w) => [w.id, w]));
  const picks = [];
  result.picks.forEach((p) => {
    const w = byId.get(p.wine_id);
    if (!w || picks.length >= 3) return;
    picks.push({
      rank: picks.length + 1,
      key: scoreKey(w),
      name: w.name, producer: w.producer, style: w.style, grape: w.grape,
      region: w.region, country: w.country, vintage: w.vintage,
      price: w.price, loyalty_price: w.loyalty_price,
      quality_score: w.quality_score, value_score: w.value_score,
      confidence: w.confidence, from_memory: !!w.score_from_memory,
      note: w.note,
      // Empty when the reason is still being written (pending): see applyScoreMemory
      reason: p.reason || null
    });
  });
  return {
    scan_id: scanId,
    shop: result.shop || null,
    shop_guessed: !!result.shop_guessed,
    mode: result.mode,
    want: result.want,
    budget: result.budget,
    loyalty_card: !!result.loyalty_card,
    taste_used: !!result.taste_used,
    wine_count: Math.min(result.wines.length, 32767),
    priced_count: Math.min(result.wines.filter((w) => w.price).length, 32767),
    summary: result.summary,
    picks
  };
}

function savePicks(env, ctx, result, scanId) {
  // Only when usage tracking is on (the row hangs off the scan's record) and there is something to keep
  if (!scanId || !(env && env.SUPABASE_SERVICE_KEY) || !result.wines.length) return;
  const p = sbService(env, "/shelf_picks?on_conflict=scan_id", "POST", picksRecord(result, scanId),
    "return=minimal,resolution=ignore-duplicates")
    .catch((e) => console.warn("picks log: not saved (run 7-shelf-picks.sql?):", e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
}

/* ── The scan itself ─────────────────────────────────────────── */

async function handleScan(request, env, ctx) {
  const apiKey = env && env.ANTHROPIC_API_KEY;
  if (!apiKey) return reply(request, 500, { error: "NO_KEY_IN_WORKER" });

  const caller = await checkCaller(request);
  if (caller.error) return reply(request, caller.status, { error: caller.error });
  // The person's taste from their journal, read while the photos are checked
  const tastePromise = loadTaste(request, caller.user.id);

  let body;
  try { body = await request.json(); }
  catch { return reply(request, 400, { error: "BAD_REQUEST" }); }

  const photos = Array.isArray(body.photos) ? body.photos : [];
  if (!photos.length) return reply(request, 400, { error: "NO_PHOTOS" });
  if (photos.length > MAX_PHOTOS) return reply(request, 400, { error: "TOO_MANY_PHOTOS" });

  const content = [];
  for (let i = 0; i < photos.length; i++) {
    let b64 = String(photos[i] || "");
    let mediaType = "image/jpeg";
    const m = b64.match(/^data:(image\/(?:jpeg|png|webp));base64,/);
    if (m) { mediaType = m[1]; b64 = b64.slice(m[0].length); }
    if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return reply(request, 400, { error: "BAD_PHOTO" });
    if (base64Bytes(b64) > MAX_PHOTO_BYTES) return reply(request, 413, { error: "PHOTO_TOO_BIG" });
    content.push({ type: "text", text: "Photo " + (i + 1) + ":" });
    content.push({ type: "image", source: { type: "base64", media_type: mediaType, data: b64 } });
  }
  const shop = str(body.shop, 60);
  // Which colour the person is after: "red", "white", "rose", or null for any
  const want = WANT_WORDS[body.want] ? body.want : null;
  // What kind of pick: best value (default), best under a budget, or a treat
  let mode = MODES.includes(body.mode) ? body.mode : "value";
  const budgetNum = Number(body.budget);
  const budget = mode === "budget" && budgetNum >= 3 && budgetNum <= 500 ? Math.round(budgetNum * 100) / 100 : null;
  if (mode === "budget" && !budget) mode = "value";   // no sensible budget given
  const taste = await tastePromise;
  content.push({ type: "text", text: buildPrompt(photos.length, body.loyaltyCard === true, shop, want, mode, budget, taste) });

  // Within this person's monthly shelf-scan limit?
  const claim = await claimUsage(env, caller.user.id, "shelf", request);
  // trial: a visitor on the free trial; reason "trial_busy" = the daily cap for all trial visitors was hit
  if (!claim.allowed) return reply(request, 429, { error: "USAGE_LIMIT", used: claim.used, limit: claim.limit, resets_at: claim.resets_at, trial: !!claim.trial, reason: claim.reason || "limit" });
  // summary = what the admin Activity tab shows: what was found, or why the scan failed
  const record = (d, ok, summary) => {
    if (summary && claim.note) claim.note.summary = summary;
    const p = finishUsage(env, claim, d, ok); if (ctx && ctx.waitUntil) ctx.waitUntil(p); return p;
  };

  let res;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01", "anthropic-beta": "server-side-fallback-2026-07-01" },
      // Sonnet 5.5 thinks before answering and that thinking shares max_tokens,
      // so allow plenty of room. "medium" effort (was "high") makes scans
      // noticeably quicker; if quality scores or picks get worse, set it back.
      // If the AI declines a request, "fallbacks" lets the API retry it on another model.
      body: JSON.stringify({ model: MODEL, max_tokens: MAX_TOKENS, output_config: { effort: "medium" }, fallbacks: "default", messages: [{ role: "user", content }] })
    });
  } catch (e) {
    record(null, false, "AI unreachable");
    return reply(request, 502, { error: "AI_UNREACHABLE" });
  }
  if (!res.ok) {
    record(null, false, "AI error " + res.status);
    const err = await res.json().catch(() => ({}));
    console.error("shelf scan: Anthropic error", res.status, JSON.stringify(err));
    if (res.status === 401) return reply(request, 500, { error: "INVALID_KEY" });
    if (res.status === 429 || res.status === 529) return reply(request, 429, { error: "BUSY" });
    return reply(request, 502, { error: "AI_ERROR", detail: (err.error && err.error.message) || ("status " + res.status) });
  }

  const data = await res.json();
  const stop = data.stop_reason;
  const outTokens = (data.usage && data.usage.output_tokens) || 0;

  // The AI ran out of room before finishing, so the answer is cut off mid-way.
  if (stop === "max_tokens") {
    record(data, false, "Answer cut off (" + photos.length + (photos.length === 1 ? " photo)" : " photos)"));
    console.error("shelf scan: answer cut off at max_tokens", { photos: photos.length, outTokens });
    return reply(request, 422, { error: "ANSWER_TOO_LONG" });
  }
  // The AI declined to answer (very rare for shelf photos).
  if (stop === "refusal") {
    record(data, false, "AI declined");
    console.error("shelf scan: AI declined", { photos: photos.length });
    return reply(request, 422, { error: "AI_DECLINED" });
  }

  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  const parsed = readJson(text);
  if (!parsed) {
    record(data, false, "Couldn't read the AI's answer");
    // Log the start AND the end, so the Cloudflare logs show where it went wrong
    console.error("shelf scan: could not read AI answer", { stop, outTokens, length: text.length, start: text.slice(0, 300), end: text.slice(-300) });
    return reply(request, 422, { error: "UNREADABLE_ANSWER" });
  }

  let result;
  try {
    result = cleanResult(parsed, photos.length, want, mode, budget, body.loyaltyCard === true, taste);
  } catch (e) {
    record(data, false, "Couldn't tidy the AI's answer");
    throw e;
  }
  // Settled scores from earlier scans (never stops a scan: any problem is skipped)
  try {
    const toSave = await applyScoreMemory(env, result, mode, budget, want, body.loyaltyCard === true);
    if (toSave.length) {
      const save = sbService(env, "/rpc/record_wine_scores", "POST", { p_rows: toSave, p_shop: shop || result.shop || null })
        .catch((e) => console.warn("score memory: save skipped:", e.message));
      if (ctx && ctx.waitUntil) ctx.waitUntil(save);
    }
  } catch (e) {
    console.warn("score memory: skipped:", e.message);
  }
  record(data, true, shelfScanSummary({ ...result, shop: shop || result.shop }));
  result.photo_count = photos.length;
  result.loyalty_card = body.loyaltyCard === true;
  // If the person chose the shop, always show their choice. Otherwise mark the AI's answer as a guess.
  if (shop) { result.shop = shop; result.shop_guessed = false; }
  else { result.shop_guessed = !!result.shop; }
  result.want = want;
  result.mode = mode;
  result.budget = budget;
  result.scanned_at = new Date().toISOString();
  // The picks took the person's journal into account (the page says so)
  result.taste_used = !!taste;
  // So the page can let the person rate this scan (rate_scan in supabase-scan-feedback.sql).
  // null when usage tracking isn't set up; the page then just doesn't ask.
  result.scan_id = claim.id || null;
  // Keep the top 3 picks for the picks log (after the reply, never blocks it)
  savePicks(env, ctx, result, result.scan_id);
  return reply(request, 200, result);
}

/* ── New reasons when the person changes what they want ─────────
   After a scan, the page can re-pick from the wines it already has
   (e.g. switch from best value to a treat) without a new scan. The
   page chooses the new picks itself from the scores; this only writes
   the short "why" for each one. It sends the wine details as text, no
   photos, so it is quick and cheap. It does NOT count towards the
   monthly shelf-scan limit, but each call is recorded in api_usage as
   "shelf_reasons", and there is a simple hourly cap per person. */

const REASONS_MODEL = "claude-sonnet-5-5";
const REASONS_PER_HOUR = 40;

// How many re-pick calls this person has made in the last hour (0 if it can't be checked)
async function recentReasonCalls(env, userId) {
  try {
    const since = new Date(Date.now() - 3600 * 1000).toISOString();
    const rows = await sbService(env, "/api_usage?select=id&feature=eq.shelf_reasons&user_id=eq." + encodeURIComponent(userId) +
      "&created_at=gte." + encodeURIComponent(since), "GET");
    return Array.isArray(rows) ? rows.length : 0;
  } catch (e) {
    return 0;
  }
}

// Record one re-pick call (cost tracking only: never blocks anything)
async function recordReasons(env, userId, data, ok) {
  try {
    const row = await sbService(env, "/api_usage", "POST", { user_id: userId, feature: "shelf_reasons" });
    const id = Array.isArray(row) && row[0] && row[0].id;
    if (id) await finishUsage(env, { id }, data, ok);
  } catch (e) {
    console.error("recordReasons: could not record usage:", e.message);
  }
}

function buildReasonsPrompt(wines, mode, budget, want, hasLoyaltyCard, shop, taste) {
  const w = WANT_WORDS[want];
  const what = mode === "treat"
    ? "a treat: the best wine on the shelf for a special occasion. Each reason should say what makes the wine special. Price matters only a little."
    : mode === "budget"
    ? `the best value wine within a budget of £${budget} a bottle. Each reason should say why the wine is good for the money, not just that it is cheap.`
    : "the best value wine: the most quality for the money (not just the cheapest). Each reason should say why the wine is good for the money, not just that it is cheap.";
  const list = wines.map((x) => JSON.stringify(x)).join("\n");
  return `A wine lover in a UK shop${shop ? " (" + shop + ")" : ""} scanned a shelf. These wines have been picked for them, best first. They want ${what}${w ? ` They only want a ${w} wine today.` : ""}
They ${hasLoyaltyCard ? "have" : "do not have"} a loyalty card, so the price they pay is the ${hasLoyaltyCard ? "loyalty price where there is one, otherwise the normal price" : "normal price"}.

The picks (quality_score and value_score are out of 10; "confidence" is how sure the price reading is):
${list}

For EACH pick, write a short reason: 1 or 2 plain sentences, British English, no hype. Base it on what you know about the wine, its producer, region and grape. If you are not familiar with a wine, say so honestly rather than inventing facts. If its confidence is "low" or it has a note, say the price is worth double-checking.${taste ? `
They keep a tasting journal. What it shows about their taste:
${taste.text}
If a pick suits their taste (a grape, region or style they score highly, or a wine like ones they loved), say so briefly, for example "you score Ribera del Duero highly". Only say they have had a wine if it is listed above.` : ""}
"loyalty_price" is a price only for loyalty-card holders: call it by the scheme's name (for example "the Clubcard price")${shop && /aldi/i.test(shop) ? ", or \"the offer price\" here, because Aldi has no loyalty card" : ""}. If a note mentions an offer (for example "25% off"), call that price "the offer price". Never call an offer price a loyalty price.

Return ONLY a valid JSON object, no markdown fences, in this shape:
{"reasons":[{"id":"w1","reason":"..."}]}`;
}

async function handleReasons(request, env, ctx) {
  const apiKey = env && env.ANTHROPIC_API_KEY;
  if (!apiKey) return reply(request, 500, { error: "NO_KEY_IN_WORKER" });

  const caller = await checkCaller(request);
  if (caller.error) return reply(request, caller.status, { error: caller.error });

  let body;
  try { body = await request.json(); }
  catch { return reply(request, 400, { error: "BAD_REQUEST" }); }

  const mode = MODES.includes(body.mode) ? body.mode : "value";
  const budgetNum = Number(body.budget);
  const budget = mode === "budget" && budgetNum >= 3 && budgetNum <= 500 ? Math.round(budgetNum * 100) / 100 : null;
  if (mode === "budget" && !budget) return reply(request, 400, { error: "BAD_BUDGET" });
  const want = WANT_WORDS[body.want] ? body.want : null;
  const shop = str(body.shop, 60);
  const loyaltyCard = body.loyaltyCard === true;

  // Only the few picked wines, and only the details the reasons need
  const wines = (Array.isArray(body.wines) ? body.wines : []).slice(0, 3).map((w) => w && typeof w === "object" ? {
    id: str(w.id, 20), name: str(w.name, 120), producer: str(w.producer, 80), grape: str(w.grape, 80),
    region: str(w.region, 80), country: str(w.country, 40), style: cleanStyle(w.style),
    vintage: parseInt(w.vintage, 10) >= 1900 && parseInt(w.vintage, 10) <= 2100 ? parseInt(w.vintage, 10) : null,
    price: num(w.price), loyalty_price: num(w.loyalty_price),
    quality_score: parseInt(w.quality_score, 10) || null, value_score: parseInt(w.value_score, 10) || null,
    confidence: ["high", "medium", "low"].includes(w.confidence) ? w.confidence : "medium",
    note: str(w.note, 200)
  } : null).filter((w) => w && w.id && w.name);
  if (!wines.length) return reply(request, 400, { error: "NO_WINES" });

  const [recent, taste] = await Promise.all([recentReasonCalls(env, caller.user.id), loadTaste(request, caller.user.id)]);
  if (recent >= REASONS_PER_HOUR) return reply(request, 429, { error: "TOO_MANY_REPICKS" });

  let res;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01", "anthropic-beta": "server-side-fallback-2026-07-01" },
      // A short writing job, so low effort keeps it to a few seconds
      body: JSON.stringify({ model: REASONS_MODEL, max_tokens: 4000, output_config: { effort: "low" }, fallbacks: "default",
        messages: [{ role: "user", content: buildReasonsPrompt(wines, mode, budget, want, loyaltyCard, shop, taste) }] })
    });
  } catch (e) {
    return reply(request, 502, { error: "AI_UNREACHABLE" });
  }
  const record = (d, ok) => { const p = recordReasons(env, caller.user.id, d, ok); if (ctx && ctx.waitUntil) ctx.waitUntil(p); };
  if (!res.ok) {
    record(null, false);
    const err = await res.json().catch(() => ({}));
    console.error("shelf reasons: Anthropic error", res.status, JSON.stringify(err));
    if (res.status === 429 || res.status === 529) return reply(request, 429, { error: "BUSY" });
    return reply(request, 502, { error: "AI_ERROR" });
  }
  const data = await res.json();
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  const parsed = data.stop_reason === "end_turn" ? readJson(text) : null;
  if (!parsed || !Array.isArray(parsed.reasons)) {
    record(data, false);
    console.error("shelf reasons: could not read AI answer", { stop: data.stop_reason, start: text.slice(0, 300) });
    return reply(request, 422, { error: "UNREADABLE_ANSWER" });
  }
  record(data, true);
  const ids = new Set(wines.map((w) => w.id));
  const reasons = {};
  parsed.reasons.forEach((r) => {
    const id = r && str(r.id, 20);
    if (id && ids.has(id) && !reasons[id]) reasons[id] = str(r.reason, 400) || "";
  });
  return reply(request, 200, { reasons });
}

/* ── Entry point ─────────────────────────────────────────────── */

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
    if (!originAllowed(request)) return reply(request, 403, { error: "ORIGIN_NOT_ALLOWED" });

    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    if (request.method === "GET" && (path === "/health" || path === "/")) {
      return reply(request, 200, { ok: true, service: "shelf-scanner", admin_only: ADMIN_ONLY, key_set: !!(env && env.ANTHROPIC_API_KEY), usage_tracking: !!(env && env.SUPABASE_SERVICE_KEY) });
    }
    if (request.method === "POST" && path === "/scan") {
      try { return await handleScan(request, env, ctx); }
      catch (e) {
        console.error("shelf scan: unexpected error", e && e.stack || e);
        return reply(request, 500, { error: "UNEXPECTED" });
      }
    }
    if (request.method === "POST" && path === "/reasons") {
      try { return await handleReasons(request, env, ctx); }
      catch (e) {
        console.error("shelf reasons: unexpected error", e && e.stack || e);
        return reply(request, 500, { error: "UNEXPECTED" });
      }
    }
    return reply(request, 404, { error: "NOT_FOUND" });
  }
};