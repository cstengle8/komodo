/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * What a store page sells and for how much. gather() collects what the page
 * says, in the page's own process or from a page that was only fetched. read()
 * makes sense of it, and never trusts it to be more than text.
 */

// Only read() needs this. gather() runs in the page's process, where nothing may touch files.
const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  pageKey: "chrome://browser/content/komodo/KomodoSites.sys.mjs",
});

// ---- Money ----

const SIGNS = [
  [/(?:US|U\.S\.)\s?\$|\bUSD\b/i, "USD"], [/(?:CA|C)\s?\$|\bCAD\b/i, "CAD"], [/(?:AU|A)\s?\$|\bAUD\b/i, "AUD"], [/NZ\s?\$|\bNZD\b/i, "NZD"], [/HK\s?\$|\bHKD\b/i, "HKD"], [/S\$|\bSGD\b/, "SGD"], [/R\$|\bBRL\b/, "BRL"], [/MX\s?\$|\bMXN\b/i, "MXN"],
  [/€|\bEUR\b/i, "EUR"], [/£|\bGBP\b/i, "GBP"], [/\bCHF\b/i, "CHF"], [/₹|\bINR\b/i, "INR"], [/₩|\bKRW\b/i, "KRW"], [/zł|\bPLN\b/i, "PLN"], [/\bSEK\b/i, "SEK"], [/\bNOK\b/i, "NOK"], [/\bDKK\b/i, "DKK"], [/Kč|\bCZK\b/i, "CZK"], [/\bCNY\b|\bRMB\b|CN¥/i, "CNY"], [/JP¥|\bJPY\b/i, "JPY"],
];
const LANDS = { "co.uk": "GBP", ca: "CAD", "com.au": "AUD", "co.nz": "NZD", "co.jp": "JPY", jp: "JPY", cn: "CNY", in: "INR", ch: "CHF", se: "SEK", no: "NOK", dk: "DKK", pl: "PLN", "com.br": "BRL", "com.mx": "MXN", de: "EUR", fr: "EUR", it: "EUR", es: "EUR", nl: "EUR", at: "EUR", be: "EUR", ie: "EUR", fi: "EUR", eu: "EUR" };
const NUM = "\\d{1,3}(?:[.,'\\u2019\\u00a0\\u202f ]\\d{3})+(?:[.,]\\d{1,4})?(?!\\d)|\\d+(?:[.,]\\d{1,4})?";
const SIGN = "(?:(?:US|CA|AU|NZ|HK|MX|C|A|S|R|JP|CN)\\s?)?[$€£¥₹₩]|\\b(?:USD|CAD|AUD|NZD|HKD|SGD|BRL|MXN|EUR|GBP|CHF|INR|KRW|PLN|SEK|NOK|DKK|CZK|CNY|RMB|JPY)\\b|zł|Kč";
const MONEY = new RegExp(`(?:${SIGN})\\s*(?:${NUM})|(?:${NUM})\\s*(?:${SIGN})`, "i");

/** A number the way people write it: 1,234.56 or 1.234,56 or 12,50. */
export function amount(text) {
  let s = String(text).replace(/[\s\u00a0\u202f'\u2019]/g, "");
  if (!/^\d[\d.,]*$/.test(s)) {
    return null;
  }
  const last = Math.max(s.lastIndexOf("."), s.lastIndexOf(","));
  if (last >= 0) {
    const mark = s[last];
    const many = s.split(mark).length > 2;
    const both = s.includes(".") && s.includes(",");
    const after = s.length - last - 1;
    // 1,234 is a thousand and something. 0.125 is a price for one of many.
    if (many || (!both && after == 3 && !/^0/.test(s) && mark == ",") || (!both && after == 3 && last <= 3 && !/^0/.test(s))) {
      s = s.replace(/[.,]/g, "");
    } else {
      s = `${s.slice(0, last).replace(/[.,]/g, "")}.${s.slice(last + 1)}`;
    }
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** The first price in a piece of text: {price, currency}, or null. currency is null for a plain $ or ¥. */
export function money(text) {
  const s = String(text ?? "").replace(/\s+/g, " ").slice(0, 400);
  const m = MONEY.exec(s);
  if (!m) {
    return null;
  }
  const price = amount(new RegExp(NUM).exec(m[0])[0]);
  return price === null ? null : { price, currency: SIGNS.find(([r]) => r.test(m[0]))?.[1] ?? null, sign: /[$¥]/.exec(m[0])?.[0] ?? null };
}

/** A price from data for machines, where the point is always the decimal point. */
function plainPrice(v) {
  if (typeof v == "number") {
    return Number.isFinite(v) && v > 0 ? v : null;
  }
  const s = String(v ?? "").trim();
  const n = /^\d+(\.\d+)?$/.test(s) ? Number(s) : (money(s)?.price ?? amount(new RegExp(`^\\D*(${NUM})\\D*$`).exec(s)?.[1] ?? ""));
  return n > 0 ? n : null;
}

const code = c => (/^[A-Z]{3}$/i.test(String(c ?? "").trim()) ? String(c).trim().toUpperCase() : null);

export function format(price, currency) {
  if (price == null) {
    return "";
  }
  try {
    const fine = Math.abs(price * 100 - Math.round(price * 100)) > 1e-6;
    return new Intl.NumberFormat(undefined, { style: "currency", currency: currency || "USD", ...(fine ? { maximumFractionDigits: 4 } : {}) }).format(price);
  } catch {
    return `${price} ${currency ?? ""}`.trim();
  }
}

// ---- Addresses ----

const SEARCHY = /^(?:ref|ref_|qid|sr|keywords|crid|sprefix|dib|dib_tag|_pos|_sid|_ss|_psq|srsltid|ved|queryid|position|algo_\w+|pd_rd_\w+|pf_rd_\w+|content-id|linkcode|tag|ascsubtag|_encoding|epid|hash|var_hash|itmmeta|itmprp|_trk\w*|_from|sc_\w+|cjevent|irclickid|clickid|gad_\w+|campaign\w*|cm_\w+|s_kwcid|ef_id|affiliate\w*|aff_\w+|from|source|qty|quantity)$/i;

/** One address for a product, however you got to it. Null if it's not on the web. */
export function partKey(url) {
  const key = lazy.pageKey(url);
  if (!key || !/^https?:/.test(key)) {
    return null;
  }
  const u = new URL(key);
  const amazon = /(^|\.)amazon\.[a-z.]+$/.test(u.hostname) && /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?=[/?]|$)/i.exec(u.pathname);
  if (amazon) {
    return `${u.origin}/dp/${amazon[1].toUpperCase()}`;
  }
  const ebay = /(^|\.)ebay\.[a-z.]+$/.test(u.hostname) && /\/itm\/(?:[^/]+\/)?(\d{9,})/.exec(u.pathname);
  if (ebay) {
    return `${u.origin}/itm/${ebay[1]}${u.searchParams.has("var") ? `?var=${u.searchParams.get("var")}` : ""}`;
  }
  for (const k of [...u.searchParams.keys()]) {
    SEARCHY.test(k) && u.searchParams.delete(k);
  }
  u.searchParams.sort();
  return u.href.replace(/\?$/, "").replace(/([^/])\/$/, "$1");
}

const STORES = { amazon: "Amazon", ebay: "eBay", digikey: "DigiKey", mouser: "Mouser", mcmaster: "McMaster-Carr", homedepot: "Home Depot", lowes: "Lowe’s", sigmaaldrich: "Sigma-Aldrich", aliexpress: "AliExpress", adafruit: "Adafruit", sparkfun: "SparkFun", thorlabs: "Thorlabs", grainger: "Grainger", newegg: "Newegg", bestbuy: "Best Buy", fishersci: "Fisher Scientific", kjlesker: "Kurt J. Lesker", misumi: "MISUMI", harborfreight: "Harbor Freight", rockauto: "RockAuto", newark: "Newark", etsy: "Etsy", bhphotovideo: "B&H" };

/** The store's name, from what the page calls itself or its address. */
function storeOf(url, said) {
  const host = new URL(url).hostname.replace(/^www\d?\./, "");
  const parts = host.split(".");
  const known = parts.find(p => STORES[p.replace(/-?us$/, "")]);
  if (known) {
    return STORES[known.replace(/-?us$/, "")];
  }
  said = tidy(said);
  if (said && said.length <= 32 && !/^https?:|\.\w{2,3}$/.test(said)) {
    return said;
  }
  const own = parts.length > 2 && /^(?:co|com|org|net|ac)$/.test(parts.at(-2)) ? parts.at(-3) : parts.at(-2) ?? host;
  return own[0].toUpperCase() + own.slice(1);
}

// ---- What the page says ----

const PRICEY = '[itemprop~="price" i], [class*="price" i], [id*="price" i], [data-testid*="price" i], [data-test*="price" i], [class*="amount" i], [data-price]';
const OLD = /(?:^|[-_ ])(?:old|was|list|msrp|rrp|strike|original|regular-price--crossed|compare|save|saving|discount|unit|per|shipping|total|subtotal|cart|install|monthly|from-price-old)(?:[-_ ]|$)/i;
const text = e => (e?.textContent ?? "").replace(/\s+/g, " ").trim();

/** The text of a price. Stores like to put the cents in a small box without a point. */
function priceText(e) {
  const hidden = e.querySelector('.a-offscreen, [class*="visually-hidden" i], [class*="visuallyhidden" i], [class*="sr-only" i]');
  if (hidden && MONEY.test(text(hidden))) {
    return text(hidden);
  }
  const whole = text(e);
  const small = [...e.querySelectorAll('sup, [class*="cent" i], [class*="fraction" i], [class*="decimal" i]')].map(text).find(s => /^\.?\d{2}$/.test(s));
  if (small && !/[.,]\d{2}(?!\d)/.test(whole)) {
    const i = whole.lastIndexOf(small.replace(".", ""));
    return i > 0 ? `${whole.slice(0, i).trimEnd()}.${whole.slice(i).trimStart()}` : whole;
  }
  return whole;
}

/** The prices you can see, the most likely one first. */
function visible(doc, win) {
  const seen = [];
  const head = doc.querySelector("h1")?.getBoundingClientRect();
  const y0 = head ? head.top + win.scrollY : 300;
  const add = (e, s) => {
    const m = s.length < 60 ? money(s) : null;
    const box = m?.price ? e.getBoundingClientRect() : null;
    if (!box?.width || !box.height) {
      return;
    }
    const look = win.getComputedStyle(e);
    let old = false;
    for (let p = e, i = 0; p && i < 4 && !old; p = p.parentElement, i++) {
      old = p.localName == "s" || p.localName == "del" || p.localName == "strike" || /line-through/.test(win.getComputedStyle(p).textDecorationLine) || (i < 2 && OLD.test(`${p.className?.baseVal ?? p.className} ${p.id}`));
    }
    if (look.visibility != "visible" || Number(look.opacity) == 0) {
      return;
    }
    let size = parseFloat(look.fontSize) || 12;
    for (const k of [...e.querySelectorAll("*")].slice(0, 12)) {
      /\d/.test(text(k)) && (size = Math.max(size, parseFloat(win.getComputedStyle(k).fontSize) || 0));
    }
    const away = Math.abs(box.top + win.scrollY - y0);
    const aside = e.closest('nav, footer, aside, header, [class*="recommend" i], [class*="related" i], [class*="carousel" i], [class*="also" i], [class*="sponsor" i], [class*="cart" i]');
    seen.push({ text: s.slice(0, 60), score: size * 4 - away / 25 - (old ? 200 : 0) - (aside ? 150 : 0) });
  };
  const marked = [...doc.querySelectorAll(PRICEY)].slice(0, 1500);
  for (const e of marked) {
    e.childElementCount < 14 && add(e, priceText(e));
  }
  if (!seen.length) {
    const walk = doc.createTreeWalker(doc.body ?? doc.documentElement, 4);
    for (let i = 0; i < 40000 && walk.nextNode(); i++) {
      const n = walk.currentNode;
      n.data.length < 60 && /\d/.test(n.data) && MONEY.test(n.data) && !/^(?:script|style|noscript)$/.test(n.parentElement?.localName) && add(n.parentElement, text(n.parentElement).length < 60 ? priceText(n.parentElement) : n.data);
    }
  }
  return seen.sort((a, b) => b.score - a.score).slice(0, 12);
}

/**
 * win: null for a page that isn't on the screen. brief: only what it takes to
 * tell whether this is a product.
 */
export function gather(doc, win = null, brief = false) {
  let room = 900000;
  const ld = [];
  for (const s of doc.querySelectorAll('script[type="application/ld+json" i]')) {
    const t = s.textContent;
    if (/product/i.test(t) && t.length <= room && ld.length < 30) {
      room -= t.length;
      ld.push(t);
    }
  }
  const meta = [];
  for (const m of doc.querySelectorAll("meta[property][content], meta[name][content]")) {
    const name = (m.getAttribute("property") ?? m.getAttribute("name")).toLowerCase();
    if (meta.length < 80 && /^(?:og:(?:title|type|site_name|price:\w+)|product:[\w:]+|twitter:(?:label|data)\d)$/.test(name)) {
      meta.push([name, m.getAttribute("content").slice(0, 500)]);
    }
  }
  const micro = {};
  const scope = doc.querySelector('[itemtype*="schema.org/Product" i], [itemtype*="schema.org/IndividualProduct" i]');
  if (scope) {
    for (const name of ["name", "price", "lowPrice", "priceCurrency", "sku", "mpn", "productID"]) {
      const e = [...scope.querySelectorAll(`[itemprop~="${name}" i]`)].find(x => (x.parentElement.closest('[itemtype*="/Product" i], [itemtype*="/IndividualProduct" i]') ?? scope) == scope);
      e && (micro[name] = (e.getAttribute("content") ?? text(e)).slice(0, 500));
    }
  }
  const spot = q => priceText(doc.querySelector(q) ?? doc.createElement("i")).slice(0, 80);
  const { hostname } = new URL(doc.documentURI == "about:blank" ? "https://x.invalid" : doc.documentURI);
  const spots = {};
  if (/(^|\.)amazon\./.test(hostname) || doc.getElementById("productTitle")) {
    spots.name = text(doc.getElementById("productTitle")).slice(0, 500);
    spots.price = ["#corePriceDisplay_desktop_feature_div .a-price:not(.a-text-price)", "#corePrice_feature_div .a-price:not(.a-text-price)", "#corePrice_desktop .a-price:not(.a-text-price)", "#price_inside_buybox", "#priceblock_ourprice", "#priceblock_dealprice"].map(spot).find(Boolean) ?? "";
  } else if (/(^|\.)ebay\./.test(hostname)) {
    spots.name = text(doc.querySelector("h1.x-item-title__mainTitle, h1")).slice(0, 500);
    spots.price = spot(".x-price-primary, #prcIsum");
  }
  return {
    ld, meta, micro, spots,
    title: String(doc.title).slice(0, 500),
    h1: text(doc.querySelector("h1")).slice(0, 500),
    canonical: (doc.querySelector('link[rel="canonical" i]')?.getAttribute("href") ?? "").slice(0, 2000),
    seen: win && !brief ? visible(doc, win) : [],
    picked: win && !brief ? String(win.getSelection() ?? "").trim().slice(0, 200) : "",
  };
}

// ---- Making sense of it ----

const NAMED = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", reg: "®", trade: "™", deg: "°", micro: "µ", times: "×", ohm: "Ω", omega: "ω", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", frac12: "½", frac14: "¼", frac34: "¾" };
function tidy(s) {
  return String(s ?? "").replace(/&(#x?[\da-f]+|\w+);/gi, (all, k) => {
    if (k[0] == "#") {
      const n = /^#x/i.test(k) ? parseInt(k.slice(2), 16) : Number(k.slice(1));
      return n > 31 && n < 0x110000 && !(n >= 0xd800 && n < 0xe000) ? String.fromCodePoint(n) : "";
    }
    return Object.hasOwn(NAMED, k.toLowerCase()) ? NAMED[k.toLowerCase()] : all;
  }).replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").replace(/\s+/g, " ").trim();
}

const list = v => (Array.isArray(v) ? v : v == null ? [] : [v]);
const typed = (o, re) => list(o?.["@type"]).some(t => re.test(String(t)));
const word = v => (typeof v == "string" || typeof v == "number" ? tidy(v) : v && typeof v == "object" && !Array.isArray(v) ? word(v.name ?? v["@value"]) : "");

function products(ld) {
  const out = [];
  const walk = (o, depth) => {
    if (!o || typeof o != "object" || depth > 6 || out.length > 300) {
      return;
    }
    if (Array.isArray(o)) {
      o.slice(0, 400).forEach(x => walk(x, depth + 1));
      return;
    }
    if (typed(o, /(?:^|\/)(?:Product|IndividualProduct|ProductModel|ProductGroup|Vehicle|Book)$/)) {
      out.push(o);
      return;
    }
    walk(o["@graph"], depth + 1);
    walk(o.mainEntity, depth + 1);
    walk(o.mainEntityOfPage, depth + 1);
  };
  for (const t of ld) {
    try {
      walk(JSON.parse(t), 0);
    } catch {
      try {
        walk(JSON.parse(t.replace(/^\s*(?:<!--|\/\/<!\[CDATA\[)|(?:-->|\/\/\]\]>)\s*$/g, "").replace(/[\u0000-\u001f]+/g, " ").replace(/,\s*([}\]])/g, "$1")), 0);
      } catch {} // not something anybody can read
    }
  }
  return out;
}

/** Every offer of a product and its variants: {price, currency, url, sku, low}. */
function offers(p, depth = 0) {
  const out = [];
  for (const o of list(p.offers).slice(0, 400)) {
    if (!o || typeof o != "object") {
      continue;
    }
    const inner = list(o.offers);
    if (inner.length && inner[0] && typeof inner[0] == "object") {
      out.push(...offers(o, depth));
      continue;
    }
    // Not the list price it's crossed out from, and not the one for a thousand.
    const specs = list(o.priceSpecification).filter(s => s && typeof s == "object" && !/ListPrice|SRP|Strikethrough/i.test(String(s.priceType ?? "")));
    const spec = specs.find(s => !(Number(s.eligibleQuantity?.minValue ?? s.eligibleQuantity?.value) > 1)) ?? specs[0];
    const price = plainPrice(o.price ?? spec?.price ?? o.lowPrice);
    const low = o.price == null && spec?.price == null && o.lowPrice != null && plainPrice(o.highPrice) !== price;
    price !== null && out.push({ price, currency: code(o.priceCurrency ?? spec?.priceCurrency), url: String(o.url ?? p.url ?? ""), sku: word(o.sku ?? p.sku), number: word(o.mpn ?? p.mpn ?? o.sku ?? p.sku), low });
  }
  depth < 2 && list(p.hasVariant).slice(0, 400).forEach(v => v && typeof v == "object" && out.push(...offers(v, depth + 1)));
  return out;
}

const same = (a, b) => Math.abs(a - b) < 0.005;

/**
 * {likely, name, price, currency, number, store, link, sure, others}, from what
 * gather() found. sure: the store said it outright, so it can be compared with
 * the last time. others: more prices on the page, in case it's one of those.
 */
export function read(raw, url) {
  const s = v => (typeof v == "string" ? v : "");
  const metas = new Map((Array.isArray(raw.meta) ? raw.meta : []).map(([k, v]) => [s(k), s(v)]));
  const get = k => metas.get(k) ?? "";
  const micro = raw.micro ?? {};
  const spots = raw.spots ?? {};
  const all = products((Array.isArray(raw.ld) ? raw.ld : []).map(s));
  const host = new URL(url).hostname;
  const here = partKey(url);

  // The canonical address leaves out which size or color it is, so that comes along.
  let link = here;
  try {
    const c = raw.canonical ? new URL(s(raw.canonical), url) : null;
    if (c && c.hostname == host && c.pathname.length > 1 && /^https?:$/.test(c.protocol)) {
      for (const [k, v] of new URL(here).searchParams) {
        /^(?:variant|variation\w*|sku\w*|pid|var|size|colou?r|option\w*|part\w*|item\w*|id)$/i.test(k) && !c.searchParams.has(k) && c.searchParams.set(k, v);
      }
      link = partKey(c.href) ?? here;
    }
  } catch {} // an address nobody can read

  const land = LANDS[host.split(".").slice(-2).join(".")] ?? LANDS[host.split(".").at(-1)];
  // Several products on one page: the one it's named after.
  const title = tidy(raw.h1 || get("og:title") || raw.title).toLowerCase();
  const main = all.find(p => offers(p).length && title && (n => n && (title.includes(n) || n.includes(title)))(word(p.name).toLowerCase())) ?? all.find(p => offers(p).length) ?? all[0] ?? null;
  const own = main ? offers(main) : [];
  const metaPrice = plainPrice(get("product:price:amount") || get("og:price:amount") || get("product:sale_price:amount"));
  const metaCode = code(get("product:price:currency") || get("og:price:currency"));
  const fallback = own.find(o => o.currency)?.currency ?? metaCode ?? code(micro.priceCurrency) ?? land ?? null;
  const settle = m => m && { price: m.price, currency: m.currency ?? (m.sign == "¥" ? (fallback == "CNY" ? "CNY" : "JPY") : m.sign == "$" && fallback && /^(?:USD|CAD|AUD|NZD|HKD|SGD|MXN)$/.test(fallback) ? fallback : m.sign == "$" ? "USD" : fallback) };

  const seen = (Array.isArray(raw.seen) ? raw.seen : []).map(x => ({ ...settle(money(s(x?.text))), score: Number(x?.score) || 0 })).filter(x => x.price > 0);
  const picked = settle(money(s(raw.picked)));
  const at = settle(money(s(spots.price)));

  // The variant that's chosen, if the store says which.
  let mine = own;
  const byLink = own.filter(o => o.url && URL.canParse(o.url, url) && partKey(new URL(o.url, url).href) == here);
  const wants = [...new URL(url).searchParams.values()].filter(v => v.length > 3);
  const bySku = own.filter(o => o.sku && wants.includes(o.sku));
  mine = bySku.length ? bySku : byLink.length && byLink.length < own.length ? byLink : own;
  const prices = [...new Set(mine.map(o => o.price))];
  const fromData = prices.length == 1 && !mine[0].low ? mine[0] : null;

  const say = [
    picked && { ...picked, sure: false },
    at && { ...at, sure: true },
    fromData && { ...fromData, currency: fromData.currency ?? fallback, sure: true },
    // Several variants, but only one of their prices is on the screen.
    !fromData && seen[0] && mine.some(o => same(o.price, seen[0].price)) && { ...seen[0], sure: false },
    metaPrice && !mine.length && { price: metaPrice, currency: metaCode ?? fallback, sure: true },
    plainPrice(micro.price) && !mine.length && { price: plainPrice(micro.price), currency: code(micro.priceCurrency) ?? fallback, sure: true },
    seen[0]?.score > 0 && { ...seen[0], sure: false },
    mine[0] && { price: Math.min(...prices), currency: mine[0].currency ?? fallback, sure: false },
    plainPrice(micro.lowPrice) && { price: plainPrice(micro.lowPrice), currency: code(micro.priceCurrency) ?? fallback, sure: false },
    seen[0] && { ...seen[0], sure: false },
  ].filter(Boolean);
  const best = say[0] ?? null;
  const top = seen[0];
  // The page shows something else than its data says: a sale, or another size.
  const sure = !!best?.sure && (!top || top.score < 20 || seen.some(x => same(x.price, best.price)));
  const others = [];
  for (const o of sure ? [] : [...say.slice(1), ...seen.slice(0, 6), ...mine.slice(0, 12)]) {
    if (best && !(o.score < -20) && o.price && !same(o.price, best.price) && !others.some(x => same(x.price, o.price)) && others.length < 5) {
      others.push({ price: o.price, currency: o.currency ?? best.currency });
    }
  }

  const said = get("og:site_name");
  const suffix = new RegExp(`\\s+[|–—:-]\\s+(?:[^|–—]{0,30}${host.replace(/^www\./, "").split(".")[0].replace(/[^\w]/g, ".?")}[^|–—]{0,30}|${said.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") || "$^"})\\s*$`, "i");
  const name = tidy(spots.name || word(main?.name) || tidy(micro.name) || raw.h1 || get("og:title") || raw.title).replace(suffix, "").slice(0, 300);
  const number = (mine.length == 1 ? mine[0].number : "") || word(main?.mpn) || word(main?.sku) || tidy(micro.mpn || micro.sku || micro.productID) || (/\/dp\/(\w{10})$/.exec(here ?? "")?.[1] ?? "");
  return {
    likely: !!(all.length || metaPrice || micro.price || micro.name || /product/.test(get("og:type")) || at || (spots.name && /\/(?:dp|itm)\//.test(here ?? ""))),
    name, price: best?.price ?? null, currency: best ? best.currency ?? "USD" : fallback ?? "USD",
    number: number.slice(0, 80), store: storeOf(url, said), link, sure, others,
  };
}
