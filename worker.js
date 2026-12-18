var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker.js
var __defProp2 = Object.defineProperty;
var __name2 = /* @__PURE__ */ __name((target, value) => __defProp2(target, "name", { value, configurable: true }), "__name");
var ANTHROPIC_API_KEY = "";
var RESEND_API_KEY = "";
var EMAIL_FROM = "Welds Wine Wisdoms <hello@weldswine.co.uk>";
var APP_NAME = "Welds Wine Wisdoms";
var APP_URL = "https://weldswine.co.uk";
var SUPABASE_URL = "https://phcnswuwrqarikzjvfqd.supabase.co";
var VAPID_SUBJECT = "mailto:james_weld@yahoo.com";
function b64u_decode(str) {
  const pad = "=".repeat((4 - str.length % 4) % 4);
  const b64 = (str + pad).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
__name(b64u_decode, "b64u_decode");
function b64u_encode(buf) {
  let str = "";
  new Uint8Array(buf).forEach((b) => str += String.fromCharCode(b));
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}
__name(b64u_encode, "b64u_encode");
function concat_bufs(...arrays) {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}
__name(concat_bufs, "concat_bufs");
async function vapid_jwt(env, endpoint) {
  const pub = env.VAPID_PUBLIC_KEY;
  const priv = env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) throw new Error("VAPID keys not configured in Worker secrets");
  const { origin } = new URL(endpoint);
  const header = b64u_encode(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64u_encode(new TextEncoder().encode(JSON.stringify({
    aud: origin,
    exp: Math.floor(Date.now() / 1e3) + 43200,
    // 12 hours
    sub: VAPID_SUBJECT
  })));
  const pubBytes = b64u_decode(pub);
  const x = b64u_encode(pubBytes.slice(1, 33));
  const y = b64u_encode(pubBytes.slice(33, 65));
  const sigKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", d: priv, x, y, key_ops: ["sign"] },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const sigData = new TextEncoder().encode(`${header}.${payload}`);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, sigKey, sigData);
  return `${header}.${payload}.${b64u_encode(sig)}`;
}
__name(vapid_jwt, "vapid_jwt");
async function encrypt_push(subscription, body) {
  const enc = new TextEncoder();
  const p256dh = b64u_decode(subscription.keys.p256dh);
  const auth = b64u_decode(subscription.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPub = await crypto.subtle.importKey(
    "raw",
    p256dh,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const secret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaPub }, eph.privateKey, 256)
  );
  const ephPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const keyInfo = concat_bufs(enc.encode("WebPush: info\0"), p256dh, ephPub);
  const secretKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const ikm = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: auth, info: keyInfo },
    secretKey,
    256
  ));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ikmKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const cek = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: enc.encode("Content-Encoding: aes128gcm\0") },
    ikmKey,
    128
  ));
  const nonce = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: enc.encode("Content-Encoding: nonce\0") },
    ikmKey,
    96
  ));
  const cekKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const plaintext = concat_bufs(enc.encode(typeof body === "string" ? body : JSON.stringify(body)), new Uint8Array([2]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, cekKey, plaintext));
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  return concat_bufs(salt, rs, new Uint8Array([ephPub.length]), ephPub, ciphertext);
}
__name(encrypt_push, "encrypt_push");
async function send_push(env, subscription, payload) {
  const endpoint = subscription.endpoint;
  let jwt, body;
  try {
    jwt = await vapid_jwt(env, endpoint);
    body = await encrypt_push(subscription, payload);
  } catch (e) {
    console.error("push crypto failed:", e.message);
    return { status: 500, expired: false };
  }
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${jwt},k=${env.VAPID_PUBLIC_KEY}`,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      TTL: "86400"
    },
    body
  });
  return { status: res.status, expired: res.status === 410 || res.status === 404 };
}
__name(send_push, "send_push");
// Only our own web pages may call the worker's POST routes.
// The origin must match EXACTLY: "https://weldswine.co.uk.example.com" used to
// pass because only the start was checked, and a request with no origin at all
// (a script, not a browser) was let straight through. Browsers always send an
// origin on these POST requests, so the real app is not affected.
function origin_ok(request) {
  const origin = request.headers.get("Origin") || "";
  if (!origin) return false;
  const allowedOrigins = [
    "https://weldswine.co.uk",
    "https://www.weldswine.co.uk",
    "https://james-weld.github.io"
  ];
  if (allowedOrigins.includes(origin)) return true;
  // Local testing on your own computer, any port (e.g. http://localhost:8080)
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin);
}
__name(origin_ok, "origin_ok");
async function gather_subs(env, cellar_id, exclude_endpoint) {
  const [subRows, memberRows] = await Promise.all([
    sb_fetch(env, "/push_subscriptions?cellar_id=eq." + cellar_id + "&select=subscription", { prefer: "return=representation" }),
    sb_fetch(env, "/cellar_members?cellar_id=eq." + cellar_id + "&select=user_id", { prefer: "return=representation" })
  ]);
  const memberIds = (memberRows || []).map((r) => r.user_id);
  let nullCellarRows = [];
  if (memberIds.length) {
    nullCellarRows = await sb_fetch(
      env,
      "/push_subscriptions?cellar_id=is.null&user_id=in.(" + memberIds.join(",") + ")&select=subscription",
      { prefer: "return=representation" }
    ) || [];
  }
  const seen = /* @__PURE__ */ new Set();
  const subscriptions = [];
  for (const row of [...subRows || [], ...nullCellarRows]) {
    const s = row.subscription;
    if (!s || !s.endpoint || seen.has(s.endpoint)) continue;
    if (exclude_endpoint && s.endpoint === exclude_endpoint) continue;
    seen.add(s.endpoint);
    subscriptions.push(s);
  }
  return subscriptions;
}
__name(gather_subs, "gather_subs");
async function dispatch_pushes(env, subscriptions, payload) {
  let sent = 0;
  for (const sub of subscriptions) {
    const result = await send_push(env, sub, payload);
    if (result.expired) {
      console.warn("push subscription expired:", sub.endpoint.slice(-20));
      await sb_fetch(env, "/push_subscriptions?endpoint=eq." + encodeURIComponent(sub.endpoint), { method: "DELETE" }).catch(() => {
      });
    } else if (result.status >= 200 && result.status < 300) {
      sent++;
    } else {
      console.warn("push send failed: status", result.status);
    }
  }
  return sent;
}
__name(dispatch_pushes, "dispatch_pushes");
function comment_notification({ wine_id, wine_name, winery, grape, style, rating, comment_body, author_name }) {
  const wineLine = [winery, wine_name].filter(Boolean).join(" \xB7 ") || "a wine";
  const author = author_name || "Someone";
  const isSB = /sauvignon\s*blanc/i.test([grape, style, wine_name].filter(Boolean).join(" "));
  const isIncident = /^\u2623/.test(comment_body || "");
  let title;
  if (isIncident || isSB) {
    title = "\u2623\uFE0F Incident report on the Sauvignon Blanc";
  } else if (rating != null && rating >= 9) {
    title = "\u{1F525} Verdict in on a landmark wine";
  } else if (rating != null && rating > 0 && rating <= 3) {
    title = "\u{1F5E3} Someone's defending the undrinkable";
  } else {
    const pool = [
      "\u{1F4AC} Cellar chatter",
      "\u{1F5E3} " + author + " has opinions",
      "\u{1F377} Tasting notes incoming",
      "\u{1F4DC} A verdict has been filed"
    ];
    title = pool[Math.floor(Math.random() * pool.length)];
  }
  const quote = (comment_body || "").slice(0, 120);
  const body = quote ? author + " on " + wineLine + ": \u201C" + quote + "\u201D" : author + " commented on " + wineLine;
  return { title, body };
}
__name(comment_notification, "comment_notification");
// ── Wine photos: real photos of the producer's estate or the wine region ──
// Order of preference:
//   1. A photo of the producer's own vineyard or winery (Wikimedia Commons)
//   2. The main photo from the region's Wikipedia article
//   3. A Wikimedia Commons search for "[region] vineyard"
// Every result (including "nothing found") is saved in the region_photos table,
// so each producer and each region is only looked up once.

const WIKI_USER_AGENT = "WeldsWineWisdoms/1.0 (https://weldswine.co.uk)";

// Words in a file name that mean the picture is not a landscape
const NOT_A_LANDSCAPE = ["bottle", "label", "logo", "glass", "map", "cork", "barrel-head", "shop", "store", "menu",
  "supermarket", "hypermarket", "retail", "car park", "carpark", "car-park", "petrol", "filling station",
  "industrial", "trading estate", "business park", "shopping centre", "high street", "checkout", "aisle"];

// Supermarkets and wine shops. Their own-label wines are made by someone else,
// so we never search for a "producer photo" under these names (it would find the shop).
const RETAILERS = ["asda", "tesco", "sainsbury", "sainsburys", "morrisons", "waitrose", "marks and spencer",
  "marks & spencer", "m&s", "m & s", "aldi", "lidl", "co-op", "coop", "co op", "iceland", "ocado",
  "majestic", "laithwaites", "the wine society", "wine society", "naked wines", "virgin wines",
  "costco", "booths", "spar", "nisa", "budgens", "londis", "amazon", "oddbins", "averys", "lea & sandeman",
  "walmart", "kroger", "trader joe", "whole foods", "carrefour", "auchan", "leclerc", "intermarche",
  "woolworths", "coles", "dan murphy", "bws", "liquorland", "first choice liquor"];

// True if a name is (or starts with / contains) a supermarket or wine-shop name,
// e.g. "Asda", "ASDA Extra Special", "Tesco Finest", "Sainsbury's Taste the Difference"
function isRetailer(name) {
  const n = " " + simplify(name).replace(/[’']/g, "").replace(/[^a-z0-9&]+/g, " ").trim() + " ";
  if (!n.trim()) return false;
  return RETAILERS.some((r) => {
    const rr = " " + simplify(r).replace(/[’']/g, "").replace(/[^a-z0-9&]+/g, " ").trim() + " ";
    return n.includes(rr);
  });
}

// Words that show a producer photo is of the vineyard or winery itself
const ESTATE_WORDS = ["vineyard", "vines", "winery", "estate", "cellar", "domaine", "chateau", "château", "bodega", "weingut", "cantina", "tenuta", "quinta"];

function plainText(v) {
  return String(v || "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}

function simplify(v) {
  // Lower case, accents removed, so "Château" matches "chateau"
  return String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

// Turn one Commons image record into our photo object, or null if unsuitable
function photoFromImageInfo(page, { mustInclude = [], mustIncludeOneOf = [] } = {}) {
  const info = page && page.imageinfo && page.imageinfo[0];
  if (!info || info.mime !== "image/jpeg") return null;
  // Only big, landscape-shaped photos look good as a banner
  if (info.width < 1000 || info.width < info.height * 1.2) return null;
  const title = simplify(page.title);
  if (NOT_A_LANDSCAPE.some((w) => title.includes(w))) return null;
  if (mustInclude.some((w) => !title.includes(w))) return null;
  if (mustIncludeOneOf.length && !mustIncludeOneOf.some((w) => title.includes(simplify(w)))) return null;
  const meta = info.extmetadata || {};
  return {
    image_url: info.thumburl || info.url,
    credit: plainText(meta.Artist && meta.Artist.value).slice(0, 120) || "Unknown",
    licence: plainText(meta.LicenseShortName && meta.LicenseShortName.value) || null,
    source_url: info.descriptionurl || null
  };
}

const IMAGE_INFO_PARAMS = {
  prop: "imageinfo",
  iiprop: "url|size|mime|extmetadata",
  iiurlwidth: "1200",
  format: "json"
};

// Search Wikimedia Commons and return the first suitable photo
async function searchCommonsPhoto(query, rules = {}) {
  const api = "https://commons.wikimedia.org/w/api.php?" + new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch: query + " filetype:bitmap",
    gsrnamespace: "6",
    gsrlimit: "15",
    ...IMAGE_INFO_PARAMS
  });
  try {
    const res = await fetch(api, { headers: { "User-Agent": WIKI_USER_AGENT } });
    if (!res.ok) return null;
    const data = await res.json();
    // Keep the search ranking order
    const pages = Object.values(data?.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0));
    for (const page of pages) {
      const photo = photoFromImageInfo(page, rules);
      if (photo) return photo;
    }
  } catch (e) {
    console.warn("wine photo: Commons search failed:", e.message);
  }
  return null;
}

// Find the main photo of a Wikipedia article about the region
async function wikipediaRegionPhoto(region) {
  // Try the wine-specific article first, then the place itself
  const titles = [region + " (wine region)", region + " wine region", region + " wine", region];
  try {
    const api = "https://en.wikipedia.org/w/api.php?" + new URLSearchParams({
      action: "query",
      titles: titles.join("|"),
      prop: "pageimages",
      piprop: "name",
      redirects: "1",
      format: "json"
    });
    const res = await fetch(api, { headers: { "User-Agent": WIKI_USER_AGENT } });
    if (!res.ok) return null;
    const data = await res.json();
    const q = data?.query || {};
    // Work out which of our titles each article answers (after redirects)
    const nameMap = {};
    for (const n of q.normalized || []) nameMap[n.to] = n.from;
    for (const r of q.redirects || []) nameMap[r.to] = nameMap[r.from] || r.from;
    const imageByTitle = {};
    for (const page of Object.values(q.pages || {})) {
      if (!page.pageimage) continue;
      const asked = nameMap[page.title] || page.title;
      imageByTitle[asked] = page.pageimage;
    }
    for (const t of titles) {
      const fileName = imageByTitle[t];
      if (!fileName) continue;
      // Look the file up on Commons. Files only on Wikipedia (non-free) are skipped,
      // which means we only ever use freely licensed photos.
      const infoApi = "https://commons.wikimedia.org/w/api.php?" + new URLSearchParams({
        action: "query",
        titles: "File:" + fileName,
        ...IMAGE_INFO_PARAMS
      });
      const infoRes = await fetch(infoApi, { headers: { "User-Agent": WIKI_USER_AGENT } });
      if (!infoRes.ok) continue;
      const infoData = await infoRes.json();
      const page = Object.values(infoData?.query?.pages || {})[0];
      const photo = photoFromImageInfo(page);
      if (photo) return photo;
    }
  } catch (e) {
    console.warn("wine photo: Wikipedia lookup failed:", e.message);
  }
  return null;
}

// Producer photo: the file name must mention the producer AND look like an estate photo.
// That stops, for example, a supermarket's own-label wine showing a photo of a supermarket.
async function producerPhoto(winery) {
  if (isRetailer(winery)) return null;
  const generic = ["chateau", "domaine", "bodegas", "bodega", "estate", "estates", "wines", "wine", "winery", "vineyards", "vineyard", "cellars", "the", "and", "family", "famille", "vignobles", "weingut", "cantina", "tenuta", "quinta", "maison", "clos", "castello"];
  const nameWords = simplify(winery).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !generic.includes(w));
  if (!nameWords.length) return null;
  const rules = { mustInclude: nameWords, mustIncludeOneOf: ESTATE_WORDS };
  for (const q of [winery + " vineyard", winery + " winery", winery + " estate"]) {
    const photo = await searchCommonsPhoto(q, rules);
    if (photo) return photo;
  }
  return null;
}

// Read and save looked-up photos. An empty image_url means "we looked, nothing suitable".
async function loadSavedPhoto(env, key) {
  try {
    const saved = await sb_fetch(env, "/region_photos?region_key=eq." + encodeURIComponent(key) + "&select=image_url,credit,licence,source_url", { prefer: "return=representation" });
    if (saved && saved.length > 0) return saved[0];
  } catch (e) {
    console.warn("wine photo: saved lookup failed:", e.message);
  }
  return undefined; // never looked up
}

async function savePhoto(env, key, photo) {
  const sbKey = env.SUPABASE_SERVICE_KEY;
  const row = photo ? { region_key: key, ...photo } : { region_key: key, image_url: "", credit: null, licence: null, source_url: null };
  try {
    const writeRes = await fetch(`${SUPABASE_URL}/rest/v1/region_photos?on_conflict=region_key`, {
      method: "POST",
      headers: {
        apikey: sbKey,
        Authorization: `Bearer ${sbKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates"
      },
      body: JSON.stringify(row)
    });
    if (!writeRes.ok) console.warn("wine photo: save failed", writeRes.status);
  } catch (e) {
    console.warn("wine photo: save exception:", e.message);
  }
}

// Look up (or reuse) one photo. finder() does the actual searching.
async function cachedPhoto(env, key, finder) {
  const saved = await loadSavedPhoto(env, key);
  if (saved !== undefined) return saved.image_url ? saved : null;
  const found = await finder();
  await savePhoto(env, key, found);
  return found;
}

// The estate named in a wine's name, e.g. "Château Ausone" from "Château Ausone 2005".
// In Bordeaux and much of Europe the estate is in the wine's name, while the
// producer field may hold the owners ("Famille Vauthier"), so we search for both.
function estateFromName(name) {
  const m = String(name || "").match(/\b(ch[aâ]teau|domaine|quinta|bodegas?|weingut|tenuta|castello|clos)\s+((?:(?:d['’]|de|du|des|do|da|dos|das|la|le|les|del|della|di|von)\s+|d['’]){0,2}[A-Za-zÀ-ÿ'’-]{2,})/i);
  return m ? (m[1] + " " + m[2]).replace(/\s+/g, " ").trim() : null;
}

// Region names straight off a label can be long, e.g.
// "Bordeaux – Saint-Emilion (1er Grand Cru Classé)". Turn that into place names
// to try, most specific first: ["Saint-Emilion", "Bordeaux"].
function regionCandidates(region) {
  const cleaned = String(region || "").replace(/\([^)]*\)/g, " ").trim();
  if (!cleaned) return [];
  let parts = cleaned.split(/\s+[–—-]\s+|,|\//).map((p) => p.trim()).filter((p) => p.length > 1);
  // "Bordeaux – Saint-Emilion" goes broad to specific; "Barossa Valley, South Australia" goes specific to broad
  if (/\s[–—-]\s/.test(cleaned)) parts = parts.reverse();
  const out = [];
  for (const p of parts) if (!out.some((o) => o.toLowerCase() === p.toLowerCase())) out.push(p);
  return out.slice(0, 3);
}

async function getWinePhoto(env, winery, region, country, wineName, extraProducers = []) {
  const keyOf = (prefix, v) => prefix + String(v).trim().toLowerCase().replace(/\s+/g, " ");

  // 1. The producer's own vineyard or winery: try the producer field, then an estate in the
  // wine's name, then any extra names (e.g. the real winemaker behind a supermarket wine).
  // Supermarket and shop names are skipped, so they go straight to the region photo.
  const producers = [];
  const addProducer = (v) => {
    const p = String(v || "").trim();
    if (!p || isRetailer(p)) return;
    if (producers.some((x) => simplify(x) === simplify(p))) return;
    producers.push(p);
  };
  addProducer(winery);
  addProducer(estateFromName(wineName));
  for (const extra of extraProducers || []) addProducer(extra);
  for (const prod of producers) {
    const photo = await cachedPhoto(env, keyOf("producer:", prod), () => producerPhoto(prod));
    if (photo) return { ...photo, kind: "producer", place: prod };
  }

  // 2 and 3. The region: Wikipedia's main photo, then a Commons search (most specific place first)
  const places = regionCandidates(region);
  if (!places.length && country) places.push(String(country).trim());
  const vineRules = { mustIncludeOneOf: ["vineyard", "vines", "vine", "wine", "grape", "winery"] };
  for (let i = 0; i < places.length; i++) {
    const place = places[i];
    const isLast = i === places.length - 1;
    const photo = await cachedPhoto(env, keyOf("", place), async () => {
      const fromWikipedia = await wikipediaRegionPhoto(place);
      if (fromWikipedia) return fromWikipedia;
      for (const q of [place + " vineyard", place + " vineyards"]) {
        const found = await searchCommonsPhoto(q, vineRules);
        if (found) return found;
      }
      if (!isLast) return null; // a broader place name is still to come
      // Last resort: any good landscape of the place, then the country's vineyards
      const anyPlace = await searchCommonsPhoto(place);
      if (anyPlace) return anyPlace;
      if (country && simplify(country) !== simplify(place)) return await searchCommonsPhoto(country + " vineyard", vineRules);
      return null;
    });
    if (photo) return { ...photo, kind: "region", place };
  }
  return null;
}

async function sb_fetch(env, path, opts = {}) {
  const key = env.SUPABASE_SERVICE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_KEY not set in Worker secrets");
  const res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
    method: opts.method || "GET",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: opts.prefer || "return=minimal",
      ...opts.headers || {}
    },
    body: opts.body ? JSON.stringify(opts.body) : void 0
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Supabase ${res.status}: ${err.message || res.statusText}`);
  }
  // "return=minimal" (also inside e.g. "resolution=merge-duplicates,return=minimal") = Supabase sends no body
  if (opts.method === "DELETE" || /return=minimal/.test(opts.prefer || "return=minimal")) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}
__name(sb_fetch, "sb_fetch");
function baseEmail(content) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/></head>
<body style="margin:0;padding:0;background:#F5EFE6;font-family:Georgia,serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#F5EFE6;padding:40px 20px">
<tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#FFFEF9;border-radius:8px;overflow:hidden;box-shadow:0 4px 24px rgba(44,20,36,.12)">
<tr><td style="background:#4A1424;padding:28px 32px;text-align:center">
  <div style="font-size:2rem;margin-bottom:8px">\u{1F377}</div>
  <div style="font-family:Georgia,serif;font-size:1.25rem;font-weight:600;color:#F5EFE6;letter-spacing:.05em">${APP_NAME}</div>
  <div style="font-family:Georgia,serif;font-size:.7rem;color:#C4788A;letter-spacing:.14em;text-transform:uppercase;font-style:italic;margin-top:3px">Personal Wine Journal</div>
</td></tr>
<tr><td style="padding:32px">${content}</td></tr>
<tr><td style="padding:16px 32px 28px;text-align:center;border-top:1px solid #E8DDD6">
  <p style="font-family:Georgia,serif;font-size:.72rem;color:#6B5D58;font-style:italic;margin:0">If you didn't request this, you can safely ignore it.</p>
</td></tr>
</table>
</td></tr>
</table>
</body></html>`;
}
__name(baseEmail, "baseEmail");
__name2(baseEmail, "baseEmail");
function btn(url, label) {
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0">
<tr><td align="center">
<a href="${url}" style="display:inline-block;background:#6B2737;color:#FFFEF9;text-decoration:none;padding:13px 32px;border-radius:4px;font-family:Georgia,serif;font-size:.95rem;font-weight:600;letter-spacing:.04em">${label}</a>
</td></tr></table>
<p style="font-family:Georgia,serif;font-size:.78rem;color:#6B5D58;font-style:italic;margin:0">Or copy: <span style="color:#6B2737;word-break:break-all">${url}</span></p>`;
}
__name(btn, "btn");
__name2(btn, "btn");
// Make user-typed text safe to put inside an email (e.g. "<" becomes "&lt;")
function escEmail(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
var templates = {
  magic_link: /* @__PURE__ */ __name2((url) => ({
    subject: `Sign in to ${APP_NAME}`,
    html: baseEmail(`
      <p style="font-family:Georgia,serif;font-size:1rem;color:#2C2420;line-height:1.6;margin:0 0 8px">Your sign-in link \u2014 expires in 1 hour, single use.</p>
      ${btn(url, "Sign In to My Journal")}`)
  }), "magic_link"),
  reset_password: /* @__PURE__ */ __name2((url) => ({
    subject: `Reset your ${APP_NAME} password`,
    html: baseEmail(`
      <p style="font-family:Georgia,serif;font-size:1rem;color:#2C2420;line-height:1.6;margin:0 0 8px">Reset your password \u2014 link expires in 1 hour.</p>
      ${btn(url, "Reset My Password")}`)
  }), "reset_password"),
  welcome: /* @__PURE__ */ __name2(() => ({
    subject: `Welcome to ${APP_NAME} \u{1F377}`,
    html: baseEmail(`
      <p style="font-family:Georgia,serif;font-size:1rem;color:#2C2420;line-height:1.6;margin:0 0 12px">Welcome to ${APP_NAME} \u2014 your personal wine journal.</p>
      <p style="font-family:Georgia,serif;font-size:.92rem;color:#6B5D58;line-height:1.7;margin:0 0 24px">Scan labels, track tastings, build your collection. Every bottle tells a story.</p>
      ${btn(APP_URL + "/app", "Open My Journal")}`)
  }), "welcome"),
  invite: /* @__PURE__ */ __name2((url, name) => ({
    subject: `You're invited to ${APP_NAME} \u{1F377}`,
    html: baseEmail(`
      <p style="font-family:Georgia,serif;font-size:1rem;color:#2C2420;line-height:1.6;margin:0 0 12px">${name ? "Hi " + name + "! You've" : "You've"} been invited to join ${APP_NAME}.</p>
      <p style="font-family:Georgia,serif;font-size:.92rem;color:#6B5D58;line-height:1.7;margin:0 0 24px">Click below to set your password and start tracking wines with friends.</p>
      ${btn(url, "Set Up My Account")}`)
  }), "invite"),
  access_request_notify: /* @__PURE__ */ __name2((rawName, rawEmail, rawMessage) => {
    const name = escEmail(rawName), email = escEmail(rawEmail), message = rawMessage ? escEmail(rawMessage) : "";
    return {
    subject: `\u{1F514} New access request: ${rawName}`,
    html: baseEmail(`
      <p style="font-family:Georgia,serif;font-size:1rem;color:#2C2420;line-height:1.6;margin:0 0 12px"><strong>${name}</strong> has requested access to ${APP_NAME}.</p>
      <p style="font-family:Georgia,serif;font-size:.92rem;color:#6B5D58;line-height:1.7;margin:0 0 8px"><strong>Email:</strong> ${email}</p>
      ${message ? `<p style="font-family:Georgia,serif;font-size:.92rem;color:#6B5D58;line-height:1.7;margin:0 0 24px;padding:12px;background:#F5EFE6;border-radius:6px;font-style:italic">\u201C${message}\u201D</p>` : ""}
      ${btn(APP_URL + "/app", "Open Admin Panel")}`)
    };
  }, "access_request_notify"),
  // A new member has joined (open sign-up), sent to the admins
  new_member_notify: /* @__PURE__ */ __name2((rawName, rawEmail, fromTrial) => ({
    subject: `\u{1F389} New member: ${String(rawName || rawEmail || "someone").slice(0, 60)}`,
    html: baseEmail(`
      <p style="font-family:Georgia,serif;font-size:1rem;color:#2C2420;line-height:1.6;margin:0 0 12px"><strong>${escEmail(rawName) || "Someone"}</strong> has joined ${APP_NAME}.</p>
      <p style="font-family:Georgia,serif;font-size:.92rem;color:#6B5D58;line-height:1.7;margin:0 0 8px"><strong>Email:</strong> ${escEmail(rawEmail)}</p>
      <p style="font-family:Georgia,serif;font-size:.92rem;color:#6B5D58;line-height:1.7;margin:0 0 24px">${fromTrial ? "They tried the app first, then created an account." : "They signed up straight away."}</p>
      ${btn(APP_URL + "/app?admin=people", "Open People")}`)
  }), "new_member_notify"),
  // Contact form message, sent to the admins only
  contact: /* @__PURE__ */ __name2((rawName, rawEmail, rawMessage) => ({
    subject: `\u2709\uFE0F Contact form: ${String(rawName || rawEmail || "someone").slice(0, 60)}`,
    html: baseEmail(`
      <p style="font-family:Georgia,serif;font-size:1rem;color:#2C2420;line-height:1.6;margin:0 0 12px">New message from the ${APP_NAME} contact form.</p>
      <p style="font-family:Georgia,serif;font-size:.92rem;color:#6B5D58;line-height:1.7;margin:0 0 4px"><strong>Name:</strong> ${escEmail(rawName) || "(not given)"}</p>
      <p style="font-family:Georgia,serif;font-size:.92rem;color:#6B5D58;line-height:1.7;margin:0 0 12px"><strong>Email:</strong> ${escEmail(rawEmail) || "(not given)"}</p>
      <p style="font-family:Georgia,serif;font-size:.92rem;color:#2C2420;line-height:1.7;margin:0;padding:12px;background:#F5EFE6;border-radius:6px;white-space:pre-wrap">${escEmail(rawMessage)}</p>`)
  }), "contact"),
  // Sent to the person who asked for access, so they know it arrived
  access_request_received: /* @__PURE__ */ __name2((rawName) => ({
    subject: `We've received your request \u{1F377}`,
    html: baseEmail(`
      <p style="font-family:Georgia,serif;font-size:1rem;color:#2C2420;line-height:1.6;margin:0 0 12px">Hi ${escEmail(rawName)}, thanks for your interest in ${APP_NAME}.</p>
      <p style="font-family:Georgia,serif;font-size:.92rem;color:#6B5D58;line-height:1.7;margin:0 0 24px">Your request for access has arrived safely. We'll email you again with a link to set up your account once it's ready.</p>`)
  }), "access_request_received")
};
async function sendEmail(env, { to, subject, html, reply_to }) {
  const key = env?.RESEND_API_KEY || RESEND_API_KEY;
  if (!key || key === "PASTE_YOUR_RESEND_KEY_HERE") throw new Error("RESEND_KEY_NOT_SET");
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(reply_to ? { from: EMAIL_FROM, to, subject, html, reply_to } : { from: EMAIL_FROM, to, subject, html })
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e?.message || `Resend ${r.status}`);
  }
  return r.json();
}
__name(sendEmail, "sendEmail");
__name2(sendEmail, "sendEmail");

/* ── Batched look-ups for the admin pages ─────────────────────────
   Cloudflare limits how many outside requests one call may make
   (50 on the free plan), so the admin pages fetch whole tables in a
   few pages of 1000 rows instead of one request per person or cellar. */
async function sbAll(env, path, max = 20) {
  const out = [];
  const sep = path.includes("?") ? "&" : "?";
  for (let page = 0; page < max; page++) {
    const rows = await sb_fetch(env, path + sep + "limit=1000&offset=" + page * 1000, { prefer: "return=representation" }) || [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}
__name(sbAll, "sbAll");
// Every sign-in account (members and free-trial visitors), 1000 per request
async function listAuthUsers(env, max = 20) {
  const out = [];
  for (let page = 1; page <= max; page++) {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users?page=${page}&per_page=1000`, {
      headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
    });
    if (!r.ok) throw new Error("auth users " + r.status);
    const body = await r.json();
    const users = Array.isArray(body) ? body : (body.users || []);
    out.push(...users);
    if (users.length < 1000) break;
  }
  return out;
}
__name(listAuthUsers, "listAuthUsers");
// Status of an account: "active", "invited" (hasn't chosen a password yet) or "unconfirmed" (email not confirmed)
function accountStatus(u) {
  if (!u) return "unknown";
  if (u.user_metadata && u.user_metadata.needs_password === true) return "invited";
  if (u.email && !u.email_confirmed_at && !u.confirmed_at) return "unconfirmed";
  return "active";
}
__name(accountStatus, "accountStatus");
// Push and email every admin (best effort)
async function notifyAdmins(env, { title, body, url, tag, email }) {
  const admins = await sb_fetch(env, "/profiles?is_admin=eq.true&select=id", { prefer: "return=representation" }) || [];
  if (!admins.length) return;
  const ids = admins.map((a) => a.id);
  try {
    const subs = await sb_fetch(env, "/push_subscriptions?user_id=in.(" + ids.join(",") + ")&select=subscription", { prefer: "return=representation" }) || [];
    const payload = JSON.stringify({ title, body, url, tag });
    for (const row of subs) if (row.subscription) await send_push(env, row.subscription, payload).catch(() => {});
  } catch (e) { console.warn("notifyAdmins push:", e.message); }
  if (email) {
    for (const id of ids) {
      try {
        const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${id}`, { headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` } });
        if (!r.ok) continue;
        const u = await r.json();
        if (u.email) await sendEmail(env, { to: u.email, subject: email.subject, html: email.html }).catch((e) => console.error("notifyAdmins email:", e.message));
      } catch (_) {}
    }
  }
}
__name(notifyAdmins, "notifyAdmins");
/* ═══════════════════════════════════════════════════════════════
   ADMIN HELPERS
   ═══════════════════════════════════════════════════════════════ */
// Email addresses of everyone with profiles.is_admin = true
async function getAdminEmails(env) {
  const admins = await sb_fetch(env, "/profiles?is_admin=eq.true&select=id", { prefer: "return=representation" }) || [];
  const emails = [];
  for (const a of admins) {
    const uRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${a.id}`, {
      headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
    });
    if (uRes.ok) { const u = await uRes.json(); if (u.email) emails.push(u.email); }
  }
  return emails;
}
__name(getAdminEmails, "getAdminEmails");

// A fresh set-password link for an existing user (Supabase "recovery" link,
// which the home page passes on to the app (app.html), which shows the set-password form). Returns { url, error }.
async function makeSetPasswordLink(env, email) {
  try {
    const linkRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/generate_link`, {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ type: "recovery", email, options: { redirectTo: APP_URL + "/?type=recovery" } })
    });
    if (!linkRes.ok) {
      const t = await linkRes.text().catch(() => "");
      return { url: null, error: `generate_link ${linkRes.status}: ${t.slice(0, 300)}` };
    }
    const linkData = await linkRes.json();
    const url = linkData.action_link || linkData.properties?.action_link || null;
    return url ? { url, error: null } : { url: null, error: "generate_link returned no action_link" };
  } catch (e) {
    return { url: null, error: "generate_link failed: " + e.message };
  }
}
__name(makeSetPasswordLink, "makeSetPasswordLink");
// The claims inside a sign-in token (JWT). Does not check the signature:
// use only on a token Supabase has already accepted.
function jwtClaims(token) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(part + "=".repeat((4 - part.length % 4) % 4)));
  } catch (_) { return {}; }
}
__name(jwtClaims, "jwtClaims");
async function verifyAdmin(env, request) {
  const authHeader = request.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) { console.log("verifyAdmin: no token"); return { user: null, reason: "no_token" }; }
  const key = env.SUPABASE_SERVICE_KEY;
  if (!key) { console.log("verifyAdmin: no service key"); return { user: null, reason: "no_service_key" }; }
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: key, Authorization: `Bearer ${token}` }
    });
    if (!res.ok) {
      console.log("verifyAdmin: auth/user failed status=" + res.status);
      return { user: null, reason: "token_invalid_" + res.status };
    }
    const user = await res.json();
    if (!user || !user.id) { console.log("verifyAdmin: no user in response"); return { user: null, reason: "no_user" }; }
    console.log("verifyAdmin: user=" + user.id);
    // Check is_admin flag in profiles
    const profileRes = await fetch(
      `${SUPABASE_URL}/rest/v1/profiles?id=eq.${user.id}&select=is_admin`,
      { headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" } }
    );
    if (!profileRes.ok) {
      const pErr = await profileRes.text().catch(() => "");
      console.log("verifyAdmin: profile query failed status=" + profileRes.status + " body=" + pErr);
      return { user: null, reason: "profile_query_failed" };
    }
    const profiles = await profileRes.json();
    if (!profiles || !profiles.length) {
      return { user: null, reason: "no_profile_found" };
    }
    if (!profiles[0].is_admin) {
      return { user: null, reason: "not_admin" };
    }
    // Admins must have passed the two-step code check this sign-in (Supabase "aal2").
    // Supabase has just accepted this token above, so reading its claims is safe.
    if (jwtClaims(token).aal !== "aal2") {
      return { user: null, reason: "mfa_required" };
    }
    return { user, reason: null };
  } catch (e) {
    console.error("verifyAdmin error:", e.message);
    return { user: null, reason: "exception: " + e.message };
  }
}
__name(verifyAdmin, "verifyAdmin");
// ── Members only ─────────────────────────────────────────────
// Anything that spends Anthropic credit must come from a signed-in member.
// New sign-ups are switched off in Supabase, so a valid sign-in means an
// account the admin created or invited. The Origin check alone is not
// enough: any program can pretend to be the website.
async function verifyMember(env, request) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const key = env.SUPABASE_SERVICE_KEY;
  if (!key) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: key, Authorization: `Bearer ${token}` }
    });
    if (!res.ok) return null;
    const user = await res.json();
    return user && user.id ? user : null;
  } catch (e) {
    console.warn("verifyMember: check failed:", e.message);
    return null;
  }
}
__name(verifyMember, "verifyMember");

/* ═══════════════════════════════════════════════════════════════
   AI USAGE TRACKING AND PER-USER LIMITS
   Tables and functions: supabase-usage-limits.sql
   Each call to Claude is "claimed" first (checks the person's monthly
   limit and records a pending row), then "finished" with the tokens
   used and an estimated cost. If Supabase can't be reached the call
   is allowed, so a database hiccup never stops people scanning.
   ═══════════════════════════════════════════════════════════════ */
// US dollars per million tokens. Estimates only: your Anthropic bill is the true figure.
// Cache reads default to a tenth of the input price, cache writes to 1.25x.
var AI_PRICES = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { in: 2, out: 10 },
  "claude-sonnet-4-6": { in: 3, out: 15 }
};
var WEB_SEARCH_PRICE = 0.01; // $10 per 1,000 searches
var USAGE_FEATURES = ["label", "shelf", "research", "deals"];
function usageNumbers(model, usage) {
  const u = usage || {};
  const p = AI_PRICES[model] || AI_PRICES["claude-sonnet-5-5"];
  const n = {
    model: model || null,
    input_tokens: u.input_tokens || 0,
    output_tokens: u.output_tokens || 0,
    cache_read_tokens: u.cache_read_input_tokens || 0,
    cache_write_tokens: u.cache_creation_input_tokens || 0,
    web_searches: (u.server_tool_use && u.server_tool_use.web_search_requests) || 0
  };
  const tokenCost = (
    n.input_tokens * p.in +
    n.output_tokens * p.out +
    n.cache_read_tokens * (p.cacheRead != null ? p.cacheRead : p.in / 10) +
    n.cache_write_tokens * p.in * 1.25
  ) / 1e6;
  n.cost_usd = Math.round((tokenCost + n.web_searches * WEB_SEARCH_PRICE) * 1e6) / 1e6;
  return n;
}
__name(usageNumbers, "usageNumbers");
// Where a scan was made, for the admin Activity tab. No IP addresses or coordinates are kept.
// 1. The town from the phone's own location, sent by the page in the X-Scan-Place header
//    ("Town|GB", town URI-encoded), only when the person has already allowed location.
// 2. Otherwise Cloudflare's guess from the network, marked "≈": mobile networks often
//    route through London, so this can be far from where the person really is.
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
__name(scanPlace, "scanPlace");
// The features shown in the admin Activity tab and alerts
var ACTIVITY_FEATURES = ["label", "shelf", "research"];
// Note a scan that a limit turned away (supabase-scan-activity.sql). Best effort.
async function recordDenial(env, userId, feature, claim, place) {
  if (!ACTIVITY_FEATURES.includes(feature)) return;
  try {
    await sb_fetch(env, "/usage_denials", { method: "POST", body: {
      user_id: userId, feature, reason: claim.reason || "limit", trial: !!claim.trial,
      used: Number.isFinite(claim.used) ? claim.used : null, limit: Number.isFinite(claim.limit) ? claim.limit : null,
      city: place.city, country: place.country
    } });
  } catch (e) {
    console.warn("recordDenial: not saved (run supabase-scan-activity.sql?):", e.message);
  }
}
__name(recordDenial, "recordDenial");
// Returns { allowed, id, used, limit, resets_at }, or { allowed: true } if the check couldn't run.
// claim.note collects details for the Activity tab (where from, and later what was found).
async function claimUsage(env, userId, feature, request) {
  const place = scanPlace(request);
  try {
    const r = await sb_fetch(env, "/rpc/claim_usage", { method: "POST", body: { p_user: userId, p_feature: feature }, prefer: "return=representation" });
    if (r && typeof r.allowed === "boolean") {
      if (r.allowed) r.note = { city: place.city, country: place.country, summary: null };
      else await recordDenial(env, userId, feature, r, place);
      return r;
    }
    console.error("claimUsage: unexpected answer", JSON.stringify(r));
  } catch (e) {
    console.error("claimUsage: check failed, allowing the call:", e.message);
  }
  return { allowed: true, id: null };
}
__name(claimUsage, "claimUsage");
// The Activity-tab columns for a claim, or null if there's nothing to add
function usageNote(claim) {
  const n = claim && claim.note;
  if (!n || !(n.summary || n.city || n.country)) return null;
  return { summary: n.summary ? String(n.summary).slice(0, 200) : null, city: n.city || null, country: n.country || null };
}
__name(usageNote, "usageNote");
// Record how the call went. data = the Anthropic response body (or null if there wasn't one).
async function finishUsage(env, claim, data, ok, fallbackModel) {
  if (!claim || !claim.id) return;
  try {
    const n = usageNumbers((data && data.model) || fallbackModel, data && data.usage);
    const body = { ...n, status: ok ? "ok" : "failed" };
    const path = "/api_usage?id=eq." + encodeURIComponent(claim.id);
    const note = usageNote(claim);
    try {
      // One write, so the alerts job never sees a finished scan without its details
      await sb_fetch(env, path, { method: "PATCH", body: note ? { ...body, ...note } : body });
    } catch (e) {
      if (!note) throw e;
      // The detail columns aren't there yet (supabase-scan-activity.sql not run): save the rest
      await sb_fetch(env, path, { method: "PATCH", body });
    }
  } catch (e) {
    console.error("finishUsage: could not record usage:", e.message);
  }
}
__name(finishUsage, "finishUsage");
function usageLimitResponse(claim, cors) {
  // trial: a visitor on the free trial; reason "trial_busy" = the daily cap for all trial visitors was hit
  return new Response(JSON.stringify({ error: "USAGE_LIMIT", used: claim.used, limit: claim.limit, resets_at: claim.resets_at, trial: !!claim.trial, reason: claim.reason || "limit" }), { status: 429, headers: cors });
}
__name(usageLimitResponse, "usageLimitResponse");

/* ═══════════════════════════════════════════════════════════════
   SCAN ACTIVITY: the admin Activity tab, instant alerts and the daily summary
   Tables and functions: supabase-scan-activity.sql
   - Each scan row in api_usage also gets what was found (summary) and
     roughly where from (city, country). Turned-away scans go in usage_denials.
   - A Cloudflare cron runs every minute (wrangler.toml [triggers]):
       runScanAlerts   pushes new scans to admins' phones, per their settings
       runDailyDigest  from 8am UK time, yesterday's summary, once a day per admin
   - Admins' own scans appear in the feed and summary but never alert.
═══════════════════════════════════════════════════════════════ */
var ALERT_DEFAULTS = { digest: "email", alert_new_guest: true, alert_limit: true, alert_failed: false, alert_every_scan: false, last_digest: null };
var ALERT_FLAGS = ["alert_new_guest", "alert_limit", "alert_failed", "alert_every_scan"];
var DIGEST_CHOICES = ["off", "email", "push", "both"];
var FEATURE_WORDS = { label: "label scan", shelf: "shelf scan", research: "Wine Intel lookup" };
var FEATURE_ICONS = { label: "\u{1F4F7}", shelf: "\u{1F6D2}", research: "\u{1F50E}" };
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// "Château Musar Hochar 2019" from a label scan's answer
function labelScanSummary(p) {
  if (!p || typeof p !== "object") return "No wine found";
  const name = String(p.name || "").trim(), winery = String(p.winery || "").trim();
  const parts = [];
  if (winery && name && !name.toLowerCase().includes(winery.toLowerCase()) && !winery.toLowerCase().includes(name.toLowerCase())) parts.push(winery);
  if (name) parts.push(name); else if (winery) parts.push(winery);
  if (p.vintage) parts.push(String(p.vintage));
  return parts.join(" ").slice(0, 200) || "No wine found";
}
__name(labelScanSummary, "labelScanSummary");
// "Dave", or "Guest a3f9" for someone without an account (the start of their id, so one visitor can be followed)
function activityWho(r) {
  if (!r || !r.user_id) return "Deleted account";
  if (r.guest) return "Guest " + String(r.user_id).slice(0, 4);
  return (r.name && String(r.name).trim()) || "Member";
}
__name(activityWho, "activityWho");
function placeText(r) { return [r && r.city, r && r.country].filter(Boolean).join(", "); }
__name(placeText, "placeText");
function capFirst(s) { s = String(s || ""); return s.charAt(0).toUpperCase() + s.slice(1); }
__name(capFirst, "capFirst");
// Dates and hours in UK time
function ukDate(d) { return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(d); }
__name(ukDate, "ukDate");
function ukHour(d) { return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "numeric", hourCycle: "h23" }).format(d)); }
__name(ukHour, "ukHour");
function dayBefore(isoDate) { return new Date(Date.parse(isoDate + "T12:00:00Z") - 864e5).toISOString().slice(0, 10); }
__name(dayBefore, "dayBefore");
function longDate(isoDate) { return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(new Date(isoDate + "T12:00:00Z")); }
__name(longDate, "longDate");
function plural(n, one, many) { return n + " " + (n === 1 ? one : (many || one + "s")); }
__name(plural, "plural");

// Every admin with their alert settings (defaults when they have none) and their phones' push addresses
async function adminAlertTargets(env) {
  const admins = await sb_fetch(env, "/profiles?is_admin=eq.true&select=id", { prefer: "return=representation" }) || [];
  if (!admins.length) return [];
  const ids = admins.map((a) => a.id).join(",");
  const [rows, subs] = await Promise.all([
    sb_fetch(env, "/admin_alert_settings?user_id=in.(" + ids + ")&select=*", { prefer: "return=representation" }).catch(() => []),
    sb_fetch(env, "/push_subscriptions?user_id=in.(" + ids + ")&select=user_id,subscription", { prefer: "return=representation" }).catch(() => [])
  ]);
  return admins.map((a) => {
    const seen = new Set();
    const mine = (subs || []).filter((s) => s.user_id === a.id && s.subscription && s.subscription.endpoint && !seen.has(s.subscription.endpoint) && seen.add(s.subscription.endpoint));
    return { id: a.id, ...ALERT_DEFAULTS, ...((rows || []).find((r) => r.user_id === a.id) || {}), subs: mine.map((s) => s.subscription) };
  });
}
__name(adminAlertTargets, "adminAlertTargets");

// The phone alerts one admin should get for a batch of events: [{ title, body }]
function alertMessagesFor(admin, events) {
  const out = [];
  for (const e of events.scans || []) {
    if (e.admin) continue;   // an admin's own scans never alert
    const who = activityWho(e), where = placeText(e), what = FEATURE_WORDS[e.feature] || e.feature;
    if (e.status !== "ok") {
      if (admin.alert_failed || admin.alert_every_scan) {
        out.push({ title: "⚠️ " + capFirst(what) + " failed: " + who,
          body: (e.status === "pending" ? "It never finished" : (e.summary || "No details")) + (where ? " \xB7 " + where : "") });
      }
      continue;
    }
    const tail = [e.summary, where].filter(Boolean).join(" \xB7 ");
    if (e.first_guest_scan && (admin.alert_new_guest || admin.alert_every_scan)) {
      out.push({ title: "\u{1F195} New guest: " + who, body: "First " + what + (tail ? ": " + tail : "") });
    } else if (admin.alert_every_scan) {
      out.push({ title: (FEATURE_ICONS[e.feature] || "") + " " + capFirst(what) + ": " + who, body: tail || "No details" });
    }
  }
  if (admin.alert_limit) {
    for (const d of events.denials || []) {
      if (d.admin || d.repeat) continue;
      const who = activityWho(d), what = FEATURE_WORDS[d.feature] || d.feature, where = placeText(d);
      const count = d.limit != null && d.used != null ? d.used + " of " + d.limit + " used" : "";
      if (d.reason === "trial_busy") {
        out.push({ title: "⛔ Daily guest limit reached", body: "Guests can't do any more " + what + "s today. " + who + " was turned away" + (where ? " (" + where + ")" : "") + "." });
      } else if (d.trial) {
        out.push({ title: "\u{1F6AB} " + who + " used up their free trial", body: "Tried another " + what + (count ? " (" + count + ")" : "") + (where ? " \xB7 " + where : "") });
      } else {
        out.push({ title: "\u{1F6AB} " + who + " ran out of " + what + "s", body: (count ? count + " this month" : "Limit reached") + (where ? " \xB7 " + where : "") });
      }
    }
  }
  return out;
}
__name(alertMessagesFor, "alertMessagesFor");

// More than 3 alerts in one go become one "N new events" alert, so a busy minute doesn't flood the phone
function squashAlerts(msgs) {
  if (msgs.length <= 3) return msgs;
  return [{ title: "\u{1F4CA} " + msgs.length + " new scan events", body: msgs.slice(0, 3).map((m) => m.title.replace(/^\S+\s/, "")).join("; ") + "…" }];
}
__name(squashAlerts, "squashAlerts");

// Cron, every minute: hand new scans to admins' phones
async function runScanAlerts(env) {
  const ev = await sb_fetch(env, "/rpc/take_scan_events", { method: "POST", body: { p_limit: 200 }, prefer: "return=representation" });
  if (!ev || (!(ev.scans || []).length && !(ev.denials || []).length)) return 0;
  const targets = await adminAlertTargets(env);
  let sent = 0, n = 0;
  for (const a of targets) {
    if (!a.subs.length) continue;
    const msgs = squashAlerts(alertMessagesFor(a, ev));
    for (const m of msgs) {
      // A different tag each time, so alerts stack instead of replacing each other
      const payload = JSON.stringify({ title: m.title, body: m.body, url: "/app?admin=activity", tag: "scan-" + Date.now() + "-" + n++ });
      sent += await dispatch_pushes(env, a.subs, payload).catch(() => 0);
    }
  }
  return sent;
}
__name(runScanAlerts, "runScanAlerts");

// The daily summary, as an email and as a one-line phone alert
function digestContent(s, day) {
  s = s || {};
  const f = s.by_feature || {};
  const row = (k) => f[k] || { guest: 0, member: 0, failed: 0, cost: 0 };
  const scans = Number(s.scans) || 0;
  const cost = Number(s.cost) || 0;
  const costText = "$" + (cost < 1 ? cost.toFixed(3) : cost.toFixed(2));
  const when = longDate(day);
  const guestBits = [];
  if (s.new_guests) guestBits.push(s.new_guests + " new");
  if (s.returning_guests) guestBits.push(s.returning_guests + " came back");
  const pushParts = [plural(scans, "scan")];
  if (s.guests) pushParts.push(plural(s.guests, "guest") + (s.new_guests ? " (" + s.new_guests + " new)" : ""));
  if (s.members) pushParts.push(plural(s.members, "member"));
  if (s.failed) pushParts.push(s.failed + " failed");
  if (s.denied) pushParts.push(s.denied + " turned away");
  pushParts.push(costText);
  const p = (html, muted) => `<p style="font-family:Georgia,serif;font-size:${muted ? ".88rem" : ".95rem"};color:${muted ? "#6B5D58" : "#2C2420"};line-height:1.6;margin:0 0 10px">${html}</p>`;
  const td = (v, head) => `<td style="padding:7px 6px;border-bottom:1px solid #E8DDD6;font-family:Georgia,serif;font-size:.88rem;color:#2C2420;${head ? "font-weight:600;" : ""}text-align:${head === "l" || head === "lb" ? "left" : "right"}">${v}</td>`;
  let html = p(`<strong>${escEmail(when)}</strong>: ${scans ? plural(scans, "scan") : "a quiet day, no scans"}.`);
  if (scans || s.failed || s.denied) {
    html += `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:6px 0 16px"><tr>${td("", "lb")}${td("Guests", true)}${td("Members", true)}${td("Failed", true)}</tr>`;
    for (const k of ACTIVITY_FEATURES) {
      const r = row(k);
      html += `<tr>${td(capFirst(FEATURE_WORDS[k]) + "s", "l")}${td(r.guest)}${td(r.member)}${td(r.failed)}</tr>`;
    }
    html += `</table>`;
    html += p(`<strong>Guests:</strong> ${s.guests || 0}${guestBits.length ? " (" + guestBits.join(", ") + ")" : ""} &nbsp; <strong>Members:</strong> ${s.members || 0}`);
    if (s.denied) html += p(`<strong>Turned away by a limit:</strong> ${s.denied}${s.denied_guests ? " (" + s.denied_guests + " guests)" : ""}`);
    if (s.guest_cap_hit) html += p(`⛔ The daily limit for all guests was reached (${plural(s.guest_cap_hit, "scan")} turned away). You can raise it in Usage.`);
    const wines = (s.top_wines || []).filter((w) => w && w.wine);
    if (wines.length) html += p(`<strong>Most-scanned wines:</strong><br>` + wines.map((w) => escEmail(w.wine) + (w.n > 1 ? " \xD7" + w.n : "")).join("<br>"));
    const places = (s.places || []).filter((x) => x && x.place);
    if (places.length) html += p(`<strong>Where from:</strong> ` + places.map((x) => escEmail(x.place) + " (" + x.n + ")").join(", "));
  }
  html += p(`AI cost: ${costText}`, true);
  html += btn(APP_URL + "/app?admin=activity", "Open Activity");
  return {
    subject: `\u{1F377} ${capFirst(when)}: ${scans ? plural(scans, "scan") : "no scans"}${s.guests ? " (" + plural(s.guests, "guest") + ")" : ""}`,
    html: baseEmail(html),
    pushTitle: "\u{1F4CA} Scans on " + when,
    pushBody: pushParts.join(" \xB7 ")
  };
}
__name(digestContent, "digestContent");

// Send one admin the summary for a day, by email and/or phone. Returns what was sent.
async function sendDigest(env, target, content) {
  const done = [];
  if ((target.digest === "email" || target.digest === "both") && target.email) {
    await sendEmail(env, { to: target.email, subject: content.subject, html: content.html }).then(() => done.push("email")).catch((e) => console.error("digest email:", e.message));
  }
  if (target.digest === "push" || target.digest === "both") {
    const payload = JSON.stringify({ title: content.pushTitle, body: content.pushBody, url: "/app?admin=activity", tag: "scan-digest" });
    if (await dispatch_pushes(env, target.subs || [], payload).catch(() => 0)) done.push("push");
  }
  return done;
}
__name(sendDigest, "sendDigest");

// Cron: from 8am UK time, yesterday's summary to each admin who wants it (once a day each)
async function runDailyDigest(env, now = new Date()) {
  if (ukHour(now) < 8) return 0;
  const today = ukDate(now);
  const due = await sb_fetch(env, "/rpc/take_due_digests", { method: "POST", body: { p_today: today }, prefer: "return=representation" }) || [];
  if (!due.length) return 0;
  const day = dayBefore(today);
  const summary = await sb_fetch(env, "/rpc/scan_activity_summary_day", { method: "POST", body: { p_day: day }, prefer: "return=representation" });
  const content = digestContent(summary, day);
  const needPush = due.some((d) => d.digest === "push" || d.digest === "both");
  const targets = needPush ? await adminAlertTargets(env) : [];
  for (const d of due) {
    const t = targets.find((x) => x.id === d.user_id);
    await sendDigest(env, { digest: d.digest, email: d.email, subs: t ? t.subs : [] }, content);
  }
  return due.length;
}
__name(runDailyDigest, "runDailyDigest");

async function runScheduledJobs(env) {
  try { await runScanAlerts(env); } catch (e) { console.error("scan alerts:", e.message); }
  try { await runDailyDigest(env); } catch (e) { console.error("daily digest:", e.message); }
}
__name(runScheduledJobs, "runScheduledJobs");

// GET /api/admin/activity: the newest scans and turned-away scans, plus today's numbers
async function adminActivity(env, url) {
  const lim = Math.min(100, Math.max(10, parseInt(url.searchParams.get("limit"), 10) || 40));
  const who = url.searchParams.get("who");
  const feature = url.searchParams.get("feature");
  const userId = url.searchParams.get("user");
  const before = url.searchParams.get("before");
  let filters = ACTIVITY_FEATURES.includes(feature) ? "&feature=eq." + feature : "&feature=in.(" + ACTIVITY_FEATURES.join(",") + ")";
  if (who === "guests") filters += "&trial=eq.true";
  else if (who === "members") filters += "&trial=eq.false";
  if (userId && UUID_RE.test(userId)) filters += "&user_id=eq." + userId;
  if (before && !isNaN(Date.parse(before))) filters += "&created_at=lt." + encodeURIComponent(new Date(before).toISOString());
  const order = "&order=created_at.desc,id.desc&limit=" + lim;
  let scans, denials;
  try {
    [scans, denials] = await Promise.all([
      sb_fetch(env, "/api_usage?select=id,user_id,feature,status,trial,summary,city,country,cost_usd,created_at" + filters + order, { prefer: "return=representation" }),
      sb_fetch(env, "/usage_denials?select=id,user_id,feature,reason,trial,used,max:limit,city,country,created_at" + filters + order, { prefer: "return=representation" })
    ]);
  } catch (e) {
    console.warn("admin activity (scan activity not set up?):", e.message);
    return { needs_setup: true, items: [] };
  }
  const merged = [
    ...(scans || []).map((r) => ({ kind: "scan", ...r, cost_usd: Number(r.cost_usd) || 0 })),
    ...(denials || []).map(({ max, ...r }) => ({ kind: "denied", ...r, limit: max }))
  ].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const items = merged.slice(0, lim);
  const ids = [...new Set(items.map((i) => i.user_id).filter(Boolean))];
  const today = ukDate(new Date());
  const [kinds, todaySummary] = await Promise.all([
    ids.length ? sb_fetch(env, "/rpc/scan_user_kinds", { method: "POST", body: { p_ids: ids }, prefer: "return=representation" }).catch(() => []) : [],
    before ? null : sb_fetch(env, "/rpc/scan_activity_summary_day", { method: "POST", body: { p_day: today }, prefer: "return=representation" }).catch(() => null)
  ]);
  const byId = new Map((kinds || []).map((k) => [k.id, k]));
  for (const i of items) {
    const k = byId.get(i.user_id) || {};
    i.guest = !!k.guest;
    i.admin = !!k.admin;
    i.name = k.name || null;
    i.email = k.guest ? null : (k.email || null);
    i.who = activityWho({ user_id: i.user_id, guest: k.guest, name: k.name });
    i.place = placeText(i);
  }
  const more = merged.length > lim || (scans || []).length === lim || (denials || []).length === lim;
  return { items, next_before: more && items.length ? items[items.length - 1].created_at : null, today: todaySummary, today_date: today };
}
__name(adminActivity, "adminActivity");

/* ═══════════════════════════════════════════════════════════════
   PUBLIC WINE PAGE RENDERERS
   ═══════════════════════════════════════════════════════════════ */
function esc(s) { return (s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;"); }
__name(esc, "esc");

// Shorten text to about `max` characters, ending on a whole word with "…",
// so Google never shows a description cut off in the middle of a word.
function trim_words(text, max = 155) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return (space > 60 ? cut.slice(0, space) : cut).replace(/[\s,.;:–—-]+$/, "") + "…";
}
__name(trim_words, "trim_words");

// Search results show the description under the title. Leading with our score
// ("Our score: 7/10.") gives people a reason to click rather than a generic summary.
function wine_meta_desc(w, enrich) {
  const score = w.rating != null ? `Our score: ${w.rating}/10. ` : "";
  if (enrich && enrich.summary) return esc(trim_words(score + enrich.summary));
  const parts = [w.winery, w.name, w.vintage].filter(Boolean).join(" ");
  const extra = [w.grape, w.region, w.country].filter(Boolean).join(", ");
  const r = w.rating != null ? ` Rated ${w.rating}/10.` : "";
  return esc(trim_words(parts + (extra ? " — " + extra : "") + "." + r));
}
__name(wine_meta_desc, "wine_meta_desc");

// The wine's name as people would search for it, e.g. "Mad Fish Shiraz 2025".
// The winery is left out when the name already starts with it, so it isn't said twice.
function wine_plain_name(w, withVintage = true) {
  const winery = String(w.winery || "").trim();
  const name = String(w.name || "").trim();
  const parts = (name && winery && name.toLowerCase().startsWith(winery.toLowerCase())) ? [name] : [winery, name];
  if (withVintage && w.vintage) parts.push(String(w.vintage));
  return parts.filter(Boolean).join(" ") || "Wine";
}
__name(wine_plain_name, "wine_plain_name");

function wine_title(w) {
  return esc(wine_plain_name(w));
}
__name(wine_title, "wine_title");

/* ── Grape, region and country pages ────────────────────────────
   Each grape, region and country in the public cellar gets its own page,
   e.g. /wine/grape-shiraz, /wine/region-rioja, /wine/country-france.
   They live under /wine/ because that is the address the Worker already answers;
   wine IDs never start with "grape-", "region-" or "country-", so they can't clash.
   Pages with fewer than HUB_MIN_WINES wines still work, but are kept out of Google
   and the sitemap, so Google doesn't see lots of near-empty pages.          */
const HUB_MIN_WINES = 3;
const HUB_PATH = /^(grape|region|country)-([a-z0-9-]+)$/;

function slugify(s) {
  return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
__name(slugify, "slugify");

// "Grenache Noir, Syrah, Mourvèdre" -> three grapes. Values that are clearly a region
// typed into the grape box (they contain a dash or brackets) are skipped.
function wine_grapes(w) {
  if (!w.grape) return [];
  return String(w.grape).split(/\s*(?:,|\/|&|\+|\band\b)\s*/i)
    .map(s => s.trim())
    .filter(s => s.length > 2 && s.length <= 40 && !/[–—(]/.test(s));
}
__name(wine_grapes, "wine_grapes");

// "Rioja – Denominación de Origen Calificada (Crianza)" -> "Rioja"
function wine_main_region(w) {
  if (!w.region) return "";
  const r = String(w.region).split(/\s+[–—-]\s+|\s*\(/)[0].trim();
  return r.length > 1 && r.length <= 40 && !/^\d+$/.test(r) ? r : "";
}
__name(wine_main_region, "wine_main_region");

const HUB_KINDS = {
  grape:   { plural: "Grapes",    names: w => wine_grapes(w) },
  region:  { plural: "Regions",   names: w => [wine_main_region(w)].filter(Boolean) },
  country: { plural: "Countries", names: w => [String(w.country || "").trim()].filter(s => s.length > 1) }
};

/* ── Wine page addresses ────────────────────────────────────────
   A wine's page is /wine/<its name>-<its id>, e.g.
   /wine/mad-fish-shiraz-2025-0d5b771673bb49429c506a7ec4235dab
   The name is there for people and Google; only the id on the end is used to find the wine.
   Old addresses (/wine/<id> on its own) and addresses with an out-of-date name
   (the wine was renamed) are sent to the right address with a permanent redirect.
   Ids that aren't the usual 32 letters/numbers (made by very old browsers) keep
   the plain /wine/<id> address.                                          */
const WINE_ID = /^[0-9a-f]{32}$/;
const WINE_PATH = /^(?:[a-z0-9-]*-)?([0-9a-f]{32})$/;

function wine_url(w) {
  const id = String(w.id || "");
  if (!WINE_ID.test(id)) return `${APP_URL}/wine/${encodeURIComponent(id)}`;
  const slug = slugify(wine_plain_name(w)).slice(0, 80).replace(/-+$/, "") || "wine";
  return `${APP_URL}/wine/${slug}-${id}`;
}
__name(wine_url, "wine_url");

// Label photos keep the plain id address, so photos already cached (or in Google Images) stay put
function wine_photo_url(w, side) {
  return `${APP_URL}/wine/${encodeURIComponent(String(w.id || ""))}?photo=${side}`;
}
__name(wine_photo_url, "wine_photo_url");

function hub_url(kind, name) {
  const s = slugify(name);
  return s ? `${APP_URL}/wine/${kind}-${s}` : "";
}
__name(hub_url, "hub_url");

// Group wines into grape/region/country pages. Returns { "grape-shiraz": { kind, slug, name, wines } }
function build_hubs(wines) {
  const hubs = {};
  for (const w of wines) {
    for (const kind of Object.keys(HUB_KINDS)) {
      const seen = new Set();
      for (const name of HUB_KINDS[kind].names(w)) {
        const slug = slugify(name);
        const key = kind + "-" + slug;
        if (!slug || seen.has(key)) continue;
        seen.add(key);
        const h = hubs[key] || (hubs[key] = { kind, slug, url: `${APP_URL}/wine/${key}`, spellings: {}, wines: [] });
        h.spellings[name] = (h.spellings[name] || 0) + 1;
        h.wines.push(w);
      }
    }
  }
  // Show each page under the spelling used most often ("Cabernet Sauvignon", not "cabernet sauvignon")
  for (const h of Object.values(hubs)) {
    h.name = Object.entries(h.spellings).sort((a, b) => b[1] - a[1])[0][0];
    delete h.spellings;
  }
  return hubs;
}
__name(build_hubs, "build_hubs");

// The bigger pages of one kind, most wines first (used for the "browse by" links)
function big_hubs(hubs, kind) {
  return Object.values(hubs).filter(h => h.kind === kind && h.wines.length >= HUB_MIN_WINES)
    .sort((a, b) => b.wines.length - a.wines.length || a.name.localeCompare(b.name));
}
__name(big_hubs, "big_hubs");

/* ── A short guide on each grape, region and country page ───────
   Without these, every hub page was the same template sentence plus wine cards,
   and Google crawled them and chose not to index them. Each guide is hand-written
   (no database reads) and sits above the wine list.
   Key: "<kind>-<slug>", as in the page address. "related" lists other hub pages to
   link to; a link only shows if that page exists with HUB_MIN_WINES or more wines.
   A hub with no entry here just shows no guide, so add one when a new hub
   appears in the sitemap.                                                   */
// When the guide text below last changed (feeds the sitemap's <lastmod>). Update it when you edit a guide.
const HUB_GUIDES_UPDATED = "2026-12-01";
const HUB_GUIDES = {
  // Grapes
  "grape-chardonnay": { text: "Chardonnay is the world’s most widely grown white grape, and one of the most adaptable. In its home of Burgundy it makes everything from steely, unoaked Chablis to rich Meursault, and it is one of the three main grapes of Champagne. Warmer places such as Australia and California tend to give riper, fuller wines, and oak ageing adds the buttery, vanilla and toasty notes many people associate with it. Unoaked versions taste of green apple, lemon and pear.", related: ["region-burgundy", "region-champagne", "region-margaret-river"] },
  "grape-shiraz": { text: "Shiraz and Syrah are the same grape. “Shiraz” is the name used in Australia and South Africa, and on a label it usually signals a riper, fuller style: blackberry, plum, black pepper, liquorice and sometimes chocolate. The Barossa Valley is famous for it, with some of the oldest Shiraz vines in the world. It loves barbecued and roasted meat.", related: ["grape-syrah", "region-barossa-valley", "region-south-australia", "country-australia"] },
  "grape-cabernet-sauvignon": { text: "Cabernet Sauvignon is a thick-skinned, late-ripening red grape that gives deep colour, firm tannins and flavours of blackcurrant, cedar and graphite. It is the backbone of the great Left Bank Bordeaux blends, usually alongside Merlot, and it ages well. Coonawarra and Margaret River in Australia, Napa Valley in California and Chile’s Maipo Valley are all known for it, and Coonawarra versions often have a hint of mint.", related: ["region-bordeaux", "grape-merlot", "region-coonawarra", "region-margaret-river"] },
  "grape-pinot-noir": { text: "Pinot Noir is a thin-skinned, notoriously fussy red grape that does best in cool places. It makes light to medium-bodied wines with soft tannins and flavours of red cherry, raspberry and strawberry, turning earthy and savoury with age. Red Burgundy is its classic home; New Zealand, Oregon and Germany (as Spätburgunder) make fine examples too, and it is one of the main grapes in Champagne.", related: ["region-burgundy", "region-champagne", "country-new-zealand"] },
  "grape-malbec": { text: "Malbec started out in Cahors in south-west France, but Argentina made it famous. In the high, sunny vineyards of Mendoza it gives deep purple wines with plum, blackberry and violet flavours and soft, round tannins, which makes it an easy match for steak. French Cahors is usually darker and more rustic.", related: ["region-mendoza", "country-argentina"] },
  "grape-sauvignon-blanc": { text: "Sauvignon Blanc is an aromatic white grape with high, refreshing acidity. Marlborough in New Zealand made the zingy style famous, with gooseberry, passion fruit and cut grass. The Loire Valley (Sancerre and Pouilly-Fumé) is more restrained, with citrus and a flinty edge, and in Bordeaux it is often blended with Sémillon. It is a classic match for goat’s cheese and seafood.", related: ["region-marlborough", "region-loire-valley", "country-new-zealand"] },
  "grape-merlot": { text: "Merlot is softer, rounder and more plummy than its usual blending partner, Cabernet Sauvignon. It is the main grape on Bordeaux’s Right Bank, in Saint-Émilion and Pomerol, and it is grown almost everywhere wine is made. Expect plum, black cherry and chocolate with gentle tannins, which makes it one of the easiest reds to drink young.", related: ["region-bordeaux", "grape-cabernet-sauvignon"] },
  "grape-pinot-grigio": { text: "Pinot Grigio and Pinot Gris are the same grape. The Italian Pinot Grigio style, mostly from the north-east of Italy, is light, crisp and dry, with lemon, green apple and pear, and is made to be drunk young. In Alsace the same grape (as Pinot Gris) gives richer, spicier and sometimes slightly sweet wines.", related: ["country-italy"] },
  "grape-syrah": { text: "Syrah is the same grape as Australian Shiraz, but the name usually signals a cooler, more savoury style. Its home is the northern Rhône, in Hermitage, Côte-Rôtie and Crozes-Hermitage, where it gives dark fruit, black pepper, olive and smoky, meaty notes. In the southern Rhône it is a blending partner for Grenache and Mourvèdre.", related: ["grape-shiraz", "region-rhone-valley", "grape-grenache"] },
  "grape-tempranillo": { text: "Tempranillo is Spain’s leading red grape, the heart of Rioja and Ribera del Duero. It gives strawberry, cherry and plum, and takes well to oak, picking up vanilla, leather and tobacco notes. On Spanish labels Crianza, Reserva and Gran Reserva tell you how long the wine was aged before release, from youngest to oldest.", related: ["region-rioja", "country-spain", "grape-grenache"] },
  "grape-grenache": { text: "Grenache, Garnacha in Spain, is a red grape that thrives in hot, dry places. It gives juicy red fruit, raspberry and white pepper, with soft tannins and often quite high alcohol. It leads the blend in Châteauneuf-du-Pape and most Côtes du Rhône, is half of the Australian “GSM” blend with Syrah and Mourvèdre, and makes a lot of rosé.", related: ["region-rhone-valley", "grape-syrah", "country-spain"] },
  "grape-riesling": { text: "Riesling is a highly aromatic white grape with racy acidity, made in every style from bone dry to lusciously sweet. Germany and Alsace are its classic homes, and Australia’s Clare and Eden Valleys make famously dry, lime-scented versions. It ages remarkably well, developing honeyed and sometimes petrol-like notes.", related: ["country-australia", "country-france"] },
  "grape-chenin-blanc": { text: "Chenin Blanc is a versatile white grape with high acidity, made dry, off-dry, sweet and sparkling. It comes from the Loire Valley (Vouvray, Savennières) and is South Africa’s most planted grape. Expect apple, quince and honey, with a waxy, rich texture as it ages.", related: ["region-loire-valley", "country-south-africa", "region-western-cape"] },
  "grape-sangiovese": { text: "Sangiovese is Italy’s most planted red grape and the backbone of Chianti, Brunello di Montalcino and Vino Nobile di Montepulciano. It gives sour cherry, tomato leaf and dried herbs, with bright acidity that makes it a natural partner for tomato-based food.", related: ["country-italy"] },
  "grape-primitivo": { text: "Primitivo is the same grape as California’s Zinfandel. In Puglia, in the heel of Italy, it makes ripe, generous reds with dark jammy fruit, spice and often fairly high alcohol, usually at very good value.", related: ["region-puglia", "country-italy"] },
  "grape-viognier": { text: "Viognier is a richly aromatic white grape with apricot, peach and blossom flavours and a soft, full texture. Its home is Condrieu in the northern Rhône, where it is also sometimes added in small amounts to Syrah in Côte-Rôtie.", related: ["region-rhone-valley", "grape-syrah"] },
  "grape-pinotage": { text: "Pinotage is South Africa’s own grape, created in 1925 by crossing Pinot Noir with Cinsault. It gives dark, smoky reds with plum, blackberry and sometimes coffee notes, and ranges from easy-drinking to serious and age-worthy.", related: ["country-south-africa", "region-western-cape"] },
  "grape-carmenere": { text: "Carmenère is an old Bordeaux grape that is now Chile’s signature red. For years Chilean vineyards sold it as Merlot, until it was identified in 1994. It gives soft, dark-fruited wines with a distinctive green pepper and herbal edge.", related: ["country-chile", "grape-merlot"] },

  // Regions
  "region-burgundy": { text: "Burgundy (Bourgogne) in eastern France is the home of Pinot Noir and Chardonnay, and almost all its wines are made from just one of the two. Wines are named after where the grapes grew rather than the grape, and the more specific the place, the higher the tier: regional Bourgogne, then village wines, then Premier Cru and Grand Cru vineyards. Chablis, in the north, is Burgundy’s crisp, unoaked Chardonnay.", related: ["grape-pinot-noir", "grape-chardonnay", "country-france"] },
  "region-margaret-river": { text: "Margaret River sits in the far south-west of Western Australia, cooled by the Indian Ocean on two sides. Its first vineyards were only planted in the late 1960s, yet it is now one of Australia’s best-known regions, especially for elegant Cabernet Sauvignon, polished Chardonnay and crisp Sémillon and Sauvignon Blanc blends.", related: ["region-western-australia", "grape-cabernet-sauvignon", "grape-chardonnay", "country-australia"] },
  "region-loire-valley": { text: "The Loire Valley follows France’s longest river from near the Atlantic deep into the centre of the country, and its cool climate gives fresh wines with lively acidity. Muscadet comes from near the coast, Chenin Blanc from Vouvray and Savennières in the middle, Sauvignon Blanc from Sancerre and Pouilly-Fumé in the east, and light reds from Cabernet Franc in Chinon and Saumur.", related: ["grape-sauvignon-blanc", "grape-chenin-blanc", "country-france"] },
  "region-rioja": { text: "Rioja, in northern Spain along the Ebro river, is the country’s best-known red wine region. Its wines are mostly Tempranillo, often with some Garnacha, and are famous for oak ageing, traditionally in American oak, which brings vanilla and coconut notes. Crianza, Reserva and Gran Reserva on the label show the minimum time the wine spent ageing before release.", related: ["grape-tempranillo", "grape-grenache", "country-spain"] },
  "region-western-australia": { text: "Western Australia is the country’s largest state, but its vineyards are concentrated in the cool, ocean-influenced south-west, in regions such as Margaret River and Great Southern. It makes only a small share of Australia’s wine but has a reputation well above its size, especially for Cabernet Sauvignon, Chardonnay and Riesling.", related: ["region-margaret-river", "country-australia"] },
  "region-barossa-valley": { text: "The Barossa Valley, an hour north-east of Adelaide in South Australia, was settled by German-speaking immigrants in the 1840s. Phylloxera, the pest that wiped out vineyards across Europe, never arrived, so it still has some of the world’s oldest working vines. It is best known for rich, ripe Shiraz, along with Grenache and Mourvèdre.", related: ["grape-shiraz", "region-south-australia", "country-australia"] },
  "region-mendoza": { text: "Mendoza, in the foothills of the Andes, makes the large majority of Argentina’s wine. Its vineyards are among the highest in the world, often over 1,000 metres, with strong sunshine, cool nights and snowmelt for irrigation. It is the home of Argentine Malbec, and also makes good Cabernet Sauvignon and Chardonnay.", related: ["grape-malbec", "country-argentina"] },
  "region-bordeaux": { text: "Bordeaux, around the Gironde estuary in south-west France, is famous for blended wines. On the Left Bank (the Médoc and Graves) red blends are led by Cabernet Sauvignon; on the Right Bank (Saint-Émilion and Pomerol) Merlot leads. White Bordeaux blends Sauvignon Blanc and Sémillon, and Sauternes makes some of the world’s best sweet wine.", related: ["grape-cabernet-sauvignon", "grape-merlot", "grape-sauvignon-blanc", "country-france"] },
  "region-marlborough": { text: "Marlborough, at the north-east tip of New Zealand’s South Island, has long sunny days and cool nights that keep wines fresh and aromatic. Its first vineyards were planted in the 1970s, and its punchy Sauvignon Blanc, full of gooseberry, passion fruit and cut grass, put New Zealand on the world wine map. It also makes good Pinot Noir and sparkling wine.", related: ["grape-sauvignon-blanc", "grape-pinot-noir", "country-new-zealand"] },
  "region-puglia": { text: "Puglia is the heel of Italy’s boot: hot, sunny and long a source of big volumes of wine. Today it is known for ripe, generous reds from Primitivo (the same grape as Zinfandel) and Negroamaro, often at very good value, plus rosé from Salento.", related: ["grape-primitivo", "country-italy"] },
  "region-rhone-valley": { text: "The Rhône Valley in south-east France falls into two parts. The narrow, steep northern Rhône is Syrah country (Hermitage, Côte-Rôtie, Crozes-Hermitage, Saint-Joseph), with Viognier for whites in Condrieu. The broader, hotter south makes blends led by Grenache, from everyday Côtes du Rhône up to Châteauneuf-du-Pape and Gigondas.", related: ["grape-syrah", "grape-grenache", "country-france"] },
  "region-south-australia": { text: "South Australia makes around half of Australia’s wine and is home to many of its best-known regions: the Barossa Valley and McLaren Vale for Shiraz, Coonawarra for Cabernet Sauvignon, the Clare and Eden Valleys for Riesling, and the cooler Adelaide Hills for Chardonnay, Sauvignon Blanc and Pinot Noir.", related: ["region-barossa-valley", "region-coonawarra", "grape-shiraz", "country-australia"] },
  "region-vin-de-france": { text: "Vin de France is not a place but France’s broadest wine category, which replaced Vin de Table in 2010. The grapes can come from anywhere in France and be blended across regions, and unlike most French wine the label may name the grape and vintage. It covers big-brand everyday wines, and also wines from adventurous producers who prefer to work outside the stricter appellation rules.", related: ["country-france"] },
  "region-champagne": { text: "Only sparkling wine made in the Champagne region of north-east France may be called Champagne. Its bubbles come from a second fermentation in the bottle (the traditional method), and long ageing on the yeast gives the classic brioche and toast notes. The main grapes are Chardonnay, Pinot Noir and Pinot Meunier, and most Champagne is a non-vintage blend; “Brut” means dry.", related: ["grape-chardonnay", "grape-pinot-noir", "country-france"] },
  "region-coonawarra": { text: "Coonawarra is a small, cool strip of South Australia’s Limestone Coast, famous for its “terra rossa”: a band of red soil over limestone. It is one of Australia’s top spots for Cabernet Sauvignon, which here tastes of blackcurrant with a characteristic hint of mint or eucalyptus.", related: ["grape-cabernet-sauvignon", "region-south-australia", "country-australia"] },
  "region-western-cape": { text: "The Western Cape, around Cape Town, is where nearly all of South Africa’s wine is made, cooled by breezes off the Atlantic. Its best-known districts include Stellenbosch, Paarl, Franschhoek and Swartland. Chenin Blanc is the most planted grape, alongside Cabernet Sauvignon, Shiraz, Sauvignon Blanc and South Africa’s own Pinotage.", related: ["country-south-africa", "grape-chenin-blanc", "grape-pinotage"] },
  "region-douro": { text: "The Douro Valley in northern Portugal has some of the world’s most dramatic vineyards, terraced into steep slate hillsides above the river. It is the home of port, and increasingly of rich, dry red blends made from native grapes such as Touriga Nacional and Touriga Franca.", related: ["country-portugal"] },

  // Countries
  "country-france": { text: "France is the benchmark for many of the world’s grapes and styles. Most French wine is labelled by where it comes from rather than by grape, under the appellation system (AOC, now AOP), so knowing the regions helps: Bordeaux for Cabernet and Merlot blends, Burgundy for Pinot Noir and Chardonnay, the Rhône for Syrah and Grenache, the Loire for Sauvignon Blanc and Chenin Blanc, and Champagne for sparkling wine.", related: ["region-bordeaux", "region-burgundy", "region-rhone-valley", "region-loire-valley", "region-champagne"] },
  "country-australia": { text: "Australian wine is known for ripe, generous fruit and clear labelling: the grape is usually on the front. Shiraz is its flagship red, from the Barossa Valley and McLaren Vale, alongside Cabernet Sauvignon from Coonawarra and Margaret River and Chardonnay from cooler regions. Many wines blend grapes from different regions, shown on the label as “South Eastern Australia”.", related: ["grape-shiraz", "region-barossa-valley", "region-south-australia", "region-margaret-river"] },
  "country-italy": { text: "Italy grows hundreds of native grape varieties, more than any other country, and makes wine in every one of its regions. Highlights include Sangiovese in Chianti and Brunello, Nebbiolo in Barolo and Barbaresco, Primitivo in Puglia, Pinot Grigio from the north-east and Prosecco from the Veneto. DOC and DOCG on a label show that a wine follows its region’s quality rules.", related: ["grape-pinot-grigio", "region-puglia", "grape-sangiovese", "grape-primitivo"] },
  "country-spain": { text: "Spain has more land under vine than any other country. Tempranillo is its most important red, in Rioja and Ribera del Duero, and Garnacha is grown widely. It also makes Cava (sparkling wine made the same way as Champagne), sherry from Jerez and fresh Albariño from Rías Baixas, and its long-aged Reserva and Gran Reserva reds are often very good value.", related: ["region-rioja", "grape-tempranillo", "grape-grenache"] },
  "country-portugal": { text: "Portugal is best known for port, but its dry wines are some of Europe’s best value. It relies on its own native grapes, such as Touriga Nacional, Touriga Franca and Baga, rather than international ones. Look for rich reds from the Douro and Alentejo, and light, fresh whites from Vinho Verde in the north.", related: ["region-douro"] },
  "country-south-africa": { text: "South Africa has made wine since 1659, almost all of it in the Western Cape around Cape Town. Chenin Blanc is its most planted grape, often called Steen locally, and Pinotage, a cross of Pinot Noir and Cinsault created there in 1925, is its signature red. Stellenbosch is known for Cabernet Sauvignon, and the Swartland for exciting Chenin, Syrah and blends.", related: ["region-western-cape", "grape-chenin-blanc", "grape-pinotage"] },
  "country-chile": { text: "Chile is a long, thin country between the Andes and the cold Pacific, and its vineyards have never been hit by phylloxera. Reds such as Cabernet Sauvignon from the Maipo Valley and Carmenère, its signature grape, sit alongside crisp Sauvignon Blanc and Chardonnay from cool coastal valleys like Casablanca and Leyda. It is a reliable source of good-value wine.", related: ["grape-cabernet-sauvignon", "grape-sauvignon-blanc", "grape-carmenere", "grape-merlot"] },
  "country-argentina": { text: "Argentina is the world’s home of Malbec. Most of its vineyards sit in the dry, sunny foothills of the Andes, mainly in Mendoza, where high altitude keeps nights cool and wines fresh. Look out too for Torrontés, a fragrant, floral white from Salta in the north.", related: ["grape-malbec", "region-mendoza"] },
  "country-new-zealand": { text: "New Zealand’s cool, maritime climate gives wines with vivid fruit and fresh acidity. Sauvignon Blanc from Marlborough makes up most of its exports, Pinot Noir from Central Otago, Martinborough and Marlborough is its leading red, and Chardonnay and aromatic whites do well too. Almost every bottle is sealed with a screwcap.", related: ["region-marlborough", "grape-sauvignon-blanc", "grape-pinot-noir"] },
  "country-united-states": { text: "Wine is made in all fifty US states, but California makes the large majority of it. Napa Valley is famous for powerful Cabernet Sauvignon, Sonoma for Chardonnay and Pinot Noir, and Zinfandel is a Californian speciality. Oregon is known for Pinot Noir and Washington State for Cabernet, Merlot and Riesling.", related: ["grape-cabernet-sauvignon", "grape-chardonnay", "grape-pinot-noir"] },
  "country-germany": { text: "Germany is the home of Riesling, made from bone dry (trocken) to richly sweet, and its steep riverside vineyards in the Mosel and Rheingau are among the most northerly in the world. It also makes increasingly good Pinot Noir, called Spätburgunder.", related: ["grape-riesling", "grape-pinot-noir"] }
};

function hub_guide(hub, hubs) {
  const g = HUB_GUIDES[hub.kind + "-" + hub.slug];
  if (!g) return "";
  const heading = hub.kind === "grape" ? `About the ${hub.name} grape` : hub.kind === "country" ? `About wine from ${hub.name}` : `About ${hub.name}`;
  const links = (g.related || []).map(k => hubs[k]).filter(h => h && h !== hub && h.wines.length >= HUB_MIN_WINES)
    .map(h => `<a href="${esc(h.url)}">${esc(h.name)} <span>${h.wines.length}</span></a>`);
  return `<section class="guide"><h2>${esc(heading)}</h2><p>${esc(g.text)}</p>` +
    (links.length ? `<div class="guide-related"><span class="guide-related-label">Related:</span><div class="browse-links">${links.join("")}</div></div>` : "") +
    `</section>`;
}
__name(hub_guide, "hub_guide");

function style_colour(style) {
  const m = { Red: "#8B2439", White: "#C9A34A", "Rosé": "#D4849A", Sparkling: "#B8A44C", Dessert: "#D4A574", Fortified: "#6B3A2A" };
  return m[style] || "#8B2439";
}
__name(style_colour, "style_colour");

function render_intel(e) {
  if (!e) return "";
  const sections = [];
  if (e.summary) sections.push(`<p class="intel-summary">${esc(e.summary)}</p>`);
  if (e.producer_desc) sections.push(`<div class="intel-section"><h3>${esc(e.producer_name || "Producer")}</h3><p>${esc(e.producer_desc)}</p></div>`);
  if (e.blend) sections.push(`<div class="intel-section"><h3>Blend</h3><p>${esc(e.blend)}</p></div>`);
  if (e.tasting_notes) sections.push(`<div class="intel-section"><h3>Tasting Profile</h3><p>${esc(e.tasting_notes)}</p></div>`);
  if (e.region_context) sections.push(`<div class="intel-section"><h3>Region</h3><p>${esc(e.region_context)}</p></div>`);
  if (e.price_context) sections.push(`<div class="intel-section"><h3>Price Context</h3><p>${esc(e.price_context)}</p></div>`);
  if (Array.isArray(e.food_pairings) && e.food_pairings.length) {
    sections.push(`<div class="intel-section"><h3>Food Pairings</h3><div class="intel-pairings">${e.food_pairings.map(p => `<span class="intel-pairing">${esc(String(p))}</span>`).join("")}</div></div>`);
  }
  if (Array.isArray(e.critic_scores) && e.critic_scores.length) {
    sections.push(`<div class="intel-section"><h3>Critic Scores</h3><div class="intel-scores">${e.critic_scores.map(c => `<span class="intel-score"><strong>${esc(String(c.score || ""))}</strong> ${esc(c.source || "")}</span>`).join("")}</div></div>`);
  }
  if (!sections.length) return "";
  return `<div class="intel"><div class="intel-head"><h2>✦ Wine Intel</h2><span class="intel-badge">AI Researched</span></div>${sections.join("")}</div>`;
}
__name(render_intel, "render_intel");

/* ── Which wine pages Google should index ──────────────────────
   A rating on its own makes a very thin page (a name, a score and a photo),
   and Google has been crawling those and choosing not to index them. Lots of
   thin pages can also lower how Google rates the whole site.
   So a wine page is only offered to Google when it is rated AND has some real
   words on it: tasting notes of at least WINE_MIN_NOTES characters, or a
   "Wine Intel" write-up. Other wine pages still work for visitors and still
   pass links on ("noindex, follow"); they are just left out of Google and the
   sitemap until they have more to say.                                     */
const WINE_MIN_NOTES = 40;
function wine_has_intel(enrich) {
  return !!(enrich && (enrich.summary || enrich.tasting_notes));
}
__name(wine_has_intel, "wine_has_intel");
function wine_is_indexable(w, hasIntel) {
  if (w.rating == null) return false;
  const notesLength = String(w.notes || "").trim().length;
  return notesLength >= WINE_MIN_NOTES || !!hasIntel;
}
__name(wine_is_indexable, "wine_is_indexable");

/* ── The same wine tasted more than once ───────────────────────
   When the same wine (same producer, name and vintage) has been scanned
   twice, it gets two pages with near-identical content. Google then picks
   one itself, or indexes neither ("Duplicate" or "Crawled – currently not
   indexed"). So one entry is chosen as the MAIN page and the others point
   their canonical tag at it and are left out of the sitemap.
   Nothing is deleted: every entry keeps its own page for visitors.
   Different vintages are different wines, so they stay separate.          */

// Wines that share this key are the same wine. It is the same text as the
// wine's address (e.g. "louis-jadot-couvent-des-jacobins-2023").
function wine_dedupe_key(w) {
  if (!String(w.name || "").trim()) return null;
  return slugify(wine_plain_name(w)) || null;
}
__name(wine_dedupe_key, "wine_dedupe_key");

// For each group of duplicates, the entry that should be the main page:
// one Google would index (rated, with real words on it) first, then the
// oldest, so the main page stays the same over time.
// intelIds: Set of wine ids with a Wine Intel write-up, or null if unknown.
function wine_primaries(wines, intelIds) {
  const rank = (w) => [
    wine_is_indexable(w, intelIds ? intelIds.has(String(w.id)) : false) ? 0 : 1,
    String(w.created_at || ""),
    String(w.id || "")
  ];
  const better = (a, b) => {   // true if a should be the main page rather than b
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] < rb[i];
    return false;
  };
  const best = new Map();
  for (const w of wines) {
    const key = wine_dedupe_key(w);
    if (!key) continue;
    const current = best.get(key);
    if (!current || better(w, current)) best.set(key, w);
  }
  return best;
}
__name(wine_primaries, "wine_primaries");

// True if this wine is the main page for its group (or has no duplicates)
function wine_is_primary(w, primaries) {
  const key = wine_dedupe_key(w);
  const main = key ? primaries.get(key) : null;
  return !main || String(main.id) === String(w.id);
}
__name(wine_is_primary, "wine_is_primary");

// Up to `max` other wines to suggest on a wine page: same grape first, then the
// same region, then the same country; best rated first. Only main pages, and only
// pages Google is allowed to index, so the links help Google find good pages.
function related_wines(w, wines, intelIds, primaries, max = 6) {
  const selfKey = wine_dedupe_key(w);
  const grapes = new Set(wine_grapes(w).map(slugify).filter(Boolean));
  const region = slugify(wine_main_region(w));
  const country = slugify(w.country);
  const scored = [];
  for (const x of wines) {
    if (String(x.id) === String(w.id)) continue;
    if (selfKey && wine_dedupe_key(x) === selfKey) continue;          // the same wine again
    if (!wine_is_primary(x, primaries)) continue;
    if (intelIds && !wine_is_indexable(x, intelIds.has(String(x.id)))) continue;
    let score = 0;
    if (wine_grapes(x).some(g => grapes.has(slugify(g)))) score += 3;
    if (region && slugify(wine_main_region(x)) === region) score += 2;
    if (country && slugify(x.country) === country) score += 1;
    if (score > 0) scored.push({ x, score });
  }
  scored.sort((a, b) => b.score - a.score
    || (Number(b.x.rating) || 0) - (Number(a.x.rating) || 0)
    || String(b.x.created_at || "").localeCompare(String(a.x.created_at || "")));
  return scored.slice(0, max).map(s => s.x);
}
__name(related_wines, "related_wines");

/* All rated wines in the public cellar (no photos, so a small read), plus the
   ids of wines with a Wine Intel write-up. Used by the sitemap and by every
   wine page (for the duplicate check and the "similar wines" links).
   Kept in Cloudflare's edge cache for PUBLIC_INDEX_TTL seconds, so busy
   pages don't each read the database (kinder to the Supabase Disk IO budget).
   A newly added wine can take up to that long to appear in the suggestions.  */
const PUBLIC_INDEX_TTL = 600;
const PUBLIC_INDEX_FIELDS = "id,name,winery,vintage,created_at,grape,region,country,rating,notes";

async function load_public_wine_index(env, ctx, cellarId) {
  const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
  const cacheKey = cache ? new Request(APP_URL + "/__public-wine-index/v1") : null;
  if (cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const d = await hit.json();
        if (d && Array.isArray(d.wines)) return { wines: d.wines, intelIds: Array.isArray(d.intelIds) ? new Set(d.intelIds) : null };
      }
    } catch (e) { console.warn("wine index: cache read failed:", e.message); }
  }
  const [wines, intelRows] = await Promise.all([
    sb_fetch(env,
      "/wines?cellar_id=eq." + encodeURIComponent(cellarId) + "&rating=not.is.null&select=" + PUBLIC_INDEX_FIELDS + "&order=created_at.desc",
      { prefer: "return=representation" }),
    // Just the ids of wines with a Wine Intel write-up (small read). null if it fails.
    sbAll(env, "/wine_enrichments?select=wine_id&or=(summary.not.is.null,tasting_notes.not.is.null)", 5)
      .catch((e) => { console.warn("wine index: intel lookup failed:", e.message); return null; })
  ]);
  const list = Array.isArray(wines) ? wines : [];
  const ids = Array.isArray(intelRows) ? intelRows.map(r => String(r.wine_id)) : null;
  // Only a complete answer is cached, so a passing hiccup isn't remembered for 10 minutes
  if (cacheKey && ids) {
    const put = cache.put(cacheKey, new Response(JSON.stringify({ wines: list, intelIds: ids }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=" + PUBLIC_INDEX_TTL }
    })).catch((e) => console.warn("wine index: cache write failed:", e.message));
    if (ctx && ctx.waitUntil) ctx.waitUntil(put);
  }
  return { wines: list, intelIds: ids ? new Set(ids) : null };
}
__name(load_public_wine_index, "load_public_wine_index");

// extra (all optional, from the public wine index):
//   primary: the main entry if this wine has been tasted more than once
//   related: other wines to suggest;  grapeHub: { name, url, count } for an "all X wines" link
function render_wine_page(w, enrich, extra = {}) {
  const title = wine_title(w);
  const desc = wine_meta_desc(w, enrich);
  // A duplicate entry points Google at the main entry's page instead of its own
  const primary = (extra.primary && String(extra.primary.id) !== String(w.id)) ? extra.primary : null;
  const pageUrl = wine_url(primary || w);
  const accent = style_colour(w.style);
  const frontUrl = wine_photo_url(w, "front");
  const backUrl = wine_photo_url(w, "back");
  // The page only needs to know whether each photo exists, so it reads the photo's small
  // fingerprint (photo_*_sig) rather than the photo itself. The full photo is still
  // accepted, in case the fingerprint columns haven't been added yet.
  const hasFront = !!(w.photo_front || w.photo_front_sig);
  const hasBack = !!(w.photo_back || w.photo_back_sig);
  const photoHtml = (hasFront || hasBack) ? `<div class="photos">${hasFront ? `<img src="${esc(frontUrl)}" alt="${esc((w.winery||"")+" "+(w.name||""))} front label" loading="lazy" decoding="async"/>` : ""}${hasBack ? `<img src="${esc(backUrl)}" alt="${esc((w.winery||"")+" "+(w.name||""))} back label" loading="lazy" decoding="async"/>` : ""}</div>` : "";
  // Grape, region and country link to the page listing every wine we've rated with that grape/region/country
  const link = (href, text) => href ? `<a href="${esc(href)}">${esc(text)}</a>` : esc(text);
  const grapes = wine_grapes(w);
  const mainRegion = wine_main_region(w);
  const grapeHtml = grapes.length ? grapes.map(g => link(hub_url("grape", g), g)).join(", ") : esc(String(w.grape || ""));
  const details = [
    w.grape   ? ["Grape", grapeHtml] : null,
    w.region  ? ["Region", mainRegion ? link(hub_url("region", mainRegion), String(w.region)) : esc(String(w.region))] : null,
    w.country ? ["Country", link(hub_url("country", String(w.country).trim()), String(w.country))] : null,
    w.vintage ? ["Vintage", esc(String(w.vintage))] : null,
    w.style   ? ["Style", esc(String(w.style))] : null
  ].filter(Boolean).map(([l,v]) => `<div class="detail"><span class="detail-label">${esc(l)}</span><span class="detail-value">${v}</span></div>`).join("");
  // Breadcrumb: Wines › Shiraz › this wine (the middle step is the first grape, if there is one)
  const crumbHub = grapes.length ? { name: grapes[0], url: hub_url("grape", grapes[0]) } : null;
  const crumbs = [
    { name: "Wines", url: APP_URL + "/wines" },
    ...(crumbHub && crumbHub.url ? [crumbHub] : []),
    { name: wine_plain_name(w), url: pageUrl }
  ];
  const crumbHtml = `<nav class="crumbs" aria-label="Breadcrumb">${crumbs.map((c, i) => i < crumbs.length - 1 ? `<a href="${esc(c.url)}">${esc(c.name)}</a>` : `<span>${esc(c.name)}</span>`).join(" › ")}</nav>`;
  const crumbSchema = JSON.stringify({ "@context": "https://schema.org", "@type": "BreadcrumbList",
    "itemListElement": [{ name: "Welds Wine Wisdoms", url: APP_URL + "/" }, ...crumbs].map((c, i) => ({ "@type": "ListItem", "position": i + 1, "name": c.name, "item": c.url })) }).replace(/</g, "\\u003c");
  const ratingHtml = w.rating != null ? `<div class="rating"><span class="rating-num">${w.rating}</span><span class="rating-of">/10</span></div>` : "";
  const notesHtml = w.notes ? `<div class="notes"><h2>Tasting Notes</h2><p>${esc(w.notes)}</p></div>` : "";
  const intelHtml = render_intel(enrich);
  // Product markup only when there is a rating: Google rejects a Product with no
  // review, rating or offer (and unrated pages are kept out of Google anyway).
  const schema = w.rating != null ? JSON.stringify({
    "@context": "https://schema.org", "@type": "Product", "name": wine_plain_name(w),
    "category": "Wine",
    "description": desc.replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"'),
    "brand": w.winery ? { "@type": "Brand", "name": w.winery } : undefined,
    "image": hasFront ? frontUrl : undefined, "url": pageUrl,
    "review": { "@type": "Review",
      "reviewRating": { "@type": "Rating", "ratingValue": w.rating, "bestRating": 10, "worstRating": 0 },
      "author": { "@type": "Organization", "name": "Welds Wine Wisdoms" } }
  }) : "";

  // The H1 is the full name people search for, e.g. "Les Caillottes Sancerre 2025",
  // not just "Sancerre". The producer still shows as the small gold line above.
  const wineryInName = w.winery && String(w.name || "").toLowerCase().startsWith(String(w.winery).toLowerCase());
  const h1Html = `<h1 class="wine-name">` +
    (w.winery && !wineryInName ? `<span class="wine-winery">${esc(w.winery)}</span> ` : "") +
    esc(w.name || "Unnamed Wine") +
    (w.vintage ? ` <span class="wine-vintage">${esc(String(w.vintage))}</span>` : "") +
    `</h1>`;

  // This wine has been tasted more than once: point visitors at the main review too
  const dupeHtml = primary
    ? `<p class="dupe-note">We’ve tasted this wine more than once. <a href="${esc(pageUrl)}">See our main review of ${esc(wine_plain_name(primary))}</a>.</p>`
    : "";

  // "Similar wines we've rated": links that help visitors and Google find more wine pages
  const related = Array.isArray(extra.related) ? extra.related : [];
  const hub = extra.grapeHub;
  const relatedHtml = related.length ? `<section class="related"><h2>Similar wines we’ve rated</h2><ul>${
    related.map(r => `<li><a href="${esc(wine_url(r))}">${esc(wine_plain_name(r))}</a>${r.rating != null ? `<span class="related-score">${esc(String(r.rating))}/10</span>` : ""}</li>`).join("")
  }</ul>${hub ? `<a class="related-all" href="${esc(hub.url)}">All ${esc(String(hub.count))} ${esc(hub.name)} wines we’ve rated →</a>` : ""}</section>` : "";

  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title}${w.rating != null ? ` Review: ${esc(String(w.rating))}/10` : ""} | Welds Wine Wisdoms</title>
<meta name="description" content="${desc}"/>
<meta name="robots" content="${wine_is_indexable(w, wine_has_intel(enrich)) ? "index, follow" : "noindex, follow"}"/>
<link rel="canonical" href="${esc(pageUrl)}"/>
<meta property="og:type" content="article"/><meta property="og:site_name" content="Welds Wine Wisdoms"/>
<meta property="og:title" content="${title}"/><meta property="og:description" content="${desc}"/>
<meta property="og:url" content="${esc(pageUrl)}"/><meta property="og:locale" content="en_GB"/>
<meta property="og:image" content="${hasFront ? esc(frontUrl) : APP_URL + "/og-image.png"}"/>
<meta name="twitter:card" content="summary_large_image"/><meta name="twitter:title" content="${title}"/>
<meta name="twitter:description" content="${desc}"/>
<meta name="twitter:image" content="${hasFront ? esc(frontUrl) : APP_URL + "/og-image.png"}"/>
${schema ? `<script type="application/ld+json">${schema.replace(/</g, "\\u003c")}</script>` : ""}
<script type="application/ld+json">${crumbSchema}</script>
<link rel="icon" href="/favicon.ico" sizes="32x32"/>
<link href="https://fonts.googleapis.com/css2?family=Lora:wght@500;600&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#F9F5F0;color:#2C2420;font-family:Inter,system-ui,sans-serif;min-height:100vh}
.topbar{background:#2C0A16;padding:14px 20px;display:flex;align-items:center;justify-content:space-between}
.topbar a{color:#F5EDE2;text-decoration:none;font-family:Lora,Georgia,serif;font-size:1rem;font-weight:600;letter-spacing:.03em}
.topbar-cta{background:#C9A34A;color:#2C0A16;padding:7px 16px;border-radius:6px;font-size:.8rem;font-weight:600;text-decoration:none;font-family:Inter,sans-serif}
.accent{height:4px;background:${accent}}
.container{max-width:640px;margin:0 auto;padding:24px 20px 60px}
.photos{display:flex;gap:12px;margin-bottom:24px;overflow-x:auto;scroll-snap-type:x mandatory}
.photos img{width:100%;max-width:300px;border-radius:10px;object-fit:cover;scroll-snap-align:start;max-height:400px;border:1px solid rgba(0,0,0,.08)}
.wine-header{margin-bottom:20px}
.wine-winery{font-family:Inter,sans-serif;font-size:.78rem;letter-spacing:.1em;text-transform:uppercase;color:#C9A34A;margin-bottom:4px;font-weight:600}
.wine-name{font-family:Lora,Georgia,serif;font-size:1.6rem;font-weight:600;color:#2C0A16;line-height:1.25}
h1.wine-name{display:block}
h1.wine-name .wine-winery{display:block}
.wine-vintage{font-family:Lora,Georgia,serif;font-size:1.1rem;color:#8B7355;margin-left:2px;font-weight:500}
.dupe-note{background:#fff;border:1px solid rgba(0,0,0,.06);border-left:3px solid #C9A34A;border-radius:8px;padding:10px 14px;font-size:.88rem;color:#5A4E44;margin:0 0 20px}
.dupe-note a{color:#8B2439}
.related{margin-top:28px;padding-top:20px;border-top:1px solid rgba(0,0,0,.08)}
.related h2{font-family:Lora,Georgia,serif;font-size:1rem;font-weight:600;color:#2C0A16;margin-bottom:10px}
.related ul{list-style:none}
.related li{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:44px;border-bottom:1px solid rgba(0,0,0,.05)}
.related li a{color:#2C0A16;text-decoration:none;font-size:.92rem;padding:10px 0}
.related li a:hover{color:#8B2439;text-decoration:underline}
.related-score{flex-shrink:0;background:#2C0A16;color:#F5EDE2;padding:2px 8px;border-radius:4px;font-size:.75rem;font-weight:600}
.related-all{display:inline-block;margin-top:12px;color:#8B2439;font-size:.88rem;font-weight:500;text-decoration:none}
.rating{display:inline-flex;align-items:baseline;gap:2px;background:#2C0A16;color:#F5EDE2;padding:8px 16px;border-radius:8px;margin:12px 0 20px}
.rating-num{font-family:Lora,Georgia,serif;font-size:1.6rem;font-weight:600}
.rating-of{font-family:Inter,sans-serif;font-size:.8rem;color:#C9A34A}
.details{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-bottom:24px}
.detail{background:#fff;border-radius:8px;padding:12px 14px;border:1px solid rgba(0,0,0,.06)}
.detail-label{display:block;font-size:.68rem;letter-spacing:.1em;text-transform:uppercase;color:#8B7355;margin-bottom:3px;font-weight:600}
.detail-value{font-size:.92rem;font-weight:500;color:#2C0A16}
.notes{margin-top:24px;padding-top:20px;border-top:1px solid rgba(0,0,0,.08)}
.notes h2{font-family:Lora,Georgia,serif;font-size:1rem;font-weight:600;color:#2C0A16;margin-bottom:8px}
.notes p{font-size:.92rem;line-height:1.7;color:#5A4E44}
.cta-box{margin-top:32px;background:#2C0A16;border-radius:12px;padding:24px;text-align:center}
.cta-box p{color:#F5EDE2;font-family:Lora,Georgia,serif;font-size:1rem;margin-bottom:14px}
.cta-btn{display:inline-block;background:#C9A34A;color:#2C0A16;padding:12px 28px;border-radius:8px;font-weight:600;text-decoration:none;font-size:.92rem}
.footer{text-align:center;margin-top:40px;font-size:.75rem;color:#8B7355}
.footer a{color:#8B2439;text-decoration:none}
.back{display:inline-flex;align-items:center;gap:4px;color:#8B2439;text-decoration:none;font-size:.85rem;margin-bottom:16px;font-weight:500}
@media(max-width:480px){.photos img{max-width:85vw}.wine-name{font-size:1.3rem}}
.intel{margin-top:28px;padding-top:24px;border-top:1px solid rgba(0,0,0,.08)}
.intel-head{display:flex;align-items:center;gap:6px;margin-bottom:16px}
.intel-head h2{font-family:Lora,Georgia,serif;font-size:1.1rem;font-weight:600;color:#2C0A16}
.intel-badge{font-size:.65rem;letter-spacing:.08em;text-transform:uppercase;color:#C9A34A;font-weight:600;background:#2C0A16;padding:3px 8px;border-radius:4px}
.intel-summary{font-size:.92rem;line-height:1.7;color:#5A4E44;margin-bottom:20px}
.intel-section{margin-bottom:18px}
.intel-section h3{font-family:Inter,sans-serif;font-size:.72rem;letter-spacing:.1em;text-transform:uppercase;color:#8B7355;font-weight:600;margin-bottom:6px}
.intel-section p{font-size:.88rem;line-height:1.65;color:#2C2420}
.intel-pairings{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}
.intel-pairing{background:#fff;border:1px solid rgba(0,0,0,.06);border-radius:6px;padding:6px 12px;font-size:.82rem;color:#2C2420}
.intel-scores{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}
.intel-score{background:#2C0A16;color:#F5EDE2;border-radius:6px;padding:6px 12px;font-size:.82rem}
.intel-score strong{color:#C9A34A}
.crumbs{font-size:.82rem;color:#8B7355;margin-bottom:16px;line-height:1.5}
.crumbs a{color:#8B2439;text-decoration:none;font-weight:500}
.detail-value a{color:inherit;text-decoration:underline;text-decoration-color:#C9A34A;text-underline-offset:3px}
.cta-box .cta-alt{margin:14px 0 0;font-family:Inter,sans-serif;font-size:.85rem}
.cta-box .cta-alt a{color:#E2C070}
</style></head><body>
<div class="topbar"><a href="${APP_URL}">🍷 Welds Wine Wisdoms</a><a class="topbar-cta" href="${APP_URL}/app">Open App</a></div>
<div class="accent"></div>
<div class="container">
${crumbHtml}
<div class="wine-header">
${h1Html}
</div>
${dupeHtml}
${ratingHtml}
${photoHtml}
<div class="details">${details}</div>
${notesHtml}
${intelHtml}
${relatedHtml}
${site_cta()}
${site_footer()}
</div></body></html>`;
}
__name(render_wine_page, "render_wine_page");

// The box at the bottom of every public wine page, pointing at the two scanners
function site_cta() {
  return `<div class="cta-box">
<p>Made with Welds Wine Wisdoms, the free wine label scanner and wine journal</p>
<a class="cta-btn" href="${APP_URL}/wine-label-scanner.html">Try the free wine scanner</a>
<p class="cta-alt"><a href="${APP_URL}/wine-shelf-scanner.html">Or find the best-value wine on a shop shelf →</a></p>
</div>`;
}
__name(site_cta, "site_cta");

function site_footer() {
  return `<div class="footer"><a href="${APP_URL}">weldswine.co.uk</a> · <a href="${APP_URL}/wine-label-scanner.html">Wine label scanner</a> · <a href="${APP_URL}/wine-shelf-scanner.html">Shelf Scanner</a> · <a href="${APP_URL}/shelf-scan-examples.html">Real shelf scans</a> · <a href="${APP_URL}/supermarket-wine-deals.html">Supermarket wine deals</a> · <a href="${APP_URL}/wines">All wines</a> · <a href="${APP_URL}/how-we-judge-value.html">How we judge value</a> · <a href="${APP_URL}/privacy.html">Privacy</a> · <a href="${APP_URL}/terms.html">Terms</a></div>`;
}
__name(site_footer, "site_footer");

// One wine in a list of wines (the /wines page and the grape/region/country pages)
function wine_card(w) {
  const accent = style_colour(w.style);
  const rating = w.rating != null ? `<span class="card-rating">${w.rating}</span>` : "";
  const sub = [w.grape, w.region, w.vintage].filter(Boolean).join(" · ");
  const photo = `<img src="${esc(wine_photo_url(w, "front"))}" alt="${esc(wine_plain_name(w, false))}" loading="lazy" decoding="async" width="80" height="100"/>`;
  return `<a class="card" href="${esc(wine_url(w))}">
<div class="card-photo">${photo}</div>
<div class="card-body"><div class="card-accent" style="background:${accent}"></div>
<div class="card-winery">${esc(w.winery || "")}</div>
<div class="card-name">${esc(w.name || "Unnamed")}</div>
<div class="card-sub">${esc(sub)}</div>
${rating}</div></a>`;
}
__name(wine_card, "wine_card");

// "Browse by grape / region / country" links. `except` is the page being shown, which is left out.
function browse_links(hubs, except) {
  const groups = Object.keys(HUB_KINDS).map(kind => {
    const list = big_hubs(hubs, kind).filter(h => h !== except);
    if (!list.length) return "";
    return `<div class="browse-group"><h2>${HUB_KINDS[kind].plural}</h2><div class="browse-links">${list.map(h => `<a href="${esc(h.url)}">${esc(h.name)} <span>${h.wines.length}</span></a>`).join("")}</div></div>`;
  }).join("");
  return groups ? `<div class="browse">${groups}</div>` : "";
}
__name(browse_links, "browse_links");

function render_wine_list(wines) {
  const cards = wines.map(wine_card).join("");
  const hubs = build_hubs(wines);

  return `<!DOCTYPE html><html lang="en-GB"><head>
<meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Wine Reviews &amp; Ratings — Welds Wine Wisdoms</title>
<meta name="description" content="Browse ${wines.length} wines we have tasted and rated out of 10, with tasting notes, grapes and regions. Made with Welds Wine Wisdoms, a free AI wine label scanner and journal."/>
<meta name="robots" content="index, follow"/>
<link rel="canonical" href="${APP_URL}/wines"/>
<meta property="og:type" content="website"/><meta property="og:site_name" content="Welds Wine Wisdoms"/>
<meta property="og:title" content="Wine Reviews &amp; Ratings — Welds Wine Wisdoms"/>
<meta property="og:description" content="Browse ${wines.length} wines we have tasted and rated out of 10, with tasting notes, grapes and regions."/>
<meta property="og:url" content="${APP_URL}/wines"/>
<meta property="og:image" content="${APP_URL}/og-image.png"/>
<meta name="twitter:card" content="summary_large_image"/>
<link rel="icon" href="/favicon.ico" sizes="32x32"/>
<link href="https://fonts.googleapis.com/css2?family=Lora:wght@500;600&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>${LIST_CSS}</style></head><body>
<div class="topbar"><a href="${APP_URL}">🍷 Welds Wine Wisdoms</a><a class="topbar-cta" href="${APP_URL}/app">Open App</a></div>
<div class="container">
<h1>Wine Reviews &amp; Ratings</h1>
<p class="count">${wines.length} wine${wines.length===1?"":"s"} in our cellar</p>
${browse_links(hubs, null)}
<div class="grid">${cards}</div>
${site_cta()}
${site_footer()}
</div></body></html>`;
}
__name(render_wine_list, "render_wine_list");

// A page listing every wine we've rated with one grape, region or country, best first
function render_hub_page(hub, hubs) {
  const wines = hub.wines.slice().sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || String(b.created_at || "").localeCompare(String(a.created_at || "")));
  const n = wines.length;
  const rated = wines.filter(w => w.rating != null);
  const avg = rated.length ? (rated.reduce((s, w) => s + Number(w.rating), 0) / rated.length).toFixed(1) : null;
  const top = rated[0];
  const bottles = `${n} bottle${n === 1 ? "" : "s"}`;
  const heading = hub.kind === "country" ? `Wines from ${hub.name} we’ve rated` : `${hub.name} wines we’ve rated`;
  const titleBottles = `${n} Bottle${n === 1 ? "" : "s"}`;
  const titleText = hub.kind === "country" ? `Wines from ${hub.name}: ${titleBottles} Rated` : `${hub.name} Wine Reviews: ${titleBottles} Rated`;
  const descText = (`${n} ${hub.kind === "country" ? "wines from " + hub.name : hub.name + " wines"} we have tasted and scored out of 10, best first.` +
    (top ? ` Top scorer: ${wine_plain_name(top)} (${top.rating}/10).` : "") +
    ` Each scanned from the label with our free wine scanner.`).slice(0, 160);
  const intro = `${bottles}${hub.kind === "country" ? " from " + hub.name : " of " + hub.name}, each tasted and given a score out of 10, best first.` +
    (avg ? ` The average score is ${avg}.` : "") +
    (top ? ` The highest scorer so far is <a href="${esc(wine_url(top))}">${esc(wine_plain_name(top))}</a> at ${top.rating}/10.` : "");
  const schema = JSON.stringify({ "@context": "https://schema.org", "@graph": [
    { "@type": "BreadcrumbList", "itemListElement": [
      { "@type": "ListItem", "position": 1, "name": "Welds Wine Wisdoms", "item": APP_URL + "/" },
      { "@type": "ListItem", "position": 2, "name": "Wines", "item": APP_URL + "/wines" },
      { "@type": "ListItem", "position": 3, "name": hub.name, "item": hub.url } ] },
    { "@type": "ItemList", "name": heading.replace("’", "'"), "numberOfItems": n,
      "itemListElement": wines.map((w, i) => ({ "@type": "ListItem", "position": i + 1, "url": wine_url(w), "name": wine_plain_name(w) })) }
  ] }).replace(/</g, "\\u003c");

  return `<!DOCTYPE html><html lang="en-GB"><head>
<meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${esc(titleText)} | Welds Wine Wisdoms</title>
<meta name="description" content="${esc(descText)}"/>
<meta name="robots" content="${n >= HUB_MIN_WINES ? "index, follow" : "noindex, follow"}"/>
<link rel="canonical" href="${esc(hub.url)}"/>
<meta property="og:type" content="website"/><meta property="og:site_name" content="Welds Wine Wisdoms"/>
<meta property="og:title" content="${esc(titleText)}"/><meta property="og:description" content="${esc(descText)}"/>
<meta property="og:url" content="${esc(hub.url)}"/><meta property="og:locale" content="en_GB"/>
<meta property="og:image" content="${APP_URL}/og-image.png"/>
<meta name="twitter:card" content="summary_large_image"/>
<script type="application/ld+json">${schema}</script>
<link rel="icon" href="/favicon.ico" sizes="32x32"/>
<link href="https://fonts.googleapis.com/css2?family=Lora:wght@500;600&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>${LIST_CSS}</style></head><body>
<div class="topbar"><a href="${APP_URL}">🍷 Welds Wine Wisdoms</a><a class="topbar-cta" href="${APP_URL}/app">Open App</a></div>
<div class="container">
<nav class="crumbs" aria-label="Breadcrumb"><a href="${APP_URL}/wines">Wines</a> › <span>${esc(hub.name)}</span></nav>
<h1>${esc(heading)}</h1>
<p class="intro">${intro}</p>
${hub_guide(hub, hubs)}
<div class="grid">${wines.map(wine_card).join("")}</div>
${browse_links(hubs, hub)}
${site_cta()}
${site_footer()}
</div></body></html>`;
}
__name(render_hub_page, "render_hub_page");

// Styles shared by the /wines page and the grape/region/country pages
const LIST_CSS = `
*{margin:0;padding:0;box-sizing:border-box}
body{background:#F9F5F0;color:#2C2420;font-family:Inter,system-ui,sans-serif;min-height:100vh}
.topbar{background:#2C0A16;padding:14px 20px;display:flex;align-items:center;justify-content:space-between}
.topbar a{color:#F5EDE2;text-decoration:none;font-family:Lora,Georgia,serif;font-size:1rem;font-weight:600;letter-spacing:.03em}
.topbar-cta{background:#C9A34A;color:#2C0A16;padding:7px 16px;border-radius:6px;font-size:.8rem;font-weight:600;text-decoration:none;font-family:Inter,sans-serif}
.container{max-width:720px;margin:0 auto;padding:28px 20px 60px}
h1{font-family:Lora,Georgia,serif;font-size:1.6rem;font-weight:600;color:#2C0A16;margin-bottom:4px}
.count{font-size:.85rem;color:#8B7355;margin-bottom:24px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px}
.card{display:flex;background:#fff;border-radius:10px;overflow:hidden;text-decoration:none;color:inherit;border:1px solid rgba(0,0,0,.06);transition:box-shadow .15s}
.card:hover{box-shadow:0 4px 16px rgba(44,20,36,.1)}
.card-photo{width:80px;min-height:100px;flex-shrink:0;overflow:hidden;display:flex;align-items:center;justify-content:center;background:#f4f0eb}
.card-photo img{width:100%;height:100%;object-fit:cover}
.card-nophoto{width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:1.6rem}
.card-body{flex:1;padding:12px 14px;position:relative;padding-left:18px}
.card-accent{position:absolute;left:0;top:8px;bottom:8px;width:3px;border-radius:2px}
.card-winery{font-size:.68rem;letter-spacing:.1em;text-transform:uppercase;color:#C9A34A;font-weight:600}
.card-name{font-family:Lora,Georgia,serif;font-size:.95rem;font-weight:600;color:#2C0A16;margin:2px 0 4px;line-height:1.3}
.card-sub{font-size:.78rem;color:#8B7355;line-height:1.4}
.card-rating{display:inline-block;background:#2C0A16;color:#F5EDE2;padding:2px 8px;border-radius:4px;font-size:.75rem;font-weight:600;margin-top:6px}
.footer{text-align:center;margin-top:40px;font-size:.75rem;color:#8B7355}
.footer a{color:#8B2439;text-decoration:none}
.cta-box{margin-top:32px;background:#2C0A16;border-radius:12px;padding:24px;text-align:center}
.cta-box p{color:#F5EDE2;font-family:Lora,Georgia,serif;font-size:1rem;margin-bottom:14px}
.cta-btn{display:inline-block;background:#C9A34A;color:#2C0A16;padding:12px 28px;border-radius:8px;font-weight:600;text-decoration:none;font-size:.92rem}
@media(max-width:480px){.grid{grid-template-columns:1fr}h1{font-size:1.3rem}}
.crumbs{font-size:.82rem;color:#8B7355;margin-bottom:14px}
.crumbs a{color:#8B2439;text-decoration:none;font-weight:500}
.intro{font-size:.95rem;line-height:1.65;color:#5A4E44;margin:8px 0 24px;max-width:38rem}
.intro a{color:#8B2439}
.browse{margin:8px 0 28px;display:grid;gap:16px}
.grid + .browse{margin-top:32px}
.browse-group h2{font-family:Inter,sans-serif;font-size:.72rem;letter-spacing:.1em;text-transform:uppercase;color:#8B7355;font-weight:600;margin-bottom:8px}
.browse-links{display:flex;flex-wrap:wrap;gap:8px}
.browse-links a{display:inline-flex;align-items:center;gap:6px;min-height:36px;padding:0 12px;background:#fff;border:1px solid rgba(0,0,0,.08);border-radius:18px;font-size:.84rem;color:#2C0A16;text-decoration:none}
.browse-links a:hover{border-color:#C9A34A}
.browse-links span{font-size:.72rem;color:#8B7355}
.cta-box .cta-alt{margin:14px 0 0;font-family:Inter,sans-serif;font-size:.85rem}
.cta-box .cta-alt a{color:#E2C070}
.guide{background:#fff;border:1px solid rgba(0,0,0,.06);border-left:3px solid #C9A34A;border-radius:10px;padding:18px 20px;margin:0 0 28px}
.guide h2{font-family:Lora,Georgia,serif;font-size:1.1rem;font-weight:600;color:#2C0A16;margin-bottom:8px}
.guide p{font-size:.93rem;line-height:1.7;color:#4A3F37}
.guide-related{margin-top:14px;display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.guide-related-label{font-size:.72rem;letter-spacing:.1em;text-transform:uppercase;color:#8B7355;font-weight:600}
@media(max-width:480px){.guide{padding:16px}}
`;

// When the public Shelf Scanner page (wine-shelf-scanner.html) last changed. Update it when you edit that page.
const SHELF_PAGE_UPDATED = "2026-12-05";
// When the public wine label scanner page (wine-label-scanner.html) last changed. Update it when you edit that page.
const LABEL_PAGE_UPDATED = "2026-12-04";
// When the home page (index.html) last changed. Update it when you change that wording.
// (The app itself is app.html at /app; it is kept out of Google, so it isn't in the sitemap.)
const HOME_PAGE_UPDATED = "2026-12-05";
// When the supermarket wine deals page (supermarket-wine-deals.html) last changed. Update it when you edit that page.
const DEALS_PAGE_UPDATED = "2026-12-05";
// When privacy.html, terms.html and how-we-judge-value.html last changed. Update it when you edit any of them.
const POLICY_PAGES_UPDATED = "2026-12-04";
// When the real shelf scan pages (shelf-scan-examples.html, best-value-wine-sainsburys.html,
// best-value-wine-asda.html, best-value-wine-aldi.html) last changed. Update it when you edit any of them.
const EXAMPLE_PAGES_UPDATED = "2026-12-05";
// Google ignores <changefreq> and <priority>, so they are left out. It does use <lastmod>,
// but only trusts it if it is accurate, so each date is when that page really last changed.
// intelIds: a Set of wine ids that have a Wine Intel write-up, or null if that
// couldn't be read (then every rated wine is listed, as before, rather than none).
function render_sitemap(wines, intelIds = null) {
  const today = new Date().toISOString().slice(0, 10);
  const day = (w) => w.created_at ? w.created_at.slice(0, 10) : today;
  const newest = (list) => list.length ? list.map(day).sort().pop() : today;
  const url = (loc, lastmod) => `  <url><loc>${esc(loc)}</loc><lastmod>${lastmod}</lastmod></url>`;
  // Only the wine pages that say "index" (see wine_is_indexable) go in the sitemap
  // A wine tasted more than once is listed once, under its main page (see wine_primaries)
  const primaries = wine_primaries(wines, intelIds);
  const listed = (intelIds ? wines.filter(w => wine_is_indexable(w, intelIds.has(String(w.id)))) : wines)
    .filter(w => wine_is_primary(w, primaries));
  const entries = listed.map(w => url(wine_url(w), day(w))).join("\n");
  // Grape, region and country pages with enough wines to be worth showing in Google
  const hubs = build_hubs(wines);
  // A hub page changes when a wine is added, or when its guide text is edited
  const hubDay = (h) => {
    const d = newest(h.wines);
    return HUB_GUIDES[h.kind + "-" + h.slug] && HUB_GUIDES_UPDATED > d ? HUB_GUIDES_UPDATED : d;
  };
  const hubEntries = Object.keys(HUB_KINDS).flatMap(kind => big_hubs(hubs, kind)).map(h => url(h.url, hubDay(h))).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${url(APP_URL + "/", HOME_PAGE_UPDATED)}
${url(APP_URL + "/wine-label-scanner.html", LABEL_PAGE_UPDATED)}
${url(APP_URL + "/wine-shelf-scanner.html", SHELF_PAGE_UPDATED)}
${url(APP_URL + "/supermarket-wine-deals.html", DEALS_PAGE_UPDATED)}
${url(APP_URL + "/shelf-scan-examples.html", EXAMPLE_PAGES_UPDATED)}
${url(APP_URL + "/best-value-wine-sainsburys.html", EXAMPLE_PAGES_UPDATED)}
${url(APP_URL + "/best-value-wine-asda.html", EXAMPLE_PAGES_UPDATED)}
${url(APP_URL + "/best-value-wine-aldi.html", EXAMPLE_PAGES_UPDATED)}
${url(APP_URL + "/how-we-judge-value.html", POLICY_PAGES_UPDATED)}
${url(APP_URL + "/privacy.html", POLICY_PAGES_UPDATED)}
${url(APP_URL + "/terms.html", POLICY_PAGES_UPDATED)}
${url(APP_URL + "/wines", newest(wines))}
${hubEntries}
${entries}
</urlset>`;
}
__name(render_sitemap, "render_sitemap");

function render_404() {
  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Wine not found — Welds Wine Wisdoms</title>
<meta name="robots" content="noindex"/>
<link rel="icon" href="/favicon.ico" sizes="32x32"/>
<link href="https://fonts.googleapis.com/css2?family=Lora:wght@600&family=Inter:wght@400;500&display=swap" rel="stylesheet">
<style>*{margin:0;padding:0;box-sizing:border-box}body{background:#F9F5F0;font-family:Inter,system-ui,sans-serif;display:flex;flex-direction:column;min-height:100vh}
.topbar{background:#2C0A16;padding:14px 20px}.topbar a{color:#F5EDE2;text-decoration:none;font-family:Lora,Georgia,serif;font-size:1rem;font-weight:600}
.content{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px 24px;text-align:center}
h1{font-family:Lora,Georgia,serif;font-size:1.8rem;color:#2C0A16;margin:16px 0 8px}
p{color:#8B7355;font-size:.95rem;margin-bottom:20px}
a.btn{background:#8B2439;color:#F5EDE2;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;font-size:.9rem}</style>
</head><body><div class="topbar"><a href="${APP_URL}">🍷 Welds Wine Wisdoms</a></div>
<div class="content"><div style="font-size:3rem">🍷</div><h1>Wine not found</h1><p>This bottle may have been drunk or removed from the cellar.</p>
<a class="btn" href="${APP_URL}/wines">Browse all wines</a></div></body></html>`;
}
__name(render_404, "render_404");
/* ═══════════════════════════════════════════════════════════════ */

var worker_default = {
  // Cloudflare cron (wrangler.toml [triggers]): scan alerts and the daily summary
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledJobs(env));
  },
  async fetch(request, env, ctx) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Scan-Place",
      "Access-Control-Allow-Methods": "POST, GET, PUT, DELETE, PATCH, OPTIONS",
      "Content-Type": "application/json"
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);

    /* ═══════════════════════════════════════════════════════════
       PUBLIC WINE PAGES (SEO)
       Remove or comment out this block to disable public pages.
       ═══════════════════════════════════════════════════════════ */
    const htmlHeaders = { "Content-Type": "text/html;charset=UTF-8", "Cache-Control": "public, max-age=3600, s-maxage=86400" };
    const CELLAR_ID = "8c1f5417-b9c7-49e3-915d-f9239cf48ff2";
    const PUBLIC_WINE_FIELDS = "id,name,winery,vintage,country,region,grape,style,rating,notes,photo_front,photo_back,created_at";
    // Same, but with each photo's small fingerprint instead of the photo itself (much less database work)
    const PUBLIC_WINE_FIELDS_SIG = PUBLIC_WINE_FIELDS.replace("photo_front,photo_back", "photo_front_sig,photo_back_sig");
    const LIST_WINE_FIELDS = "id,name,winery,vintage,country,region,grape,style,rating,created_at";
    const PLACEHOLDER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="200" viewBox="0 0 160 200"><rect width="160" height="200" fill="#F4F0EB"/><path d="M62 58h36v22a18 18 0 0 1-36 0z" fill="#8B2439"/><rect x="78" y="98" width="4" height="30" fill="#8B2439"/><rect x="66" y="128" width="28" height="4" rx="2" fill="#8B2439"/></svg>';

    // ── GET /robots.txt ──────────────────────────────────────
    if (url.pathname === "/robots.txt" && request.method === "GET") {
      return new Response("User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: https://weldswine.co.uk/sitemap.xml\n", { headers: { "Content-Type": "text/plain", "Cache-Control": "public, max-age=86400" } });
    }

    // ── GET /wine/<name>-<id> — individual wine page ─────────
    const wineMatch = url.pathname.match(/^\/wine\/([^/]+)$/);
    // Which wine the address points at: the id on the end of /wine/<name>-<id>,
    // or the whole of an old-style /wine/<id>. (A badly encoded address gives "".)
    let wineSegment = "";
    if (wineMatch) { try { wineSegment = decodeURIComponent(wineMatch[1]); } catch (e) { wineSegment = ""; } }
    const wineIdTail = wineSegment.match(WINE_PATH);
    const wineIdFromPath = wineIdTail ? wineIdTail[1] : wineSegment;

    // GET /wine/:id?photo=front|back -- label image bytes (query param keeps it
    // under the same Worker route that already serves /wine/:id)
    const photoSide = (wineMatch && request.method === "GET") ? url.searchParams.get("photo") : null;
    // Note: Search Console lists these photo addresses under "Crawled – currently not
    // indexed". That is expected: they are images, not pages, so they can never be indexed
    // as pages (validation will always "fail"). Real label photos can still appear in
    // Google Images. Only the stand-in glass picture is kept out of Google.
    if (photoSide === "front" || photoSide === "back") {
      const svgHeaders = { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600", "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff" };
      try {
        const encId = encodeURIComponent(wineIdFromPath);
        const col = "photo_" + photoSide;
        // EDGE CACHE: photos are served from Cloudflare's cache where possible, so
        // Google, social previews and visitors don't each read the photo from the database.
        // First a tiny read of the photo's fingerprint: it changes whenever the photo
        // changes, so a cached copy is never out of date.
        let sig = null; // null = unknown (fingerprint column not added yet): skip the cache
        try {
          const sigRows = await sb_fetch(env,
            "/wines?id=eq." + encId + "&cellar_id=eq." + CELLAR_ID + "&select=" + col + "_sig",
            { prefer: "return=representation" });
          sig = (sigRows && sigRows[0] && sigRows[0][col + "_sig"]) || "";
        } catch (e) { sig = null; }
        if (sig === "") return new Response(PLACEHOLDER_SVG, { status: 200, headers: svgHeaders }); // no such wine or photo
        const edgeCache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
        const cacheKey = (sig && edgeCache) ? new Request(url.origin + "/__label-photo-cache/" + encId + "/" + photoSide + "/" + sig) : null;
        if (cacheKey) {
          const hit = await edgeCache.match(cacheKey);
          if (hit) return hit;
        }
        const rows = await sb_fetch(env,
          "/wines?id=eq." + encId + "&cellar_id=eq." + CELLAR_ID + "&select=" + col,
          { prefer: "return=representation" });
        const uri = (rows && rows[0] && rows[0][col]) || "";
        // Only real photo types are served (never SVG or HTML, which could run scripts on this site)
        const m = uri.match(/^data:(image\/(?:jpeg|png|webp));base64,(.*)$/i) || uri.match(/^data:(image\/jpg);base64,(.*)$/i);
        if (!m) return new Response(PLACEHOLDER_SVG, { status: 200, headers: svgHeaders });
        const bin = atob(m[2]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const photoResponse = new Response(bytes, { status: 200, headers: {
          "Content-Type": m[1].toLowerCase() === "image/jpg" ? "image/jpeg" : m[1].toLowerCase(),
          "Cache-Control": "public, max-age=31536000, immutable",
          "CDN-Cache-Control": "public, max-age=31536000",
          "X-Content-Type-Options": "nosniff"
        } });
        if (cacheKey) {
          const save = edgeCache.put(cacheKey, photoResponse.clone()).catch((e) => console.warn("photo cache put failed:", e.message));
          if (ctx && ctx.waitUntil) ctx.waitUntil(save);
        }
        return photoResponse;
      } catch (e) {
        console.error("wine photo error:", e.message);
        return new Response(PLACEHOLDER_SVG, { status: 200, headers: svgHeaders });
      }
    }

    // ── GET /wine/grape-shiraz, /wine/region-rioja, /wine/country-france ──
    // (An address ending in a wine id is always a wine, even if the wine's name starts with "grape")
    const hubMatch = (wineMatch && !wineIdTail && request.method === "GET") ? wineSegment.match(HUB_PATH) : null;
    if (hubMatch) {
      try {
        const wines = await sb_fetch(env,
          "/wines?cellar_id=eq." + CELLAR_ID + "&rating=not.is.null&select=" + LIST_WINE_FIELDS + "&order=created_at.desc",
          { prefer: "return=representation" });
        const hubs = build_hubs(wines || []);
        const hub = hubs[hubMatch[1] + "-" + hubMatch[2]];
        if (!hub) return new Response(render_404(), { status: 404, headers: htmlHeaders });
        return new Response(render_hub_page(hub, hubs), { status: 200, headers: htmlHeaders });
      } catch (e) {
        console.error("public hub page error:", e.message);
        return new Response(render_404(), { status: 500, headers: htmlHeaders });
      }
    }

    if (wineMatch && request.method === "GET") {
      if (!wineIdFromPath) return new Response(render_404(), { status: 404, headers: htmlHeaders });
      // EDGE CACHE (Supabase Disk IO): crawlers and visitors opened these pages ~1,500
      // times, and each visit read wines + wine_enrichments with the service key. The
      // page is the same for everyone (it never reads cookies, the Authorization header
      // or anything personal), so the finished page (or its 301 redirect) is kept in
      // Cloudflare's cache for an hour, keyed on the full address.
      // Trade-off: an edited wine can take up to an hour to show on its public page.
      const pageCache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
      const pageCacheKey = pageCache ? new Request(url.href, { method: "GET" }) : null;
      if (pageCacheKey) {
        try {
          const hit = await pageCache.match(pageCacheKey);
          if (hit) return hit;
        } catch (e) { console.warn("wine page: cache read failed:", e.message); }
      }
      const cachePage = (resp) => {
        if (pageCacheKey && (resp.status === 200 || resp.status === 301)) {
          resp.headers.set("Cache-Control", "public, max-age=3600, s-maxage=3600");
          const put = pageCache.put(pageCacheKey, resp.clone()).catch((e) => console.warn("wine page: cache write failed:", e.message));
          if (ctx && ctx.waitUntil) ctx.waitUntil(put);
        }
        return resp;
      };
      try {
        const encId = encodeURIComponent(wineIdFromPath);
        // Started now, used below: the duplicate check and the "similar wines" links.
        // Any problem just means the page shows without them.
        const indexPromise = load_public_wine_index(env, ctx, CELLAR_ID)
          .catch((e) => { console.warn("wine page: index unavailable:", e.message); return null; });
        const [rows, enrichRows] = await Promise.all([
          sb_fetch(env,
            "/wines?id=eq." + encId + "&cellar_id=eq." + CELLAR_ID + "&select=" + PUBLIC_WINE_FIELDS_SIG,
            { prefer: "return=representation" })
            // Fingerprint columns not added yet? Fall back to the old (heavier) read.
            .catch((e) => /photo_(front|back)_sig/.test(e.message || "")
              ? sb_fetch(env, "/wines?id=eq." + encId + "&cellar_id=eq." + CELLAR_ID + "&select=" + PUBLIC_WINE_FIELDS, { prefer: "return=representation" })
              : Promise.reject(e)),
          sb_fetch(env,
            "/wine_enrichments?wine_id=eq." + encId + "&select=summary,producer_name,producer_desc,blend,tasting_notes,food_pairings,critic_scores,region_context,price_context",
            { prefer: "return=representation" }).catch(() => [])
        ]);
        if (!rows || !rows.length) return new Response(render_404(), { status: 404, headers: htmlHeaders });
        const w = rows[0];
        // Old address (/wine/<id>) or an out-of-date name: send people and Google to the right address.
        // A permanent (301) redirect tells Google to move the page's ranking to the new address.
        const canonical = new URL(wine_url(w));
        if (canonical.pathname !== url.pathname) {
          return cachePage(new Response(null, { status: 301, headers: { "Location": canonical.href + url.search, "Cache-Control": "public, max-age=3600" } }));
        }
        const enrich = (enrichRows && enrichRows.length) ? enrichRows[0] : null;
        const extra = {};
        const index = await indexPromise;
        if (index && index.wines.length) {
          const primaries = wine_primaries(index.wines, index.intelIds);
          const key = wine_dedupe_key(w);
          const main = key ? primaries.get(key) : null;
          if (main && String(main.id) !== String(w.id)) extra.primary = main;
          extra.related = related_wines(w, index.wines, index.intelIds, primaries);
          // "All N Shiraz wines" link, when that grape has its own page in Google
          const firstGrape = wine_grapes(w)[0];
          if (firstGrape) {
            const g = slugify(firstGrape);
            const count = index.wines.filter(x => wine_grapes(x).some(y => slugify(y) === g)).length;
            if (count >= HUB_MIN_WINES) extra.grapeHub = { name: firstGrape, url: hub_url("grape", firstGrape), count };
          }
        }
        return cachePage(new Response(render_wine_page(w, enrich, extra), { status: 200, headers: { ...htmlHeaders } }));
      } catch (e) {
        console.error("public wine page error:", e.message);
        return new Response(render_404(), { status: 500, headers: htmlHeaders });
      }
    }

    // ── GET /wines — wine listing page ─────────────────────
    if (url.pathname === "/wines" && request.method === "GET") {
      try {
        const wines = await sb_fetch(env,
          "/wines?cellar_id=eq." + CELLAR_ID + "&rating=not.is.null&select=" + LIST_WINE_FIELDS + "&order=created_at.desc",
          { prefer: "return=representation" });
        return new Response(render_wine_list(wines || []), { status: 200, headers: htmlHeaders });
      } catch (e) {
        console.error("public wine list error:", e.message);
        return new Response(render_wine_list([]), { status: 200, headers: htmlHeaders });
      }
    }

    // ── GET /sitemap.xml — dynamic sitemap ─────────────────
    if (url.pathname === "/sitemap.xml" && request.method === "GET") {
      try {
        // The sitemap is a file for search engines, not a page, so ask Google not to list it as one
        const sitemapHeaders = { "Content-Type": "application/xml;charset=UTF-8", "X-Robots-Tag": "noindex", "Cache-Control": "public, max-age=3600, s-maxage=86400" };
        // Same list the wine pages use (shared edge cache), so the sitemap and the
        // pages' canonical tags always agree on which entry is the main page
        const { wines, intelIds } = await load_public_wine_index(env, ctx, CELLAR_ID);
        return new Response(render_sitemap(wines || [], intelIds), { status: 200, headers: sitemapHeaders });
      } catch (e) {
        console.error("sitemap error:", e.message);
        return new Response(render_sitemap([]), { status: 200, headers: { "Content-Type": "application/xml;charset=UTF-8", "X-Robots-Tag": "noindex" } });
      }
    }
    /* ═══════════════════════════════════════════════════════════
       END PUBLIC WINE PAGES
       ═══════════════════════════════════════════════════════════ */

    /* ═══════════════════════════════════════════════════════════
       ACCESS REQUEST (public, no auth)
       ═══════════════════════════════════════════════════════════ */
    if (url.pathname.endsWith("/api/access-request") && request.method === "POST") {
      if (!origin_ok(request)) return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: cors });
      let body;
      try { body = await request.json(); } catch { return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors }); }
      const { name: rawReqName, email: rawReqEmail, message: rawReqMessage } = body || {};
      // Keep it short: this name goes into a confirmation email to the given address
      const name = String(rawReqName || "").trim().slice(0, 80);
      const email = String(rawReqEmail || "").trim().slice(0, 200);
      const message = rawReqMessage ? String(rawReqMessage).trim().slice(0, 1000) : null;
      if (!name || !email) return new Response(JSON.stringify({ error: "name and email required" }), { status: 400, headers: cors });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return new Response(JSON.stringify({ error: "Invalid email" }), { status: 400, headers: cors });
      try {
        await sb_fetch(env, "/access_requests", {
          method: "POST",
          body: { name, email, message: message || null, status: "pending" },
          prefer: "return=minimal",
          headers: { Prefer: "return=minimal" }
        });
        // Notify admin via push (to all admin subscriptions)
        try {
          // Find admin user IDs
          const admins = await sb_fetch(env, "/profiles?is_admin=eq.true&select=id", { prefer: "return=representation" });
          if (admins && admins.length) {
            for (const admin of admins) {
              const adminSubs = await sb_fetch(env, "/push_subscriptions?user_id=eq." + admin.id + "&select=subscription", { prefer: "return=representation" }) || [];
              const payload = JSON.stringify({
                title: "\u{1F514} New access request",
                body: name + " (" + email + ") wants to join",
                url: APP_URL + "/app?admin=requests",
                tag: "access-request"
              });
              for (const row of adminSubs) {
                if (row.subscription) await send_push(env, row.subscription, payload).catch(() => {});
              }
            }
          }
        } catch (e) { console.warn("access-request push notify failed:", e.message); }
        // Also try email notify
        try {
          const admins = await sb_fetch(env, "/profiles?is_admin=eq.true&select=id", { prefer: "return=representation" });
          if (admins && admins.length) {
            const adminUsers = [];
            for (const a of admins) {
              const uRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${a.id}`, {
                headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
              });
              if (uRes.ok) { const u = await uRes.json(); if (u.email) adminUsers.push(u.email); }
            }
            if (!adminUsers.length) console.error("access-request: no admin email found — check profiles.is_admin is true for your account");
            for (const adminEmail of adminUsers) {
              const { subject, html } = templates.access_request_notify(name, email, message);
              await sendEmail(env, { to: adminEmail, subject, html })
                .catch((err) => console.error("access-request: admin email to " + adminEmail + " failed:", err.message));
            }
          } else {
            console.error("access-request: no admin found — set profiles.is_admin = true for your account");
          }
        } catch (e) { console.error("access-request email notify failed:", e.message); }
        // Confirmation email to the person who asked for access
        let confirmationSent = true;
        let confirmationError = null;
        try {
          const { subject, html } = templates.access_request_received(name);
          await sendEmail(env, { to: email, subject, html });
        } catch (e) {
          confirmationSent = false;
          confirmationError = e.message === "RESEND_KEY_NOT_SET" ? "RESEND_API_KEY secret is not set in Cloudflare" : e.message;
          console.error("access-request: confirmation email to " + email + " failed:", e.message);
        }
        return new Response(JSON.stringify({ ok: true, confirmation_sent: confirmationSent, confirmation_error: confirmationError }), { status: 200, headers: cors });
      } catch (e) {
        console.error("access-request error:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    /* ═══════════════════════════════════════════════════════════
       ADMIN API — all routes require verified admin
       ═══════════════════════════════════════════════════════════ */

    // ── GET /api/admin/requests — list pending access requests ──
    if (url.pathname.endsWith("/api/admin/requests") && request.method === "GET") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        const rows = await sb_fetch(env, "/access_requests?status=eq.pending&order=created_at.desc&select=id,name,email,message,created_at", { prefer: "return=representation" });
        return new Response(JSON.stringify(rows || []), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── DELETE /api/admin/requests/:id — dismiss a request ──────
    if (url.pathname.match(/\/api\/admin\/requests\/[^/]+$/) && request.method === "DELETE") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      const reqId = url.pathname.split("/").pop();
      try {
        await sb_fetch(env, "/access_requests?id=eq." + encodeURIComponent(reqId), {
          method: "PATCH",
          body: { status: "dismissed" },
          prefer: "return=minimal",
          headers: { Prefer: "return=minimal" }
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── POST /api/admin/create-user — create user + optional cellar ─
    if (url.pathname.endsWith("/api/admin/create-user") && request.method === "POST") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      let body;
      try { body = await request.json(); } catch { return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors }); }
      const { email, display_name, cellar_id, dismiss_request_id } = body || {};
      if (!email) return new Response(JSON.stringify({ error: "email required" }), { status: 400, headers: cors });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return new Response(JSON.stringify({ error: "Invalid email" }), { status: 400, headers: cors });
      try {
        // Create user via Supabase Admin API (inviteUserByEmail equivalent)
        const createRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
          method: "POST",
          headers: {
            apikey: env.SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            email,
            // Admin has approved this person; ownership of the address is proven
            // when they click the set-password link, so mark it confirmed now.
            email_confirm: true,
            user_metadata: { full_name: display_name || email.split("@")[0] }
          })
        });
        if (!createRes.ok) {
          const err = await createRes.json().catch(() => ({}));
          // Check if user already exists
          if (err.msg && err.msg.includes("already been registered")) {
            return new Response(JSON.stringify({ error: "A user with that email already exists" }), { status: 409, headers: cors });
          }
          throw new Error(err.msg || err.message || `Supabase Admin ${createRes.status}`);
        }
        const newUser = await createRes.json();
        const userId = newUser.id;

        // Create profile
        await sb_fetch(env, "/profiles", {
          method: "POST",
          body: { id: userId, display_name: display_name || email.split("@")[0] },
          prefer: "return=minimal",
          headers: { Prefer: "return=minimal" }
        }).catch(e => console.warn("profile create:", e.message));

        // Assign to cellar if specified
        if (cellar_id) {
          await sb_fetch(env, "/cellar_members", {
            method: "POST",
            body: { cellar_id, user_id: userId, role: "member" },
            prefer: "return=minimal",
            headers: { Prefer: "return=minimal" }
          }).catch(e => console.warn("cellar assign:", e.message));
        }

        // Generate a set-password link. The user already exists at this point,
        // so type must be "recovery": Supabase refuses "invite" links for
        // registered emails. A recovery link also fires PASSWORD_RECOVERY in
        // the app (app.html, via the home page), which shows the set-password form.
        const { url: inviteUrl, error: linkError } = await makeSetPasswordLink(env, email);
        if (linkError) console.error("create-user: " + linkError);

        // Send invite email — only if we have a real set-password link,
        // never a fallback to the homepage
        let inviteSent = false;
        let emailError = null;
        if (inviteUrl) {
          try {
            const { subject, html } = templates.invite(inviteUrl, escEmail(display_name || ""));
            await sendEmail(env, { to: email, subject, html });
            inviteSent = true;
          } catch (e) {
            emailError = e.message === "RESEND_KEY_NOT_SET" ? "RESEND_API_KEY secret is not set in Cloudflare" : e.message;
            console.error("create-user: invite email to " + email + " failed:", e.message);
          }
        } else {
          emailError = "No set-password link could be generated";
        }

        // Dismiss the access request if linked
        if (dismiss_request_id) {
          await sb_fetch(env, "/access_requests?id=eq." + encodeURIComponent(dismiss_request_id), {
            method: "PATCH",
            body: { status: "dismissed" },
            prefer: "return=minimal",
            headers: { Prefer: "return=minimal" }
          }).catch(() => {});
        }

        return new Response(JSON.stringify({
          ok: true,
          user_id: userId,
          invite_sent: inviteSent,
          invite_error: inviteSent ? null : (linkError || emailError),
          // Only when the email failed: the admin can pass the link on by hand
          invite_url: inviteSent ? null : inviteUrl
        }), { status: 200, headers: cors });
      } catch (e) {
        console.error("create-user error:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── POST /api/admin/resend-invite — email someone a fresh set-password link ──
    if (url.pathname.endsWith("/api/admin/resend-invite") && request.method === "POST") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      let body;
      try { body = await request.json(); } catch { return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors }); }
      const userId = String((body && body.user_id) || "");
      if (!/^[0-9a-f-]{36}$/i.test(userId)) return new Response(JSON.stringify({ error: "user_id required" }), { status: 400, headers: cors });
      try {
        const uRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
          headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
        });
        if (!uRes.ok) return new Response(JSON.stringify({ error: uRes.status === 404 ? "User not found" : `Supabase Admin ${uRes.status}` }), { status: uRes.status === 404 ? 404 : 502, headers: cors });
        const u = await uRes.json();
        if (!u.email) return new Response(JSON.stringify({ error: "That account has no email address" }), { status: 400, headers: cors });
        let displayName = (u.user_metadata && u.user_metadata.full_name) || "";
        try {
          const prof = await sb_fetch(env, "/profiles?id=eq." + userId + "&select=display_name", { prefer: "return=representation" });
          if (prof && prof[0] && prof[0].display_name) displayName = prof[0].display_name;
        } catch (_) {}
        const { url: inviteUrl, error: linkError } = await makeSetPasswordLink(env, u.email);
        let inviteSent = false, emailError = null;
        if (inviteUrl) {
          try {
            const { subject, html } = templates.invite(inviteUrl, escEmail(displayName));
            await sendEmail(env, { to: u.email, subject, html });
            inviteSent = true;
          } catch (e) {
            emailError = e.message === "RESEND_KEY_NOT_SET" ? "RESEND_API_KEY secret is not set in Cloudflare" : e.message;
            console.error("resend-invite: email failed:", e.message);
          }
        }
        if (linkError) console.error("resend-invite: " + linkError);
        return new Response(JSON.stringify({
          ok: true,
          email: u.email,
          invite_sent: inviteSent,
          invite_error: inviteSent ? null : (linkError || emailError),
          invite_url: inviteSent ? null : inviteUrl
        }), { status: 200, headers: cors });
      } catch (e) {
        console.error("resend-invite error:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── POST /api/new-member — tell the admins someone new has joined ──
    // Called by the app on a member's first sign-in. Each person is announced once
    // (marked admin_notified on their account). Trial visitors are skipped until they
    // create an account; accounts older than 30 days are just marked, not announced.
    if (url.pathname.endsWith("/api/new-member") && request.method === "POST") {
      const member = await verifyMember(env, request);
      if (!member) return new Response(JSON.stringify({ error: "MEMBERS_ONLY" }), { status: 401, headers: cors });
      if (member.is_anonymous) return new Response(JSON.stringify({ ok: true, skipped: "trial" }), { status: 200, headers: cors });
      const meta = member.user_metadata || {};
      if (meta.admin_notified) return new Response(JSON.stringify({ ok: true, skipped: "already" }), { status: 200, headers: cors });
      // Mark first, so two open tabs can't both announce them
      try {
        await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${member.id}`, {
          method: "PUT",
          headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ user_metadata: { admin_notified: true } })
        });
      } catch (e) { console.warn("new-member: could not mark:", e.message); }
      const recent = member.created_at && Date.now() - Date.parse(member.created_at) < 30 * 864e5;
      if (!recent) return new Response(JSON.stringify({ ok: true, skipped: "old" }), { status: 200, headers: cors });
      const name = meta.full_name || (member.email ? member.email.split("@")[0] : "Someone");
      // Did they try the app first? (any free-trial AI use under this account)
      let fromTrial = false;
      try {
        const t = await sb_fetch(env, "/api_usage?user_id=eq." + member.id + "&trial=eq.true&select=id&limit=1", { prefer: "return=representation" });
        fromTrial = !!(t && t.length);
      } catch (_) {}
      const work = notifyAdmins(env, {
        title: "\u{1F389} New member",
        body: name + (member.email ? " (" + member.email + ")" : "") + " has joined",
        url: APP_URL + "/app?admin=people",
        tag: "new-member",
        email: templates.new_member_notify(name, member.email, fromTrial)
      }).catch((e) => console.error("new-member notify:", e.message));
      if (ctx && ctx.waitUntil) ctx.waitUntil(work); else await work;
      return new Response(JSON.stringify({ ok: true, notified: true }), { status: 200, headers: cors });
    }

    // ── POST /api/my-cellar — make sure the signed-in person has a cellar ──
    // Called by the site after sign-in when the person isn't in any cellar.
    // 1. Already in a cellar  → nothing to do, return it
    // 2. Owns a cellar but lost their membership row → put them back in it
    // 3. No cellar at all → create "<name>'s cellar" with them as owner
    // Nothing is ever deleted here.
    if (url.pathname.endsWith("/api/my-cellar") && request.method === "POST") {
      const me = await verifyMember(env, request);
      if (!me) return new Response(JSON.stringify({ error: "MEMBERS_ONLY" }), { status: 401, headers: cors });
      try {
        const uid = encodeURIComponent(me.id);
        // 1. Already a member somewhere?
        const mine = await sb_fetch(env, "/cellar_members?user_id=eq." + uid + "&select=cellar_id,role&limit=1", { prefer: "return=representation" }) || [];
        if (mine.length) {
          return new Response(JSON.stringify({ cellar_id: mine[0].cellar_id, role: mine[0].role, created: false }), { status: 200, headers: cors });
        }
        // 2. Owns a cellar (e.g. their old one after joining and leaving a friend's)?
        const owned = await sb_fetch(env, "/cellars?owner_id=eq." + uid + "&select=id&order=created_at.asc&limit=1", { prefer: "return=representation" }) || [];
        let cellarId = owned.length ? owned[0].id : null;
        let created = false;
        // 3. Brand new: create their own cellar
        if (!cellarId) {
          const prof = await sb_fetch(env, "/profiles?id=eq." + uid + "&select=display_name", { prefer: "return=representation" }) || [];
          const who = (prof[0] && prof[0].display_name) || (me.email || "").split("@")[0] || "My";
          const made = await sb_fetch(env, "/cellars", {
            method: "POST",
            body: { name: who + "\u2019s cellar", owner_id: me.id },
            prefer: "return=representation",
            headers: { Prefer: "return=representation" }
          });
          cellarId = made && made[0] && made[0].id;
          if (!cellarId) throw new Error("cellar not created");
          created = true;
        } else {
          // Coming back to an old cellar: bring it out of the archive
          await sb_fetch(env, "/cellars?id=eq." + encodeURIComponent(cellarId), {
            method: "PATCH", body: { archived_at: null },
            prefer: "return=minimal", headers: { Prefer: "return=minimal" }
          }).catch(() => {});   // fine if the archived_at column doesn't exist yet
        }
        await sb_fetch(env, "/cellar_members", {
          method: "POST",
          body: { cellar_id: cellarId, user_id: me.id, role: "owner" },
          prefer: "return=minimal",
          headers: { Prefer: "return=minimal" }
        });
        console.log("my-cellar: user=" + me.id.slice(0, 8) + " cellar=" + cellarId.slice(0, 8) + (created ? " (new)" : " (re-attached)"));
        return new Response(JSON.stringify({ cellar_id: cellarId, role: "owner", created }), { status: 200, headers: cors });
      } catch (e) {
        console.error("my-cellar error:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── POST /api/admin/cellars/:id/archive — archive or un-archive a cellar ──
    // Body: { archived: true | false }. Archiving only hides the cellar in the
    // admin list. Its wines and settings are untouched.
    if (url.pathname.match(/\/api\/admin\/cellars\/[^/]+\/archive$/) && request.method === "POST") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      const parts = url.pathname.split("/");
      const cellarId = parts[parts.length - 2];
      let body = {};
      try { body = await request.json(); } catch (_) {}
      try {
        await sb_fetch(env, "/cellars?id=eq." + encodeURIComponent(cellarId), {
          method: "PATCH",
          body: { archived_at: body.archived === false ? null : new Date().toISOString() },
          prefer: "return=minimal",
          headers: { Prefer: "return=minimal" }
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
      } catch (e) {
        const msg = /archived_at/.test(e.message || "") ? "Run the SQL to add the archived_at column first" : e.message;
        return new Response(JSON.stringify({ error: msg }), { status: 500, headers: cors });
      }
    }

    // ── GET /api/admin/cellars — list all cellars with members ──
    if (url.pathname.endsWith("/api/admin/cellars") && request.method === "GET") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        let cellars;
        try {
          cellars = await sb_fetch(env, "/cellars?select=id,name,owner_id,created_at,archived_at&order=created_at.asc", { prefer: "return=representation" });
        } catch (e) {
          // archived_at column not added yet — list without it
          cellars = await sb_fetch(env, "/cellars?select=id,name,owner_id,created_at&order=created_at.asc", { prefer: "return=representation" });
        }
        // A handful of batched look-ups instead of several requests per cellar and member
        // (which hit Cloudflare's limit of 50 outside requests once there were ~15 cellars)
        const [members, profiles, authUsers, wineRows] = await Promise.all([
          sbAll(env, "/cellar_members?select=cellar_id,user_id,role"),
          sbAll(env, "/profiles?select=id,display_name,is_admin"),
          listAuthUsers(env),
          sbAll(env, "/wines?select=cellar_id")
        ]);
        const profileById = new Map(profiles.map((p) => [p.id, p]));
        const authById = new Map(authUsers.map((u) => [u.id, u]));
        const wineCount = {};
        for (const w of wineRows) if (w.cellar_id) wineCount[w.cellar_id] = (wineCount[w.cellar_id] || 0) + 1;
        const membersByCellar = {};
        for (const m of members) (membersByCellar[m.cellar_id] = membersByCellar[m.cellar_id] || []).push(m);
        const result = (cellars || []).map((c) => {
          const memberDetails = (membersByCellar[c.id] || []).map((m) => {
            const p = profileById.get(m.user_id), u = authById.get(m.user_id);
            return {
              user_id: m.user_id,
              role: m.role,
              display_name: p?.display_name || "Member",
              is_admin: p?.is_admin || false,
              email: (u && u.email) || "",
              trial: !!(u && u.is_anonymous)
            };
          });
          // A cellar whose only people are free-trial visitors (made automatically when they first save)
          const trial = memberDetails.length > 0 && memberDetails.every((m) => m.trial);
          return { ...c, members: memberDetails, wine_count: wineCount[c.id] || 0, trial };
        });
        return new Response(JSON.stringify(result), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── POST /api/admin/cellars — create a new cellar ──────────
    if (url.pathname.endsWith("/api/admin/cellars") && request.method === "POST") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      let body;
      try { body = await request.json(); } catch { return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors }); }
      const { name } = body || {};
      if (!name) return new Response(JSON.stringify({ error: "name required" }), { status: 400, headers: cors });
      try {
        const created = await sb_fetch(env, "/cellars", {
          method: "POST",
          body: { name, owner_id: admin.id },
          prefer: "return=representation",
          headers: { Prefer: "return=representation" }
        });
        // Add admin as owner member
        if (created && created[0]) {
          await sb_fetch(env, "/cellar_members", {
            method: "POST",
            body: { cellar_id: created[0].id, user_id: admin.id, role: "owner" },
            prefer: "return=minimal",
            headers: { Prefer: "return=minimal" }
          }).catch(() => {});
        }
        return new Response(JSON.stringify(created ? created[0] : {}), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── DELETE /api/admin/cellars/:id — delete a cellar ─────────
    if (url.pathname.match(/\/api\/admin\/cellars\/[^/]+$/) && request.method === "DELETE" && !url.pathname.includes("/members/")) {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      const cellarId = url.pathname.split("/").pop();
      try {
        // Remove all members first
        await sb_fetch(env, "/cellar_members?cellar_id=eq." + encodeURIComponent(cellarId), { method: "DELETE" }).catch(() => {});
        // Unlink wines (set cellar_id to null, not delete)
        const key = env.SUPABASE_SERVICE_KEY;
        await fetch(`${SUPABASE_URL}/rest/v1/wines?cellar_id=eq.${encodeURIComponent(cellarId)}`, {
          method: "PATCH",
          headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "return=minimal" },
          body: JSON.stringify({ cellar_id: null })
        }).catch(() => {});
        // Delete cellar
        await sb_fetch(env, "/cellars?id=eq." + encodeURIComponent(cellarId), { method: "DELETE" });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── POST /api/admin/cellars/:id/members — add member ────────
    if (url.pathname.match(/\/api\/admin\/cellars\/[^/]+\/members$/) && request.method === "POST") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      const parts = url.pathname.split("/");
      const cellarId = parts[parts.length - 2];
      let body;
      try { body = await request.json(); } catch { return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors }); }
      const { user_id } = body || {};
      if (!user_id) return new Response(JSON.stringify({ error: "user_id required" }), { status: 400, headers: cors });
      try {
        // Check user isn't already in this cellar
        const existing = await sb_fetch(env, "/cellar_members?cellar_id=eq." + encodeURIComponent(cellarId) + "&user_id=eq." + encodeURIComponent(user_id) + "&select=user_id", { prefer: "return=representation" });
        if (existing && existing.length) return new Response(JSON.stringify({ error: "User is already in this cellar" }), { status: 409, headers: cors });
        // Remove from any existing cellar first (user can only be in one)
        await sb_fetch(env, "/cellar_members?user_id=eq." + encodeURIComponent(user_id), { method: "DELETE" }).catch(() => {});
        // Add to new cellar
        await sb_fetch(env, "/cellar_members", {
          method: "POST",
          body: { cellar_id: cellarId, user_id, role: "member" },
          prefer: "return=minimal",
          headers: { Prefer: "return=minimal" }
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── DELETE /api/admin/cellars/:cellarId/members/:userId — remove member
    if (url.pathname.match(/\/api\/admin\/cellars\/[^/]+\/members\/[^/]+$/) && request.method === "DELETE") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      const parts = url.pathname.split("/");
      const userId = parts.pop();
      parts.pop(); // skip "members"
      const cellarId = parts.pop();
      try {
        await sb_fetch(env, "/cellar_members?cellar_id=eq." + encodeURIComponent(cellarId) + "&user_id=eq." + encodeURIComponent(userId), { method: "DELETE" });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── GET /api/admin/users — list all users (for member search) ─
    if (url.pathname.endsWith("/api/admin/users") && request.method === "GET") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        // Two batched look-ups instead of one request per person
        const [profiles, authUsers] = await Promise.all([
          sbAll(env, "/profiles?select=id,display_name,is_admin&order=display_name.asc"),
          listAuthUsers(env)
        ]);
        const byId = new Map(authUsers.map((u) => [u.id, u]));
        const result = [];
        for (const p of profiles) {
          const u = byId.get(p.id);
          if (u && u.is_anonymous) continue;   // a visitor on the free trial, not a member
          result.push({ ...p, email: (u && u.email) || "", created_at: u && u.created_at, last_sign_in_at: u && u.last_sign_in_at, status: accountStatus(u) });
        }
        return new Response(JSON.stringify(result), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── GET /api/admin/activity — the scan activity feed (see SCAN ACTIVITY) ──
    if (url.pathname.endsWith("/api/admin/activity") && request.method === "GET") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        return new Response(JSON.stringify(await adminActivity(env, url)), { status: 200, headers: cors });
      } catch (e) {
        console.error("admin activity:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── GET /api/admin/growth?days=30 — guests → accounts → coming back, and scan ratings ──
    // (supabase-scan-feedback.sql, growth_funnel). days: 1 to 365.
    if (url.pathname.endsWith("/api/admin/growth") && request.method === "GET") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get("days"), 10) || 30));
      const to = new Date();
      const from = new Date(to.getTime() - days * 864e5);
      try {
        const funnel = await sb_fetch(env, "/rpc/growth_funnel", { method: "POST", body: { p_from: from.toISOString(), p_to: to.toISOString() }, prefer: "return=representation" });
        return new Response(JSON.stringify({ days, funnel }), { status: 200, headers: cors });
      } catch (e) {
        console.warn("admin growth (supabase-scan-feedback.sql not run?):", e.message);
        return new Response(JSON.stringify({ days, needs_setup: true }), { status: 200, headers: cors });
      }
    }

    // ── GET/PUT /api/admin/alerts — this admin's daily summary and phone alert choices ──
    // ── POST /api/admin/alerts/test {what:"push"|"digest"} — try them out now ──
    if (/\/api\/admin\/alerts(\/test)?$/.test(url.pathname)) {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      const isTest = url.pathname.endsWith("/test");
      try {
        if (!isTest && request.method === "GET") {
          const [targets, rows] = await Promise.all([
            adminAlertTargets(env),
            sb_fetch(env, "/admin_alert_settings?select=user_id&limit=1", { prefer: "return=representation" }).then(() => true).catch(() => false)
          ]);
          const me = targets.find((t) => t.id === admin.id) || { ...ALERT_DEFAULTS, subs: [] };
          const settings = { digest: me.digest };
          for (const k of ALERT_FLAGS) settings[k] = !!me[k];
          return new Response(JSON.stringify({ ready: rows, settings, phones: me.subs.length, email: admin.email || null }), { status: 200, headers: cors });
        }
        if (!isTest && request.method === "PUT") {
          const b = await request.json().catch(() => ({}));
          const row = { user_id: admin.id, updated_at: new Date().toISOString() };
          if (DIGEST_CHOICES.includes(b.digest)) row.digest = b.digest;
          for (const k of ALERT_FLAGS) if (typeof b[k] === "boolean") row[k] = b[k];
          await sb_fetch(env, "/admin_alert_settings?on_conflict=user_id", { method: "POST", body: row, prefer: "resolution=merge-duplicates,return=minimal" });
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
        }
        if (isTest && request.method === "POST") {
          const b = await request.json().catch(() => ({}));
          const targets = await adminAlertTargets(env);
          const me = targets.find((t) => t.id === admin.id) || { ...ALERT_DEFAULTS, subs: [] };
          if (b.what === "digest") {
            // Yesterday's summary, sent the way this admin chose (or by email if they turned it off)
            const day = dayBefore(ukDate(new Date()));
            const summary = await sb_fetch(env, "/rpc/scan_activity_summary_day", { method: "POST", body: { p_day: day }, prefer: "return=representation" });
            const sent = await sendDigest(env, { digest: me.digest === "off" ? "email" : me.digest, email: admin.email, subs: me.subs }, digestContent(summary, day));
            return new Response(JSON.stringify({ ok: sent.length > 0, sent }), { status: 200, headers: cors });
          }
          const payload = JSON.stringify({ title: "\u{1F514} Scan alerts are working", body: "This is how scan alerts will look on this phone.", url: "/app?admin=activity", tag: "scan-test" });
          const sent = await dispatch_pushes(env, me.subs, payload);
          return new Response(JSON.stringify({ ok: sent > 0, sent, phones: me.subs.length }), { status: 200, headers: cors });
        }
        return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: cors });
      } catch (e) {
        console.error("admin alerts:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── GET /api/admin/usage?period=month|last-month|all — AI usage and limits per user ──
    if (url.pathname.endsWith("/api/admin/usage") && request.method === "GET") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        // Month boundaries in UK time, worked out by Postgres so they match the limit checks
        const monthStartAgo = (n) => sb_fetch(env, "/rpc/usage_month_start", { method: "POST", body: { p_months_back: n }, prefer: "return=representation" });
        const monthStart = await monthStartAgo(0);
        const period = ["month", "last-month", "all"].includes(url.searchParams.get("period")) ? url.searchParams.get("period") : "month";
        let from = monthStart, to = null;
        if (period === "last-month") {
          from = await monthStartAgo(1);
          to = monthStart;
        } else if (period === "all") {
          from = null;
        }
        const summary = (from, to) => sb_fetch(env, "/rpc/usage_summary", { method: "POST", body: { p_from: from, p_to: to }, prefer: "return=representation" }).then((r) => r || []);
        // The free-trial parts need supabase-free-trial.sql; without it they are simply left out
        const optional = (p) => p.catch((e) => { console.warn("admin usage (free trial not set up?):", e.message); return null; });
        const [periodRows, monthRows, profiles, overrides, defaultRows, trialRows, trialIdRows] = await Promise.all([
          summary(from, to),
          period === "month" ? null : summary(monthStart, null),
          sb_fetch(env, "/profiles?select=id,display_name,is_admin&order=display_name.asc", { prefer: "return=representation" }),
          sb_fetch(env, "/usage_limits?select=user_id,feature,monthly_limit", { prefer: "return=representation" }),
          sb_fetch(env, "/usage_limit_defaults?select=feature,monthly_limit", { prefer: "return=representation" }),
          optional(sb_fetch(env, "/usage_trial_settings?select=feature,per_user,daily_total", { prefer: "return=representation" })),
          optional(sb_fetch(env, "/rpc/trial_user_ids", { method: "POST", body: {}, prefer: "return=representation" }))
        ]);
        const defaults = {};
        for (const f of USAGE_FEATURES) defaults[f] = null;
        for (const r of defaultRows || []) defaults[r.feature] = r.monthly_limit;
        // Free trial: what each visitor gets, and the daily cap for all of them together
        const trial = trialRows ? {} : null;
        for (const r of trialRows || []) trial[r.feature] = { per_user: r.per_user, daily_total: r.daily_total };
        const trialIds = new Set((trialIdRows || []).map((r) => typeof r === "string" ? r : (r && (r.trial_user_ids || r.id))));
        const byUser = {};
        const blank = (id, p) => ({ id, display_name: p ? p.display_name : null, is_admin: !!(p && p.is_admin), email: "", deleted: !p && !trialIds.has(id), trial: trialIds.has(id), limits: {}, usage: {}, month_used: {} });
        for (const p of profiles || []) byUser[p.id] = blank(p.id, p);
        for (const r of periodRows) {
          const k = r.user_id || "deleted";
          if (!byUser[k]) byUser[k] = blank(r.user_id, null);
          byUser[k].usage[r.feature] = { calls: Number(r.calls), failed: Number(r.failed), input_tokens: Number(r.input_tokens), output_tokens: Number(r.output_tokens), web_searches: Number(r.web_searches), cost_usd: Number(r.cost_usd) };
        }
        for (const r of (monthRows || periodRows)) {
          const k = r.user_id || "deleted";
          if (byUser[k]) byUser[k].month_used[r.feature] = Number(r.calls);
        }
        const overrideMap = {};
        for (const o of overrides || []) overrideMap[o.user_id + ":" + o.feature] = o.monthly_limit;
        for (const u of Object.values(byUser)) {
          if (u.deleted) continue;
          for (const f of USAGE_FEATURES) {
            const key = u.id + ":" + f;
            if (key in overrideMap) u.limits[f] = { limit: overrideMap[key], source: "user" };
            else if (u.trial) u.limits[f] = { limit: trial && trial[f] ? trial[f].per_user : 0, source: "trial" };
            else if (u.is_admin) u.limits[f] = { limit: null, source: "admin" };
            else u.limits[f] = { limit: defaults[f], source: "default" };
          }
        }
        // Add email addresses
        // One batched look-up for everyone's email (not one request per person)
        try {
          const authById = new Map((await listAuthUsers(env)).map((au) => [au.id, au]));
          for (const u of Object.values(byUser)) {
            if (u.deleted || u.trial) continue;
            const au = authById.get(u.id);
            if (au) u.email = au.email || "";
          }
        } catch (e) { console.warn("admin usage: could not read emails:", e.message); }
        return new Response(JSON.stringify({ period, from, to, month_start: monthStart, features: USAGE_FEATURES, defaults, trial, users: Object.values(byUser) }), { status: 200, headers: cors });
      } catch (e) {
        console.error("admin usage:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── PUT /api/admin/usage-limits — set one person's monthly limit for one feature ──
    // body: { user_id, feature, limit }  limit: a whole number (0 = blocked), null = unlimited, "default" = use the default
    if (url.pathname.endsWith("/api/admin/usage-limits") && request.method === "PUT") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        const { user_id, feature, limit } = await request.json();
        if (!user_id || !USAGE_FEATURES.includes(feature)) return new Response(JSON.stringify({ error: "user_id and a valid feature are required" }), { status: 400, headers: cors });
        if (limit === "default") {
          await sb_fetch(env, "/usage_limits?user_id=eq." + encodeURIComponent(user_id) + "&feature=eq." + encodeURIComponent(feature), { method: "DELETE" });
        } else {
          if (limit !== null && !(Number.isInteger(limit) && limit >= 0 && limit <= 100000)) return new Response(JSON.stringify({ error: "Limit must be a whole number from 0 to 100000, or unlimited" }), { status: 400, headers: cors });
          await sb_fetch(env, "/usage_limits?on_conflict=user_id,feature", {
            method: "POST",
            body: { user_id, feature, monthly_limit: limit, updated_at: new Date().toISOString() },
            prefer: "resolution=merge-duplicates,return=representation"
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── PUT /api/admin/usage-defaults — set everyone's default monthly limit for one feature ──
    // body: { feature, limit }  limit: a whole number (0 = blocked) or null = unlimited
    if (url.pathname.endsWith("/api/admin/usage-defaults") && request.method === "PUT") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        const { feature, limit } = await request.json();
        if (!USAGE_FEATURES.includes(feature)) return new Response(JSON.stringify({ error: "A valid feature is required" }), { status: 400, headers: cors });
        if (limit !== null && !(Number.isInteger(limit) && limit >= 0 && limit <= 100000)) return new Response(JSON.stringify({ error: "Limit must be a whole number from 0 to 100000, or unlimited" }), { status: 400, headers: cors });
        await sb_fetch(env, "/usage_limit_defaults?on_conflict=feature", {
          method: "POST",
          body: { feature, monthly_limit: limit },
          prefer: "resolution=merge-duplicates,return=representation"
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── GET /api/admin/people — everyone (members only), with what the People tab needs ──
    // One call, a few batched look-ups: accounts, profiles, cellars, wines and this month's AI use
    if (url.pathname.endsWith("/api/admin/people") && request.method === "GET") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        const optional = (p) => p.catch((e) => { console.warn("admin people (optional part):", e.message); return null; });
        const monthStart = await sb_fetch(env, "/rpc/usage_month_start", { method: "POST", body: { p_months_back: 0 }, prefer: "return=representation" }).catch(() => null);
        const [authUsers, profiles, members, cellars, wineRows, usageRows, overrides, defaultRows, trialRows] = await Promise.all([
          listAuthUsers(env),
          sbAll(env, "/profiles?select=id,display_name,is_admin"),
          sbAll(env, "/cellar_members?select=cellar_id,user_id,role"),
          sbAll(env, "/cellars?select=id,name"),
          sbAll(env, "/wines?select=user_id,created_at"),
          optional(monthStart ? sb_fetch(env, "/rpc/usage_summary", { method: "POST", body: { p_from: monthStart, p_to: null }, prefer: "return=representation" }) : Promise.resolve(null)),
          optional(sb_fetch(env, "/usage_limits?select=user_id,feature,monthly_limit", { prefer: "return=representation" })),
          optional(sb_fetch(env, "/usage_limit_defaults?select=feature,monthly_limit", { prefer: "return=representation" })),
          optional(sbAll(env, "/api_usage?trial=eq.true&select=user_id"))
        ]);
        const profileById = new Map(profiles.map((p) => [p.id, p]));
        const cellarName = new Map(cellars.map((c) => [c.id, c.name]));
        const cellarsByUser = {};
        for (const m of members) (cellarsByUser[m.user_id] = cellarsByUser[m.user_id] || []).push({ id: m.cellar_id, name: cellarName.get(m.cellar_id) || "Cellar", role: m.role });
        const wines = {};
        for (const w of wineRows) {
          if (!w.user_id) continue;
          const s = wines[w.user_id] || (wines[w.user_id] = { count: 0, last: null });
          s.count++;
          if (w.created_at && (!s.last || w.created_at > s.last)) s.last = w.created_at;
        }
        const usage = {};
        let aiCostMonth = 0;
        for (const r of usageRows || []) {
          aiCostMonth += Number(r.cost_usd) || 0;
          if (!r.user_id) continue;
          (usage[r.user_id] = usage[r.user_id] || {})[r.feature] = { calls: Number(r.calls), cost_usd: Number(r.cost_usd) };
        }
        const defaults = {};
        for (const f of USAGE_FEATURES) defaults[f] = null;
        for (const r of defaultRows || []) defaults[r.feature] = r.monthly_limit;
        const overrideMap = {};
        for (const o of overrides || []) overrideMap[o.user_id + ":" + o.feature] = o.monthly_limit;
        const now = Date.now(), week = 7 * 864e5;
        const trialUsed = new Set((trialRows || []).map((r) => r.user_id));
        const people = [];
        let trialsActive = 0, trialsTotal = 0, converted = 0, newThisWeek = 0;
        for (const u of authUsers) {
          if (u.is_anonymous) {
            trialsTotal++;
            if (u.last_sign_in_at && now - Date.parse(u.last_sign_in_at) < week) trialsActive++;
            continue;
          }
          const p = profileById.get(u.id) || {};
          const isAdmin = !!p.is_admin;
          if (u.created_at && now - Date.parse(u.created_at) < week) newThisWeek++;
          const fromTrial = trialUsed.has(u.id);
          if (fromTrial) converted++;
          const limits = {};
          for (const f of USAGE_FEATURES) {
            const key = u.id + ":" + f;
            limits[f] = key in overrideMap ? { limit: overrideMap[key], source: "user" }
              : isAdmin ? { limit: null, source: "admin" } : { limit: defaults[f], source: "default" };
          }
          const us = usage[u.id] || {};
          people.push({
            id: u.id,
            display_name: p.display_name || (u.email ? u.email.split("@")[0] : "Member"),
            email: u.email || "",
            is_admin: isAdmin,
            created_at: u.created_at,
            last_sign_in_at: u.last_sign_in_at,
            status: accountStatus(u),
            from_trial: fromTrial,
            wine_count: wines[u.id] ? wines[u.id].count : 0,
            last_wine_at: wines[u.id] ? wines[u.id].last : null,
            cellars: cellarsByUser[u.id] || [],
            usage_month: us,
            cost_month: Object.values(us).reduce((s, x) => s + (x.cost_usd || 0), 0),
            limits
          });
        }
        const summary = {
          members: people.length,
          new_this_week: newThisWeek,
          trials_active: trialsActive,
          trials_total: trialsTotal,
          converted: trialRows ? converted : null,
          ai_cost_month: usageRows ? Math.round(aiCostMonth * 100) / 100 : null
        };
        return new Response(JSON.stringify({ summary, defaults, features: USAGE_FEATURES, people }), { status: 200, headers: cors });
      } catch (e) {
        console.error("admin people:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── PATCH /api/admin/users/:id/admin — make someone an admin, or remove it ──
    // body: { is_admin: true | false }. You can't change your own, and the last admin can't be removed.
    if (url.pathname.match(/\/api\/admin\/users\/[^/]+\/admin$/) && request.method === "PATCH") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        const userId = decodeURIComponent(url.pathname.split("/").slice(-2)[0]);
        const { is_admin } = await request.json();
        if (typeof is_admin !== "boolean") return new Response(JSON.stringify({ error: "is_admin must be true or false" }), { status: 400, headers: cors });
        if (userId === admin.id) return new Response(JSON.stringify({ error: "You can't change your own admin rights" }), { status: 400, headers: cors });
        if (!is_admin) {
          const admins = await sb_fetch(env, "/profiles?is_admin=eq.true&select=id", { prefer: "return=representation" }) || [];
          if (admins.filter((a) => a.id !== userId).length < 1) return new Response(JSON.stringify({ error: "There must always be at least one admin" }), { status: 400, headers: cors });
        }
        const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, { headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` } });
        if (r.ok) { const u = await r.json(); if (u.is_anonymous) return new Response(JSON.stringify({ error: "A free-trial visitor can't be an admin" }), { status: 400, headers: cors }); }
        const updated = await sb_fetch(env, "/profiles?id=eq." + encodeURIComponent(userId), { method: "PATCH", body: { is_admin }, prefer: "return=representation" });
        if (!updated || !updated.length) return new Response(JSON.stringify({ error: "No profile found for that person" }), { status: 404, headers: cors });
        return new Response(JSON.stringify({ ok: true, is_admin }), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    // ── PUT /api/admin/usage-trial — set the free-trial allowance for one feature ──
    // body: { feature, per_user, daily_total }  each a whole number (0 = none) or null = unlimited
    if (url.pathname.endsWith("/api/admin/usage-trial") && request.method === "PUT") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      try {
        const { feature, per_user, daily_total } = await request.json();
        if (!USAGE_FEATURES.includes(feature)) return new Response(JSON.stringify({ error: "A valid feature is required" }), { status: 400, headers: cors });
        const okNum = (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 100000);
        if (!okNum(per_user) || !okNum(daily_total)) return new Response(JSON.stringify({ error: "Each allowance must be a whole number from 0 to 100000, or unlimited" }), { status: 400, headers: cors });
        await sb_fetch(env, "/usage_trial_settings?on_conflict=feature", {
          method: "POST",
          body: { feature, per_user, daily_total },
          prefer: "resolution=merge-duplicates,return=representation"
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }

    /* ═══════════════════════════════════════════════════════════
       END ADMIN API
       ═══════════════════════════════════════════════════════════ */

    /* ── DELETE /api/admin/users/:id — delete an account but KEEP their wines ──
       Steps (in this order, so nothing is lost if a step fails):
       1. Look up the person's name (to label their wines).
       2. Keep their wines: hand ownership to the cellar owner (or to you, the
          admin, if there is no other owner) and write their name into
          wines.former_member_name so the app shows "Added by Sam (former member)".
       3. Remove their cellar memberships and push-notification subscriptions.
       4. Delete their login (Supabase Auth) and their profile row.
       Admin accounts, and your own account, can't be deleted this way. */
    if (url.pathname.match(/\/api\/admin\/users\/[^/]+$/) && request.method === "DELETE") {
      const { user: admin, reason: _authReason } = await verifyAdmin(env, request);
      if (!admin) return new Response(JSON.stringify({ error: "Unauthorized", reason: _authReason }), { status: 401, headers: cors });
      const userId = decodeURIComponent(url.pathname.split("/").pop());
      const enc = encodeURIComponent(userId);
      if (userId === admin.id) return new Response(JSON.stringify({ error: "You can't delete your own account" }), { status: 400, headers: cors });
      const authHeaders = { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` };
      try {
        // 1. Who is it?
        const profRows = await sb_fetch(env, "/profiles?id=eq." + enc + "&select=display_name,is_admin", { prefer: "return=representation" }) || [];
        const prof = profRows[0] || null;
        if (prof && prof.is_admin) return new Response(JSON.stringify({ error: "Admin accounts can't be deleted here" }), { status: 400, headers: cors });
        let email = "";
        const uRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${enc}`, { headers: authHeaders });
        if (uRes.ok) { const u = await uRes.json(); email = u.email || ""; }
        const displayName = (prof && prof.display_name && prof.display_name !== "Member" ? prof.display_name : "") || (email ? email.split("@")[0] : "") || "Former member";

        // 2. Keep their wines — move them to the cellar owner and label them
        const theirWines = await sb_fetch(env, "/wines?user_id=eq." + enc + "&select=id,cellar_id", { prefer: "return=representation" }) || [];
        const cellarIds = [...new Set(theirWines.map((w) => w.cellar_id).filter(Boolean))];
        for (const cid of cellarIds) {
          const c = await sb_fetch(env, "/cellars?id=eq." + encodeURIComponent(cid) + "&select=owner_id", { prefer: "return=representation" }) || [];
          const owner = c[0] && c[0].owner_id;
          const newOwner = owner && owner !== userId ? owner : admin.id;
          await sb_fetch(env, "/wines?user_id=eq." + enc + "&cellar_id=eq." + encodeURIComponent(cid), {
            method: "PATCH",
            body: { user_id: newOwner, added_by: newOwner, former_member_name: displayName }
          });
        }
        // Wines not in any cellar go to you, the admin
        if (theirWines.some((w) => !w.cellar_id)) {
          await sb_fetch(env, "/wines?user_id=eq." + enc + "&cellar_id=is.null", {
            method: "PATCH",
            body: { user_id: admin.id, added_by: admin.id, former_member_name: displayName }
          });
        }
        // Any other wines they added to someone else's list keep their name too
        await sb_fetch(env, "/wines?added_by=eq." + enc, {
          method: "PATCH",
          body: { added_by: admin.id, former_member_name: displayName }
        });

        // 2b. Hand over the other things that point at their login, otherwise
        //     Supabase refuses to delete it ("violates foreign key constraint").
        //     Nothing is deleted: events, comments, shares and cellars they own
        //     move to the cellar owner (or to you, the admin).
        const ownerCache = {};
        const ownerOf = async (cid) => {
          if (!cid) return admin.id;
          if (ownerCache[cid]) return ownerCache[cid];
          const c = await sb_fetch(env, "/cellars?id=eq." + encodeURIComponent(cid) + "&select=owner_id", { prefer: "return=representation" }).catch(() => []) || [];
          const o = c[0] && c[0].owner_id;
          return (ownerCache[cid] = (o && o !== userId) ? o : admin.id);
        };
        // Events they created (the name of the event stays the same)
        const theirEvents = await sb_fetch(env, "/events?created_by=eq." + enc + "&select=id,cellar_id", { prefer: "return=representation" }).catch(() => []) || [];
        for (const ev of theirEvents) {
          await sb_fetch(env, "/events?id=eq." + encodeURIComponent(ev.id), {
            method: "PATCH", body: { created_by: await ownerOf(ev.cellar_id) }
          });
        }
        // Bottles they added to events (the bottles stay in the event)
        await sb_fetch(env, "/event_wines?added_by=eq." + enc, {
          method: "PATCH", body: { added_by: admin.id }
        });
                // Comments they wrote (author_name is kept, so their name still shows)
        await sb_fetch(env, "/wine_comments?user_id=eq." + enc, {
          method: "PATCH", body: { user_id: admin.id }
        });   // must succeed: the database would otherwise delete these along with the login
        // Wines they shared by link (the link keeps working)
        await sb_fetch(env, "/shared_wines?user_id=eq." + enc, {
          method: "PATCH", body: { user_id: admin.id }
        });   // must succeed: the database would otherwise delete these along with the login
        // Cellars they own (e.g. their own automatic cellar) pass to you
        await sb_fetch(env, "/cellars?owner_id=eq." + enc, {
          method: "PATCH", body: { owner_id: admin.id }
        });   // must succeed: the database would otherwise delete these along with the login

        // 3. Remove memberships and notification subscriptions
        await sb_fetch(env, "/cellar_members?user_id=eq." + enc, { method: "DELETE" }).catch((e) => console.warn("delete-user: memberships:", e.message));
        await sb_fetch(env, "/push_subscriptions?user_id=eq." + enc, { method: "DELETE" }).catch((e) => console.warn("delete-user: push subs:", e.message));

        // 4. Delete their login, then their profile
        const delRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${enc}`, { method: "DELETE", headers: authHeaders });
        if (!delRes.ok && delRes.status !== 404) {
          const err = await delRes.json().catch(() => ({}));
          const why = err.msg || err.message || err.error_description || "Supabase " + delRes.status;
          const tbl = (why.match(/on table "(\w+)"\s*$/) || [])[1];   // the table that still points at them
          throw new Error("Wines were kept, but the login could not be deleted" + (tbl ? " \u2014 something in the \u201c" + tbl + "\u201d table still points at this person" : "") + ": " + why);
        }
        await sb_fetch(env, "/profiles?id=eq." + enc, { method: "DELETE" }).catch((e) => console.warn("delete-user: profile:", e.message));

        console.log("delete-user: deleted " + userId + " (" + displayName + "), kept " + theirWines.length + " wines");
        return new Response(JSON.stringify({ ok: true, name: displayName, wines_kept: theirWines.length }), { status: 200, headers: cors });
      } catch (e) {
        let msg = e.message || "Delete failed";
        if (/former_member_name/.test(msg)) msg = "The wines table needs the former_member_name column first \u2014 run the SQL in Supabase, then try again. Nothing was deleted.";
        console.error("delete-user error:", e.message);
        return new Response(JSON.stringify({ error: msg }), { status: 500, headers: cors });
      }
    }
    if (url.pathname.endsWith("/geocode")) {
      const lat = url.searchParams.get("lat"), lon = url.searchParams.get("lon");
      if (!lat || !lon) return new Response(JSON.stringify({ error: "lat and lon required" }), { status: 400, headers: cors });
      try {
        const r = await fetch(
          `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json&accept-language=en`,
          { headers: { "User-Agent": "WeldsWineWisdoms/1.0", "Accept-Language": "en" } }
        );
        const d = await r.json();
        const a = d.address || {};
        const place = a.neighbourhood || a.suburb || a.village || a.town || a.city_district || a.city || a.county || a.state || "";
        const label = [place, a.country].filter(Boolean).join(", ") || (d.display_name ? d.display_name.split(",").slice(-3).map((s) => s.trim()).join(", ") : "");
        return new Response(JSON.stringify({ label }), { status: 200, headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: cors });
      }
    }
    if (url.pathname.endsWith("/email")) {
      if (request.method !== "POST") return new Response(JSON.stringify({ error: "POST only" }), { status: 405, headers: cors });
      if (!origin_ok(request)) {
        return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: cors });
      }
      let body2;
      try {
        body2 = await request.json();
      } catch {
        return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors });
      }
      // SECURITY: this route used to send any of our emails to ANY address the
      // caller chose. Now it only handles the contact form, and the message
      // always goes to the admins, never to an address from the request.
      const { type, name, email, message } = body2 || {};
      if (type !== "contact") return new Response(JSON.stringify({ error: "Unknown type" }), { status: 400, headers: cors });
      const cleanMessage = String(message || "").trim().slice(0, 4000);
      const cleanName = String(name || "").trim().slice(0, 100);
      const cleanEmail = String(email || "").trim().slice(0, 200);
      if (!cleanMessage) return new Response(JSON.stringify({ error: "message required" }), { status: 400, headers: cors });
      const replyTo = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) ? cleanEmail : null;
      try {
        const adminEmails = await getAdminEmails(env);
        if (!adminEmails.length) throw new Error("No admin email found \u2014 set profiles.is_admin = true for your account");
        const { subject, html } = templates.contact(cleanName, cleanEmail, cleanMessage);
        for (const to of adminEmails) await sendEmail(env, { to, subject, html, reply_to: replyTo || undefined });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: cors });
      } catch (e) {
        const msg = e.message || "";
        if (msg === "RESEND_KEY_NOT_SET") return new Response(JSON.stringify({ error: "Email service not configured" }), { status: 500, headers: cors });
        return new Response(JSON.stringify({ error: msg }), { status: 502, headers: cors });
      }
    }
    if (url.pathname.endsWith("/notify-wine-added")) {
      if (request.method !== "POST") return new Response(JSON.stringify({ error: "POST only" }), { status: 405, headers: cors });
      if (!origin_ok(request)) {
        return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: cors });
      }
      let body3;
      try {
        body3 = await request.json();
      } catch {
        return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors });
      }
      const { cellar_id, exclude_endpoint, wine_id, wine_name, winery, added_by_name, bottle_count } = body3;
      if (!cellar_id) {
        return new Response(JSON.stringify({ error: "cellar_id required" }), { status: 400, headers: cors });
      }
      try {
        const subscriptions = await gather_subs(env, cellar_id, exclude_endpoint);
        if (!subscriptions.length) {
          return new Response(JSON.stringify({ ok: true, sent: 0, total: 0 }), { status: 200, headers: cors });
        }
        const wineLine = [winery, wine_name].filter(Boolean).join(" \xB7 ") || "A new wine";
        const extraBottle = Number(bottle_count) > 1;
        const title = extraBottle ? "\u{1F37E} Another bottle in the cellar" : "\u{1F377} New wine in the cellar";
        const bodyText = extraBottle
          ? (added_by_name ? added_by_name + " added another bottle of " + wineLine + " (now " + Number(bottle_count) + ")" : "Another bottle of " + wineLine + " (now " + Number(bottle_count) + ")")
          : (added_by_name ? added_by_name + " added " + wineLine : wineLine);
        const payload = JSON.stringify({
          title,
          body: bodyText,
          url: wine_id ? APP_URL + "/app?open=" + encodeURIComponent(wine_id) : APP_URL + "/app",
          tag: (wine_id ? "wine-" + wine_id : "cellar-wine") + "-" + Date.now(),
          renotify: true,
          wineId: wine_id || null
        });
        const sent = await dispatch_pushes(env, subscriptions, payload);
        return new Response(JSON.stringify({ ok: true, sent, total: subscriptions.length }), { status: 200, headers: cors });
      } catch (e) {
        console.error("notify-wine-added error:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }
    if (url.pathname.endsWith("/notify-wine-commented")) {
      if (request.method !== "POST") return new Response(JSON.stringify({ error: "POST only" }), { status: 405, headers: cors });
      if (!origin_ok(request)) {
        return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: cors });
      }
      let body4;
      try {
        body4 = await request.json();
      } catch {
        return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors });
      }
      const { cellar_id, exclude_endpoint, wine_id, wine_name, winery, grape, style, rating, comment_body, author_name } = body4;
      if (!cellar_id) {
        return new Response(JSON.stringify({ error: "cellar_id required" }), { status: 400, headers: cors });
      }
      try {
        const subscriptions = await gather_subs(env, cellar_id, exclude_endpoint);
        if (!subscriptions.length) {
          return new Response(JSON.stringify({ ok: true, sent: 0, total: 0 }), { status: 200, headers: cors });
        }
        const { title, body: bodyText } = comment_notification({
          wine_id,
          wine_name,
          winery,
          grape,
          style,
          rating: rating != null ? Number(rating) : null,
          comment_body: String(comment_body || "").slice(0, 160),
          author_name
        });
        const payload = JSON.stringify({
          title,
          body: bodyText,
          url: wine_id ? APP_URL + "/app?open=" + encodeURIComponent(wine_id) : APP_URL + "/app",
          tag: (wine_id ? "comment-" + wine_id : "cellar-comment") + "-" + Date.now(),
          renotify: true,
          wineId: wine_id || null
        });
        const sent = await dispatch_pushes(env, subscriptions, payload);
        return new Response(JSON.stringify({ ok: true, sent, total: subscriptions.length }), { status: 200, headers: cors });
      } catch (e) {
        console.error("notify-wine-commented error:", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
      }
    }
    // ── POST /photo — a photo of the producer's estate or the region, for the
    // Add Wine form straight after a scan (before the wine is saved). Free:
    // uses Wikipedia/Wikimedia only, no Claude call. Results are saved and reused.
    if (url.pathname.endsWith("/photo")) {
      if (request.method !== "POST") return new Response(JSON.stringify({ error: "POST only" }), { status: 405, headers: cors });
      if (!origin_ok(request)) return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: cors });
      let pbody;
      try { pbody = await request.json(); } catch { return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors }); }
      const { name: pName, winery: pWinery, region: pRegion, country: pCountry } = pbody || {};
      try {
        const photo = await getWinePhoto(env, pWinery, pRegion, pCountry, pName);
        return new Response(JSON.stringify({ photo: photo || null }), { status: 200, headers: cors });
      } catch (e) {
        console.warn("photo: lookup failed:", e.message);
        return new Response(JSON.stringify({ photo: null }), { status: 200, headers: cors });
      }
    }

    if (url.pathname.endsWith("/enrich")) {
      if (request.method !== "POST") return new Response(JSON.stringify({ error: "POST only" }), { status: 405, headers: cors });
      if (!origin_ok(request)) return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: cors });
      const enrichKey = env?.ANTHROPIC_API_KEY || ANTHROPIC_API_KEY;
      if (!enrichKey) return new Response(JSON.stringify({ error: "NO_KEY" }), { status: 500, headers: cors });
      let ebody;
      try { ebody = await request.json(); } catch { return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors }); }
      const { wine_id, name, winery, grape, region, country, vintage, style, photoBase64 } = ebody || {};
      if (!wine_id) return new Response(JSON.stringify({ error: "wine_id required" }), { status: 400, headers: cors });
      const refresh = url.searchParams.get("refresh") === "1";
      console.log("enrich: wine_id=", wine_id, "refresh=", refresh);

      const wineParts = [name, winery, grape, region, country, vintage, style].filter(Boolean);
      let enrichMember = null, enrichClaim = null;
      // If refresh requested, delete existing row first (members only, within their research limit)
      if (refresh) {
        enrichMember = await verifyMember(env, request);
        if (!enrichMember) return new Response(JSON.stringify({ error: "MEMBERS_ONLY" }), { status: 401, headers: cors });
        if (wineParts.length < 2) return new Response(JSON.stringify({ error: "Not enough wine info to research" }), { status: 400, headers: cors });
        enrichClaim = await claimUsage(env, enrichMember.id, "research", request);
        if (!enrichClaim.allowed) return usageLimitResponse(enrichClaim, cors);
        try {
          const sbKey = env.SUPABASE_SERVICE_KEY;
          await fetch(`${SUPABASE_URL}/rest/v1/wine_enrichments?wine_id=eq.${encodeURIComponent(wine_id)}`, {
            method: "DELETE",
            headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}` }
          });
          console.log("enrich: deleted existing row for refresh", wine_id);
        } catch (e) { console.warn("enrich: refresh delete failed:", e.message); }
      }

      // Check if enrichment already exists (skip if refreshing)
      if (!refresh) {
        try {
          const existing = await sb_fetch(env, "/wine_enrichments?wine_id=eq." + encodeURIComponent(wine_id) + "&select=wine_id,summary,producer_name,producer_desc,blend,tasting_notes,food_pairings,critic_scores,region_context,price_context,flavours,taste,drink_from,drink_to,region_photo", { prefer: "return=representation" });
          if (existing && existing.length > 0) {
            return new Response(JSON.stringify(existing[0]), { status: 200, headers: cors });
          }
        } catch (e) { console.warn("enrich: existing check failed:", e.message); }
      }

      // Saved results above are free to read; asking Claude is members only
      if (!enrichMember) {
        enrichMember = await verifyMember(env, request);
        if (!enrichMember) return new Response(JSON.stringify({ error: "MEMBERS_ONLY" }), { status: 401, headers: cors });
      }

      if (wineParts.length < 2) return new Response(JSON.stringify({ error: "Not enough wine info to research" }), { status: 400, headers: cors });
      // Within this person's monthly research limit? (Already checked when refreshing.)
      if (!enrichClaim) {
        enrichClaim = await claimUsage(env, enrichMember.id, "research", request);
        if (!enrichClaim.allowed) return usageLimitResponse(enrichClaim, cors);
      }
      // For the admin Activity tab: which wine was looked up
      if (enrichClaim.note) enrichClaim.note.summary = [winery, name, vintage].filter(Boolean).join(" ") || null;

      const enrichPromptText = `You are a wine research assistant. ${photoBase64 ? "I have attached an image of the wine's front label — use it together with the metadata below to identify the exact wine and producer." : "Given the wine details below, identify the wine and producer."}

Use web search to find information about this specific wine.

Wine name: ${name || "Unknown"}
Winery/Producer: ${winery || "Unknown"}
Grape: ${grape || "Unknown"}
Region: ${region || "Unknown"}
Country: ${country || "Unknown"}
Vintage: ${vintage || "Unknown"}
Style: ${style || "Unknown"}

Search for this wine. Return ONLY a valid JSON object with no markdown or explanation:
{
  "summary": "2-3 sentence overview of this wine and what makes it notable",
  "producer_name": "Full producer or winery name (or brand if supermarket own-label)",
  "producer_desc": "1-2 sentence description of the producer",
  "blend": "Grape blend details if found, e.g. '90% Cabernet Sauvignon, 10% Merlot', or null if unknown",
  "tasting_notes": "Typical tasting notes from critics or the producer, 1-2 sentences",
  "food_pairings": ["pairing1", "pairing2", "pairing3", "pairing4"],
  "critic_scores": [{"source": "critic name", "score": "score", "label": "medal or descriptor"}],
  "region_context": "1-2 sentences about this wine region",
  "price_context": "Typical retail price if known, or null",
  "flavours": ["main flavour 1", "main flavour 2", "main flavour 3"],
  "taste": {"acidity": 3, "body": 3, "sweetness": 3, "tannin": 3},
  "drink_from": null,
  "drink_to": null,
  "photo_region": "wine region name",
  "made_by": "the real winery that makes it, or null"
}

Rules:
- Use at most 2 web searches — make them count, then answer from what you found
- Only include information you found via search — never fabricate scores or reviews
- If you cannot find information for a field, set it to null (or empty array for arrays)
- Food pairings: include 3-5 suggestions with an emoji prefix, e.g. "🥩 Steak"
- Critic scores: only include real published scores you found
- Flavours: 3 to 6 lower-case words or short phrases (e.g. "oak", "blackberry", "black pepper"), most prominent first, taken from the tasting notes you found
- Taste: whole numbers from 1 to 5, where 1 = soft / light / dry / smooth and 5 = acidic / bold / sweet / tannic. Base them on the tasting notes and this wine's typical style. Use null for tannin on white, rosé and sparkling wines, and null for anything you are unsure of
- drink_from / drink_to: the drinking window as 4-digit years. Use a critic's or the producer's window if you found one, otherwise a sensible estimate for this style and vintage. Use null if there is no vintage
- photo_region: the most specific well-known wine region for this wine, as a place name only, e.g. "Barossa Valley", "Rioja", "Marlborough". Use null if unknown
- made_by: if this is a supermarket or shop own-label wine (e.g. Asda, Tesco, Sainsbury's, M&S, Aldi), the name of the actual winery that makes it, e.g. from "Produced by ..." on the back label or a source you found. For a normal wine, the producer's name. Never a supermarket or shop name. Use null if you are not sure`;

      // Build message content — include photo if available
      const enrichContent = [];
      if (photoBase64) {
        enrichContent.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: photoBase64 } });
      }
      enrichContent.push({ type: "text", text: enrichPromptText });

      // The research runs inside a promise that Cloudflare keeps going (waitUntil)
      // even if the page that asked for it is closed or refreshed, so the result
      // still gets saved and is there the next time someone opens the wine.
      const enrichWork = (async () => {
        let usageRecorded = false;
        const recordEnrich = async (d, ok) => { if (usageRecorded) return; usageRecorded = true; await finishUsage(env, enrichClaim, d, ok, "claude-sonnet-5-5"); };
        try {
          const enrichResp = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-api-key": enrichKey,
              "anthropic-version": "2023-06-01",
              "anthropic-beta": "server-side-fallback-2026-07-01"
            },
            body: JSON.stringify({
              model: "claude-sonnet-5-5",
              // Thinking shares max_tokens on Sonnet 5.5, so allow more room than the answer needs
              max_tokens: 8000,
              output_config: { effort: "medium" },
              fallbacks: "default",
              tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 2 }],
              messages: [{ role: "user", content: enrichContent }]
            })
          });
          if (!enrichResp.ok) {
            await recordEnrich(null, false);
            const errB = await enrichResp.json().catch(() => ({}));
            console.error("enrich: Anthropic error", enrichResp.status, JSON.stringify(errB));
            return new Response(JSON.stringify({ error: errB?.error?.message || `Anthropic ${enrichResp.status}` }), { status: enrichResp.status, headers: cors });
          }
          const enrichData = await enrichResp.json();
          const rawText2 = (enrichData.content || []).filter(b => b.type === "text").map(b => b.text).join("");
          const cleaned2 = rawText2.replace(/```json\s*/gi, "").replace(/```\s*/gi, "").trim();
          const match2 = cleaned2.match(/\{[\s\S]*\}/);
          let enrichParsed;
          try { enrichParsed = JSON.parse(match2 ? match2[0] : cleaned2); }
          catch {
            await recordEnrich(enrichData, false);
            return new Response(JSON.stringify({ error: "PARSE_ERROR", raw: rawText2.slice(0, 500) }), { status: 422, headers: cors });
          }
          await recordEnrich(enrichData, true);

          // Normalise arrays
          if (typeof enrichParsed.food_pairings === "string") try { enrichParsed.food_pairings = JSON.parse(enrichParsed.food_pairings); } catch { enrichParsed.food_pairings = []; }
          if (typeof enrichParsed.critic_scores === "string") try { enrichParsed.critic_scores = JSON.parse(enrichParsed.critic_scores); } catch { enrichParsed.critic_scores = []; }
          if (!Array.isArray(enrichParsed.food_pairings)) enrichParsed.food_pairings = [];
          if (!Array.isArray(enrichParsed.critic_scores)) enrichParsed.critic_scores = [];

          // Strip web-search citation tags from all string fields
          const stripCites = s => typeof s === "string" ? s.replace(/<\/?cite[^>]*>/gi, "").replace(/\s{2,}/g, " ").trim() : s;
          for (const k of Object.keys(enrichParsed)) {
            if (typeof enrichParsed[k] === "string") enrichParsed[k] = stripCites(enrichParsed[k]);
            else if (Array.isArray(enrichParsed[k])) {
              enrichParsed[k] = enrichParsed[k].map(item => {
                if (typeof item === "string") return stripCites(item);
                if (item && typeof item === "object") {
                  for (const ik of Object.keys(item)) { if (typeof item[ik] === "string") item[ik] = stripCites(item[ik]); }
                }
                return item;
              });
            }
          }

          // Tidy the flavour list
          if (typeof enrichParsed.flavours === "string") try { enrichParsed.flavours = JSON.parse(enrichParsed.flavours); } catch { enrichParsed.flavours = []; }
          if (!Array.isArray(enrichParsed.flavours)) enrichParsed.flavours = [];
          enrichParsed.flavours = enrichParsed.flavours.map((f) => String(f).toLowerCase().trim()).filter(Boolean).slice(0, 6);

          // Taste scores must be whole numbers 1-5, otherwise null
          const tasteIn = enrichParsed.taste && typeof enrichParsed.taste === "object" ? enrichParsed.taste : {};
          const oneToFive = (v) => { const n = Math.round(Number(v)); return n >= 1 && n <= 5 ? n : null; };
          enrichParsed.taste = {
            acidity: oneToFive(tasteIn.acidity),
            body: oneToFive(tasteIn.body),
            sweetness: oneToFive(tasteIn.sweetness),
            tannin: oneToFive(tasteIn.tannin)
          };

          // Drinking window years must look like real years
          const asYear = (v) => { const n = parseInt(v, 10); return n >= 1900 && n <= 2100 ? n : null; };
          enrichParsed.drink_from = asYear(enrichParsed.drink_from);
          enrichParsed.drink_to = asYear(enrichParsed.drink_to);

          // Find (or reuse) a photo of the producer's estate or the region
          try {
            enrichParsed.region_photo = await getWinePhoto(env, winery || enrichParsed.producer_name, enrichParsed.photo_region || region, country, name, [enrichParsed.made_by, enrichParsed.producer_name]);
          } catch (e) {
            console.warn("enrich: region photo failed:", e.message);
            enrichParsed.region_photo = null;
          }
          delete enrichParsed.photo_region;
          delete enrichParsed.made_by;

          // Write to Supabase
          const enrichRow = {
            wine_id: wine_id,
            summary: enrichParsed.summary || null,
            producer_name: enrichParsed.producer_name || null,
            producer_desc: enrichParsed.producer_desc || null,
            blend: enrichParsed.blend || null,
            tasting_notes: enrichParsed.tasting_notes || null,
            food_pairings: enrichParsed.food_pairings,
            critic_scores: enrichParsed.critic_scores,
            region_context: enrichParsed.region_context || null,
            price_context: enrichParsed.price_context || null,
            flavours: enrichParsed.flavours,
            taste: enrichParsed.taste,
            drink_from: enrichParsed.drink_from,
            drink_to: enrichParsed.drink_to,
            region_photo: enrichParsed.region_photo,
            model_used: "claude-sonnet-5-5"
          };
          // Await the write — Cloudflare Workers kill unawaited promises on Response return
          try {
            const sbKey = env.SUPABASE_SERVICE_KEY;
            const writeRes = await fetch(`${SUPABASE_URL}/rest/v1/wine_enrichments?on_conflict=wine_id`, {
              method: "POST",
              headers: {
                apikey: sbKey,
                Authorization: `Bearer ${sbKey}`,
                "Content-Type": "application/json",
                Prefer: "resolution=merge-duplicates"
              },
              body: JSON.stringify(enrichRow)
            });
            if (!writeRes.ok) {
              const wErr = await writeRes.json().catch(() => ({}));
              console.error("enrich: DB write failed", writeRes.status, JSON.stringify(wErr));
            } else {
              console.log("enrich: DB write OK for wine_id", wine_id);
            }
          } catch (wEx) { console.error("enrich: DB write exception", wEx.message); }

          enrichParsed.wine_id = wine_id;
          return new Response(JSON.stringify(enrichParsed), { status: 200, headers: cors });
        } catch (e) {
          await recordEnrich(null, false);
          console.error("enrich: exception", e.message);
          return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: cors });
        }
      })();
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(enrichWork.catch(() => {}));
      return await enrichWork;
    }
    // ── POST /deals — which UK supermarkets have "25% off 6" on today ──────
    // One shared result, saved in supermarket_deals and reused for 24 hours.
    if (url.pathname.endsWith("/deals")) {
      if (request.method !== "POST") return new Response(JSON.stringify({ error: "POST only" }), { status: 405, headers: cors });
      if (!origin_ok(request)) return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: cors });
      const DEAL_RETAILERS = ["Tesco", "Sainsbury's", "Asda", "Morrisons", "Waitrose", "Co-op", "M&S", "Ocado"];
      const DEALS_TTL_MS = 24 * 60 * 60 * 1000;

      // Saved result still under a day old? Return it without searching.
      try {
        const saved = await sb_fetch(env, "/supermarket_deals?id=eq.latest&select=checked_at,offers", { prefer: "return=representation" });
        if (saved && saved.length > 0 && Date.now() - new Date(saved[0].checked_at).getTime() < DEALS_TTL_MS) {
          return new Response(JSON.stringify({ checked_at: saved[0].checked_at, offers: saved[0].offers || [], retailers: DEAL_RETAILERS, cached: true }), { status: 200, headers: cors });
        }
      } catch (e) { console.warn("deals: saved result check failed:", e.message); }

      // The saved result above is free to read; a fresh search is members only
      const dealsMember = await verifyMember(env, request);
      if (!dealsMember) return new Response(JSON.stringify({ error: "MEMBERS_ONLY" }), { status: 401, headers: cors });
      const dealsKey = env?.ANTHROPIC_API_KEY || ANTHROPIC_API_KEY;
      if (!dealsKey) return new Response(JSON.stringify({ error: "NO_KEY" }), { status: 500, headers: cors });
      const dealsClaim = await claimUsage(env, dealsMember.id, "deals", request);
      if (!dealsClaim.allowed) return usageLimitResponse(dealsClaim, cors);
      const recordDeals = (d, ok) => { const p = finishUsage(env, dealsClaim, d, ok, "claude-sonnet-4-6"); if (ctx && ctx.waitUntil) ctx.waitUntil(p); return p; };
      const todayUK = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" }); // YYYY-MM-DD
      const dealsPrompt = `Today's date is ${todayUK} (UK).

Use web search to find out which of these UK supermarkets are running a "25% off when you buy 6 or more bottles of wine" promotion that is live today:
${DEAL_RETAILERS.join(", ")}

Return ONLY a valid JSON object with no markdown or explanation:
{
  "offers": [
    {
      "retailer": "Supermarket name, exactly as written in the list above",
      "offer": "Short description, e.g. '25% off when you buy 6 or more bottles'",
      "ends": "End date as YYYY-MM-DD, or null if not stated",
      "conditions": "Short plain-text conditions (loyalty card needed, minimum bottle price, excluded regions such as Scotland), or null",
      "source_url": "URL of the page where you found this"
    }
  ]
}

Rules:
- Only include an offer if a search result clearly shows it is running today: it started on or before ${todayUK} and has not ended
- Leave out offers that have ended, that are rumoured or predicted, or that are announced but have not started yet
- Leave out other kinds of offer (25% off 3, single-bottle price cuts, spirits or beer deals)
- source_url must be a real URL from your search results \u2014 never invent one
- If none of the supermarkets are running the offer today, return {"offers": []}`;

      let dealsData = null;
      try {
        const dealsResp = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": dealsKey,
            "anthropic-version": "2023-06-01"
          },
          body: JSON.stringify({
            model: "claude-sonnet-4-6",
            max_tokens: 1500,
            tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
            messages: [{ role: "user", content: dealsPrompt }]
          })
        });
        if (!dealsResp.ok) {
          recordDeals(null, false);
          const errD = await dealsResp.json().catch(() => ({}));
          console.error("deals: Anthropic error", dealsResp.status, JSON.stringify(errD));
          return new Response(JSON.stringify({ error: errD?.error?.message || `Anthropic ${dealsResp.status}` }), { status: dealsResp.status, headers: cors });
        }
        dealsData = await dealsResp.json();
        const dealsRaw = (dealsData.content || []).filter(b => b.type === "text").map(b => b.text).join("");
        const dealsCleaned = dealsRaw.replace(/```json\s*/gi, "").replace(/```\s*/gi, "").trim();
        const dealsMatch = dealsCleaned.match(/\{[\s\S]*\}/);
        let dealsParsed;
        try { dealsParsed = JSON.parse(dealsMatch ? dealsMatch[0] : dealsCleaned); }
        catch {
          recordDeals(dealsData, false);
          return new Response(JSON.stringify({ error: "PARSE_ERROR", raw: dealsRaw.slice(0, 500) }), { status: 422, headers: cors });
        }
        recordDeals(dealsData, true);

        // Keep only offers with a named retailer, a real source link and an end date that hasn't passed
        const dealsText = v => typeof v === "string" ? (v.replace(/<\/?cite[^>]*>/gi, "").replace(/\s{2,}/g, " ").trim().slice(0, 300) || null) : null;
        const offers = (Array.isArray(dealsParsed.offers) ? dealsParsed.offers : [])
          .filter(o => o && typeof o === "object")
          .map(o => ({
            retailer: dealsText(o.retailer),
            offer: dealsText(o.offer),
            ends: typeof o.ends === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.ends) ? o.ends : null,
            conditions: dealsText(o.conditions),
            source_url: typeof o.source_url === "string" ? o.source_url.trim() : null
          }))
          .filter(o => o.retailer && /^https?:\/\//i.test(o.source_url || "") && (!o.ends || o.ends >= todayUK));

        // Await the write — Cloudflare Workers kill unawaited promises on Response return
        const checkedAt = new Date().toISOString();
        try {
          const sbKey = env.SUPABASE_SERVICE_KEY;
          const writeRes = await fetch(`${SUPABASE_URL}/rest/v1/supermarket_deals?on_conflict=id`, {
            method: "POST",
            headers: {
              apikey: sbKey,
              Authorization: `Bearer ${sbKey}`,
              "Content-Type": "application/json",
              Prefer: "resolution=merge-duplicates"
            },
            body: JSON.stringify({ id: "latest", checked_at: checkedAt, offers })
          });
          if (!writeRes.ok) {
            const wErr = await writeRes.json().catch(() => ({}));
            console.error("deals: DB write failed", writeRes.status, JSON.stringify(wErr));
          }
        } catch (wEx) { console.error("deals: DB write exception", wEx.message); }

        return new Response(JSON.stringify({ checked_at: checkedAt, offers, retailers: DEAL_RETAILERS, cached: false }), { status: 200, headers: cors });
      } catch (e) {
        if (!dealsData) recordDeals(null, false);
        console.error("deals: exception", e.message);
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: cors });
      }
    }
    // No API route matched — pass non-POST requests through to static origin (Cloudflare Pages)
    if (request.method !== "POST") return fetch(request);
    // Label scanning spends your Anthropic credit, so only our own pages may use it
    if (!origin_ok(request)) return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: cors });
    // ...and only for signed-in members
    const scanMember = await verifyMember(env, request);
    if (!scanMember) return new Response(JSON.stringify({ error: "MEMBERS_ONLY" }), { status: 401, headers: cors });
    const anthropicKey = env?.ANTHROPIC_API_KEY || ANTHROPIC_API_KEY;
    if (!anthropicKey || anthropicKey === "PASTE_YOUR_ANTHROPIC_KEY_HERE") return new Response(JSON.stringify({ error: "NO_KEY_IN_WORKER" }), { status: 500, headers: cors });
    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: cors });
    }
    const { imageBase64, backImageBase64 = null, mimeType = "image/jpeg" } = body;
    if (!imageBase64) return new Response(JSON.stringify({ error: "imageBase64 required" }), { status: 400, headers: cors });
    // Within this person's monthly label-scan limit?
    const scanClaim = await claimUsage(env, scanMember.id, "label", request);
    if (!scanClaim.allowed) return usageLimitResponse(scanClaim, cors);
    // summary = what the admin Activity tab shows: the wine found, or why the scan failed
    const recordScan = (d, ok, summary) => {
      if (summary && scanClaim.note) scanClaim.note.summary = summary;
      const p = finishUsage(env, scanClaim, d, ok, "claude-haiku-5-5"); if (ctx && ctx.waitUntil) ctx.waitUntil(p); return p;
    };
    const imageBlocks = [{ type: "image", source: { type: "base64", media_type: mimeType, data: imageBase64 } }];
    if (backImageBase64) imageBlocks.push({ type: "image", source: { type: "base64", media_type: mimeType, data: backImageBase64 } });
    // The exact shape the answer must have. The API holds the AI to it, so the
    // reply is always valid JSON with these fields (no more PARSE_ERROR scans).
    const textOrNull = { anyOf: [{ type: "string" }, { type: "null" }] };
    const LABEL_SCHEMA = {
      type: "object",
      additionalProperties: false,
      required: ["name", "winery", "vintage", "country", "region", "appellation", "grape", "style", "classification", "alcohol", "vineyard", "confidence"],
      properties: {
        name: textOrNull, winery: textOrNull,
        vintage: { anyOf: [{ type: "integer" }, { type: "null" }] },
        country: textOrNull, region: textOrNull, appellation: textOrNull, grape: textOrNull,
        style: { anyOf: [{ type: "string", enum: ["Red", "White", "Ros\xE9", "Sparkling", "Dessert", "Fortified"] }, { type: "null" }] },
        classification: textOrNull, alcohol: textOrNull, vineyard: textOrNull,
        confidence: { anyOf: [{ type: "string", enum: ["high", "medium", "low"] }, { type: "null" }] }
      }
    };
    const PROMPT = `Return ONLY a valid JSON object \u2014 no markdown, no explanation, nothing else.
Rules:
- Only include information clearly visible on the label \u2014 never guess
- "name" is the wine's name as you would ask for it in a shop. If the label shows a separate cuv\xE9e name (e.g. "Bin 28", "Les Jalets", "Reserva"), use that. If the wine is simply named after the estate, as with most Bordeaux (e.g. "Ch\xE2teau Ausone"), use the estate name. Never leave "name" null when an estate or producer name is visible
- "winery" is the producer, domaine, ch\xE2teau or bodega (if both an estate and its owners are shown, e.g. "Ch\xE2teau Ausone" and "Famille Vauthier", use the estate)
- "vintage" must be a 4-digit integer or null
- "style" must be exactly: "Red","White","Ros\xE9","Sparkling","Dessert","Fortified" or null
- "confidence" is your overall extraction confidence: "high","medium","low"
Return exactly:
{"name":null,"winery":null,"vintage":null,"country":null,"region":null,"appellation":null,"grape":null,"style":null,"classification":null,"alcohol":null,"vineyard":null,"confidence":null}`;
    let anthropicResp;
    try {
      anthropicResp = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": anthropicKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 800, thinking: { type: "disabled" }, output_config: { format: { type: "json_schema", schema: LABEL_SCHEMA } }, messages: [{ role: "user", content: [...imageBlocks, { type: "text", text: (backImageBase64 ? "First image = FRONT, second = BACK. Use both.\n\n" : "Examine carefully.\n\n") + PROMPT }] }] })
      });
    } catch (e) {
      recordScan(null, false, "AI unreachable");
      return new Response(JSON.stringify({ error: "Failed to reach Anthropic: " + e.message }), { status: 502, headers: cors });
    }
    if (!anthropicResp.ok) {
      recordScan(null, false, "AI error " + anthropicResp.status);
      const errBody = await anthropicResp.json().catch(() => ({}));
      const status = anthropicResp.status;
      if (status === 401) return new Response(JSON.stringify({ error: "INVALID_KEY" }), { status: 401, headers: cors });
      if (status === 429) return new Response(JSON.stringify({ error: "RATE_LIMIT" }), { status: 429, headers: cors });
      return new Response(JSON.stringify({ error: errBody?.error?.message || `Anthropic error ${status}` }), { status, headers: cors });
    }
    const data = await anthropicResp.json();
    const rawText = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    const cleaned = rawText.replace(/```json\s*/gi, "").replace(/```\s*/gi, "").trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    let parsed;
    try {
      parsed = JSON.parse(match ? match[0] : cleaned);
    } catch {
      recordScan(data, false, "Couldn't read the AI's answer");
      return new Response(JSON.stringify({ error: "PARSE_ERROR", raw: rawText }), { status: 422, headers: cors });
    }
    // Safety net: a wine named only after its estate sometimes comes back with no name.
    // Use the producer/estate name so the Name field is never left empty.
    if (parsed && !String(parsed.name || "").trim() && String(parsed.winery || "").trim()) {
      parsed.name = parsed.winery;
    }
    recordScan(data, true, labelScanSummary(parsed));
    // So the journal can note whether the reading was saved as it was or corrected
    // (rate_scan in supabase-scan-feedback.sql). null when usage tracking isn't set up.
    if (parsed && typeof parsed === "object") parsed.scan_id = scanClaim.id || null;
    return new Response(JSON.stringify(parsed), { status: 200, headers: cors });
  }
};
export {
  worker_default as default
};