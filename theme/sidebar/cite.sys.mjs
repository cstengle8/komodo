/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Papers as data: finding DOIs, reading what Crossref, DataCite and websites
 * say about a paper, and writing citations. Nothing here touches the network
 * or a file, so it's easy to test.
 *
 * A paper: {title, authors, year, journal, volume, issue, pages, doi, status,
 * tags, pdf, note, link, abbreviation, publisher, kind, editors, abstract}, all
 * text the way it's shown in the table. Authors are "Family, Given; Family, Given".
 */

export const KINDS = { article: "Article", book: "Book", chapter: "Chapter", conference: "Conference paper", preprint: "Preprint", report: "Report", thesis: "Thesis", dataset: "Dataset", other: "Other" };
export const STYLES = { acs: "ACS", apa: "APA", ieee: "IEEE", nature: "Nature" };

const clean = s => String(s ?? "").replace(/\s+/g, " ").trim();
const first = v => (Array.isArray(v) ? v[0] : v);
const esc = s => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// ---- Finding out which paper it is ----

/** The first DOI in some text or address, or null. */
export function doiIn(text) {
  let s = String(text ?? "");
  const url = /^https?:/i.test(s);
  try {
    s = /%2f|%28|%3a/i.test(s) ? decodeURIComponent(s) : s;
  } catch {} // not something encoded after all
  const m = /\b10\.\d{4,9}\/\(SICI\)[^\s"]+/i.exec(s) ?? /\b10\.\d{4,9}(?:\.\d+)*\/[^\s"<>\u200b]+/.exec(s);
  if (!m) {
    return null;
  }
  let d = m[0].replace(/[\u2010-\u2015]/g, "-");
  if (url) {
    d = d.replace(/[?#&].*$/, "").replace(/\/(?:full|fulltext|pdf|epdf|pdfdirect|abstract|abs|meta|html|references|figures|summary|suppl_file|asset|download)(?:\/.*)?$/i, "").replace(/(?:v\d+)?\.(?:full|pdf|abstract|short|html?)(?:\.pdf|\+html|-text)?$/i, "");
    d = /^10\.(?:1101|64898)\//.test(d) ? d.replace(/v\d+$/, "") : d; // bioRxiv puts the version behind it
  }
  for (let last = ""; last != d; ) {
    last = d;
    d = d.replace(/[.,;:'"’”*\]}]+$/, "");
    if (/[)>]$/.test(d) && d.split(")").length > d.split("(").length) {
      d = d.slice(0, -1);
    }
  }
  return d.length > 8 ? d : null;
}

/** An arXiv number in some text or address, or null. */
export function arxivIn(text) {
  const m = /(?:arxiv\.org\/(?:abs|pdf|html|format)\/|arxiv[:.\s]\s*)(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})/i.exec(String(text ?? ""));
  return m?.[1] ?? null;
}

export const arxivDoi = id => `10.48550/arXiv.${id}`;
export const arxivOf = doi => /^10\.48550\/arxiv\.(.+)$/i.exec(doi ?? "")?.[1] ?? null;
export const sameDoi = (a, b) => !!a && !!b && a.toLowerCase() == b.toLowerCase();
export const doiLink = doi => `https://doi.org/${encodeURI(doi).replace(/[?#]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

const squash = s => String(s ?? "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** How much of a title is really in a text, from 0 to 1. PDFs lose spaces and hyphens, so those don't count. */
export function likeness(title, text) {
  const words = clean(title).split(/[\s\u2010-\u2015/-]+/).map(squash).filter(w => w.length > 3);
  const hay = squash(text);
  return words.length ? words.filter(w => hay.includes(w)).length / words.length : hay.includes(squash(title)) ? 1 : 0;
}

/** A title without anything that differs from place to place. */
export const titleKey = s => squash(s);
export const sameTitle = (a, b) => squash(a).length > 7 && squash(a) == squash(b);

// ---- Titles ----

const SUB = { 0: "₀", 1: "₁", 2: "₂", 3: "₃", 4: "₄", 5: "₅", 6: "₆", 7: "₇", 8: "₈", 9: "₉", "+": "₊", "-": "₋", "−": "₋", "(": "₍", ")": "₎", "=": "₌", x: "ₓ", n: "ₙ", m: "ₘ", a: "ₐ", e: "ₑ", o: "ₒ" };
const SUP = { 0: "⁰", 1: "¹", 2: "²", 3: "³", 4: "⁴", 5: "⁵", 6: "⁶", 7: "⁷", 8: "⁸", 9: "⁹", "+": "⁺", "-": "⁻", "−": "⁻", "(": "⁽", ")": "⁾", "=": "⁼", n: "ⁿ", i: "ⁱ" };
const small = (s, map) => ([...s].every(c => map[c]) ? [...s].map(c => map[c]).join("") : s);
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", alpha: "α", beta: "β", gamma: "γ", delta: "δ", theta: "θ", lambda: "λ", mu: "μ", sigma: "σ", omega: "ω", eacute: "é", uuml: "ü", ouml: "ö", auml: "ä" };
const entities = s => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (m, x, d, n) => {
  const c = x ? parseInt(x, 16) : d ? Number(d) : 0;
  return c ? (c < 0x110000 ? String.fromCodePoint(c) : "") : NAMED[n] ?? m;
});

/** A title as plain text. Publishers put HTML in them: Al<sub>2</sub>O<sub>3</sub> comes out as Al₂O₃. */
export function plainTitle(s) {
  let t = String(s ?? "");
  t = /&lt;\/?(?:su[bp]|i|b|em)&gt;/i.test(t) ? entities(t) : t;
  t = t.replace(/\s*<(?:mml:)?math\b[\s\S]*?<\/(?:mml:)?math>\s*/gi, m => ` ${m.replace(/<(?:mml:)?ms(u[bp])\b[^>]*>([\s\S]*?)<\/(?:mml:)?ms\1>/gi, (_, k, x) => {
    const parts = x.replace(/<\/(?:mml:)?m[ion]>/gi, "\u0001").replace(/<[^>]*>|\s+/g, "").split("\u0001").filter(Boolean);
    return parts.length > 1 ? parts[0] + small(parts.slice(1).join(""), k == "ub" ? SUB : SUP) : parts.join("");
  }).replace(/<[^>]*>|\s+/g, "")} `);
  t = t.replace(/\s*<su([bp])\b[^>]*>\s*([\s\S]*?)\s*<\/su\1>/gi, (_, k, x) => small(x.replace(/<[^>]*>/g, ""), k == "b" ? SUB : SUP));
  t = t.replace(/<\/?[a-z][^>]*>/gi, "");
  return clean(entities(t)).replace(/\s+([,;:.)])/g, "$1");
}

/** An abstract: the same, but paragraphs stay apart. */
const plainText = s => String(s ?? "").replace(/<(?:jats:)?title>\s*abstract\s*<\/(?:jats:)?title>/i, "").split(/<\/(?:jats:)?(?:p|title|sec)>/i).map(plainTitle).filter(Boolean).join("\n\n").slice(0, 20000);

// ---- Names ----

const GROUP = /\b(?:collaborations?|consortium|group|team|committee|council|commission|laborator(?:y|ies)|universit(?:y|ies)|institutes?|agency|department|ministry|society|association|organi[sz]ation|foundation|center|centre|company|corporation|press|inc|ltd|llc|academ(?:y|ies))\b/i;
const PARTICLE = /^(?:van|von|der|den|de|del|della|di|da|dos|du|la|le|ten|ter|zu|zur|af|al|el|bin|ibn)$/i;
const SUFFIX = /^(?:jr|sr|ii|iii|iv)\.?$/i;

/** One name as {family, given, suffix}, or {group} for one that isn't a person. */
export function name(s) {
  s = clean(s);
  const braces = /^\{(.*)\}$/.exec(s);
  if (braces) {
    return { group: braces[1] };
  }
  const parts = s.split(/\s*,\s*/);
  if (parts.length > 1) {
    const suffix = parts.slice(1).find(p => SUFFIX.test(p));
    return { family: parts[0], given: parts.slice(1).filter(p => p != suffix).join(" "), ...(suffix ? { suffix } : {}) };
  }
  const w = s.split(" ");
  if (w.length < 2 || w.length > 5 || GROUP.test(s) || /^the\s/i.test(s)) {
    return { group: s };
  }
  const suffix = SUFFIX.test(w.at(-1)) && w.length > 2 ? w.pop() : null;
  let i = w.length - 1;
  while (i > 1 && PARTICLE.test(w[i - 1])) {
    i--;
  }
  return { family: w.slice(i).join(" "), given: w.slice(0, i).join(" "), ...(suffix ? { suffix } : {}) };
}

export const names = s => clean(s).split(/\s*;\s*/).filter(Boolean).map(name);

const nameText = n => {
  if (n.group) {
    return name(n.group).group ? n.group : `{${n.group}}`;
  }
  return [n.family, n.given, n.suffix].filter(Boolean).join(", ") + (n.given || n.suffix ? "" : ",");
};
const joinNames = list => list.map(nameText).filter(s => s && s != ",").join("; ");

/** Names from Crossref and the like. */
const cslNames = list => joinNames((Array.isArray(list) ? list : []).map(a => {
  const family = clean(a?.family);
  const group = clean(a?.literal ?? a?.name);
  return family ? { family: [clean(a["non-dropping-particle"]), family].filter(Boolean).join(" ").replace(/[;]/g, ""), given: clean([a.given, a["dropping-particle"]].filter(Boolean).join(" ")).replace(/[,;]/g, " "), suffix: clean(a.suffix) } : { group: group.replace(/;/g, ",") };
}).filter(n => n.family || n.group));

/** "John D." and "JD" both as "J. D.", "Jean-Pierre" as "J.-P." */
export const initials = given => clean(given).replace(/\./g, ". ").split(/\s+/).filter(Boolean).flatMap(w => (/^\p{Lu}{2,3}$/u.test(w) ? [...w] : [w])).map(w => w.replace(/\.$/, "").split(/[-\u2010-\u2015]/).filter(Boolean).map(p => `${[...p][0]}.`).join("-")).join(" ");

/** "Smith", "Smith and Doe", "Smith et al." */
export function short(p) {
  const n = names(p.authors || p.editors).map(a => a.group ?? a.family);
  return n.length > 2 ? `${n[0]} et al.` : n.join(" and ");
}

/** "Smith and Doe, 2021", for the middle of a text. */
export const label = p => [short(p) || clean(p.title).split(" ").slice(0, 5).join(" "), p.year].filter(Boolean).join(", ");

// ---- What others say about a paper ----

const TYPE = [[/^(?:journal-article|article-journal|journal|review)$/, "article"], [/chapter|book-section|book-part|reference-entry|entry/, "chapter"], [/book|monograph/, "book"], [/proceedings|conference/, "conference"], [/posted-content|preprint/, "preprint"], [/report|standard/, "report"], [/thesis|dissertation/, "thesis"], [/dataset|database/, "dataset"]];
const kindOf = (type, doi, journal) => (/^10\.(?:48550|1101|64898|26434)\//.test(doi ?? "") ? "preprint" : TYPE.find(([re]) => re.test(type ?? ""))?.[1] ?? (journal ? "article" : "other"));
const yearOf = v => {
  const y = Number(v?.["date-parts"]?.[0]?.[0] ?? /\b(1[5-9]\d\d|20\d\d)\b/.exec(v?.raw ?? v ?? "")?.[1]);
  return y > 1400 && y < 2200 ? y : null;
};

/** A paper from CSL-JSON, or from Crossref's own answer, which is nearly the same. */
export function fromCSL(j) {
  const arxiv = arxivOf(clean(j.DOI));
  const doi = arxiv ? arxivDoi(arxiv) : clean(j.DOI) || null;
  const title = plainTitle(first(j.title));
  const sub = plainTitle(first(j.subtitle));
  const journal = plainTitle(first(j["container-title"]));
  const kind = kindOf(j.type, doi, journal);
  const abbr = [j["short-container-title"] ?? j["container-title-short"] ?? []].flat().map(plainTitle);
  const abbreviation = abbr.find(a => a.includes(".")) ?? abbr[0] ?? "";
  return {
    title: sub && !squash(title).includes(squash(sub)) ? `${title}: ${sub}` : title,
    authors: cslNames(j.author),
    // The year of the issue, which is what citations use. Many are online a year before.
    year: yearOf(j["published-print"]) ?? yearOf(j.issued) ?? yearOf(j.published) ?? yearOf(j.created),
    journal: journal || (arxiv ? "arXiv" : kind == "preprint" ? clean(first(j.institution)?.name ?? j.publisher) : ""),
    volume: clean(j.volume),
    issue: clean(j.issue),
    pages: pageText(j.page ?? j["article-number"] ?? j.number),
    doi,
    link: clean(j.resource?.primary?.URL) || (/^https?:/.test(j.URL ?? "") && !/doi\.org/.test(j.URL) ? j.URL : ""),
    abbreviation: abbreviation == journal ? "" : abbreviation,
    publisher: clean(j.publisher),
    kind: KINDS[kind],
    editors: cslNames(j.editor),
    abstract: plainText(j.abstract),
  };
}

const pageText = s => clean(s).replace(/\s*(?:--+|[-\u2010-\u2015])\s*/g, m => (/^\s*-+\s*$/.test(m) || /\S/.test(m) ? "–" : m));

/** A paper from the <meta> tags of its page. meta: [[name, content], ...] */
export function fromMeta(meta, { url = "", title = "" } = {}) {
  const all = new Map();
  for (const [k, v] of meta) {
    const key = k.toLowerCase().replace(/^bepress_/, "").replace(/^dcterms/, "dc").replace(/^(dc|prism|eprints):/, "$1.");
    const s = clean(v);
    s && all.set(key, [...(all.get(key) ?? []), s]);
  }
  const get = (...keys) => keys.map(k => all.get(k)?.[0]).find(Boolean) ?? "";
  const many = (...keys) => keys.map(k => all.get(k)).find(v => v?.length) ?? [];
  const arxiv = get("citation_arxiv_id").replace(/v\d+$/, "") || arxivIn(url);
  const ids = [...many("citation_doi"), ...many("prism.doi"), ...many("dc.identifier"), ...many("dc.identifier.doi"), ...many("doi"), ...many("publication_doi")];
  const doi = ids.map(doiIn).find(Boolean) ?? (arxiv ? arxivDoi(arxiv) : null) ?? doiIn(url);
  let people = many("citation_author", "citation_authors", "dc.creator", "dc.contributor.author", "dc.contributor", "eprints.creators_name");
  // Some put everybody in one tag.
  people = people.length == 1 && (people[0].includes(";") || people[0].split(",").length > 2) ? people[0].split(people[0].includes(";") ? ";" : ",") : people;
  const [a, z] = [get("citation_firstpage", "prism.startingpage"), get("citation_lastpage", "prism.endingpage")];
  const journal = plainTitle(get("citation_journal_title", "prism.publicationname", "citation_conference_title", "citation_inbook_title", "dc.source.title"));
  const kind = arxiv ? "preprint" : get("citation_dissertation_institution") ? "thesis" : get("citation_technical_report_institution", "citation_technical_report_number") ? "report" : get("citation_conference_title") ? "conference" : get("citation_inbook_title") ? "chapter" : journal ? "article" : "other";
  const named = plainTitle(get("citation_title", "dc.title", "eprints.title", "prism.title"));
  const abbreviation = clean(get("citation_journal_abbrev"));
  return {
    title: named || plainTitle(title),
    authors: joinNames(people.map(name)),
    year: yearOf(get("citation_publication_date", "citation_date", "prism.publicationdate", "citation_year", "dc.date", "dc.date.issued", "dc.issued", "citation_online_date", "eprints.date")),
    journal: journal || (arxiv ? "arXiv" : ""),
    volume: get("citation_volume", "prism.volume"),
    issue: get("citation_issue", "prism.number", "prism.issueidentifier"),
    pages: a && z && z != a ? `${a}–${z}` : a || pageText(get("citation_article_number")),
    doi,
    link: url,
    abbreviation: abbreviation == journal ? "" : abbreviation,
    publisher: clean(get("citation_publisher", "dc.publisher", "citation_dissertation_institution", "citation_technical_report_institution")),
    kind: KINDS[kind],
    editors: joinNames(many("citation_editor").map(name)),
    abstract: plainText(get("citation_abstract", "dc.description.abstract")),
    // Not kept: whether this page is about one paper at all, and where its PDF is.
    sure: !!(get("citation_title") || arxiv || (doi && (named || doiIn(url)))),
    file: get("citation_pdf_url"),
  };
}

/** Fills in what's missing in one from another. */
export function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if ((out[k] == null || out[k] === "") && v != null && v !== "") {
      out[k] = v;
    }
  }
  return out;
}

// ---- Citations ----

const I = "\u0001"; // italic on and off
const B = "\u0002"; // bold on and off
const it = s => (s ? `${I}${s}${I}` : "");
const bold = s => (s ? `${B}${s}${B}` : "");
const kindKey = p => Object.keys(KINDS).find(k => KINDS[k].toLowerCase() == clean(p.kind).toLowerCase()) ?? (p.journal ? "article" : "other");
const dot = s => (s && !/[.?!]$/.test(s.replace(/[\u0001\u0002]/g, "")) ? `${s}.` : s);
const back = n => (n.group ? n.group : [n.family, [initials(n.given), n.suffix].filter(Boolean).join(", ")].filter(Boolean).join(", "));
const front = n => (n.group ? n.group : [initials(n.given), n.family, n.suffix].filter(Boolean).join(" "));
const list = (n, sep, last, two = last) => (n.length < 2 ? n.join("") : n.length == 2 ? n.join(two) : `${n.slice(0, -1).join(sep)}${last}${n.at(-1)}`);

const WRITE = {
  acs(p, k) {
    const who = names(p.authors).map(back).join("; ");
    const eds = names(p.editors).map(back);
    const ed = eds.length ? `${eds.join("; ")}, Ed${eds.length > 1 ? "s" : ""}.` : "";
    const j = p.abbreviation || p.journal;
    if (k == "book") {
      return [dot(who || ""), `${it(p.title)};${who && ed ? ` ${ed};` : !who && ed ? ` ${ed};` : ""} ${[p.publisher, p.year].filter(Boolean).join(", ")}.`];
    }
    if (k == "chapter") {
      return [dot(who), dot(p.title), `In ${[it(p.journal), ed, [p.publisher, p.year].filter(Boolean).join(", "), p.pages && `pp ${p.pages}`].filter(Boolean).join("; ")}.`];
    }
    if (k == "report" || k == "thesis" || k == "dataset" || (k == "other" && !j)) {
      return [dot(who), `${[k == "thesis" ? `${p.title}. Thesis` : it(p.title), [p.publisher, p.year].filter(Boolean).join(", ")].filter(Boolean).join("; ")}.`];
    }
    const arxiv = arxivOf(p.doi);
    return [dot(who), dot(p.title), `${it(j)} ${[bold(p.year), arxiv ? `arXiv:${arxiv}` : [it(p.volume), p.issue && `(${p.issue})`].filter(Boolean).join(" "), arxiv ? "" : p.pages].filter(Boolean).join(", ")}.`];
  },
  apa(p, k) {
    const n = names(p.authors).map(back);
    const eds = names(p.editors);
    const who = n.length > 20 ? `${n.slice(0, 19).join(", ")}, . . . ${n.at(-1)}` : list(n, ", ", ", & ");
    const lead = who || (eds.length ? `${list(eds.map(back), ", ", ", & ")} (Ed${eds.length > 1 ? "s" : ""}.)` : "");
    const year = `(${p.year || "n.d."}).`;
    const own = k == "book" || k == "report" || k == "thesis" || k == "dataset" || k == "preprint";
    const start = lead ? [dot(lead), year, dot(own ? it(p.title) : p.title)] : [dot(own ? it(p.title) : p.title), year];
    if (k == "chapter") {
      const e = list(eds.map(front), ", ", ", & ", " & ");
      return [...start, `In ${[e && `${e} (Ed${eds.length > 1 ? "s" : ""}.)`, `${it(p.journal)}${p.pages ? ` (pp. ${p.pages})` : ""}`].filter(Boolean).join(", ")}.`, dot(p.publisher)];
    }
    if (own) {
      return [...start, dot(k == "preprint" ? p.journal || p.publisher : p.publisher)];
    }
    return [...start, dot([it(p.journal), it(p.volume) + (p.issue ? `(${p.issue})` : ""), p.pages].filter(Boolean).join(", "))];
  },
  ieee(p, k) {
    const n = names(p.authors).map(front);
    const eds = names(p.editors).map(front);
    const ed = eds.length ? `${list(eds, ", ", ", and ", " and ")}, Ed${eds.length > 1 ? "s" : ""}.` : "";
    const who = n.length > 6 ? `${n[0]} et al.` : list(n, ", ", ", and ", " and ");
    if (k == "book") {
      return [[who || ed, it(p.title)].filter(Boolean).join(", ").replace(/([^.])$/, "$1."), `${[p.publisher, p.year].filter(Boolean).join(", ")}${p.doi ? "" : "."}`];
    }
    const arxiv = arxivOf(p.doi);
    const place = k == "chapter" || k == "conference" ? `in ${[it(p.journal), ed].filter(Boolean).join(", ")}` : arxiv ? it("arXiv") : k == "report" || k == "thesis" ? p.publisher : it(p.abbreviation || p.journal);
    const said = `${who ? `${who}, ` : ""}“${p.title}${/[?!]$/.test(p.title) ? "" : ","}”`;
    const pp = p.pages && (/[–-]/.test(p.pages) ? `pp. ${p.pages}` : `Art. no. ${p.pages}`);
    return [said, [place, !arxiv && p.volume && `vol. ${p.volume}`, !arxiv && p.issue && `no. ${p.issue}`, !arxiv && pp, p.year, arxiv && `arXiv:${arxiv}`].filter(Boolean).join(", ") + (p.doi ? "" : ".")];
  },
  nature(p, k) {
    const n = names(p.authors).map(back);
    const eds = names(p.editors).map(back);
    const who = n.length > 5 ? `${n[0]} et al.` : list(n, ", ", " & ");
    const ed = eds.length ? `(ed${eds.length > 1 ? "s" : ""} ${eds.length > 5 ? `${eds[0]} et al.` : list(eds, ", ", " & ")})` : "";
    if (k == "book" || k == "report" || k == "thesis") {
      return [dot(who || ed), it(p.title), `(${[p.publisher, p.year].filter(Boolean).join(", ")}).`];
    }
    if (k == "chapter") {
      return [dot(who), dot(p.title), `in ${it(p.journal)}`, ed, [p.pages, `(${[p.publisher, p.year].filter(Boolean).join(", ")}).`].filter(Boolean).join(" ")];
    }
    const arxiv = arxivOf(p.doi);
    if (arxiv || k == "preprint") {
      return [dot(who), dot(p.title), `Preprint at`];
    }
    return [dot(who), dot(p.title), `${it(p.abbreviation || p.journal)} ${[bold(p.volume), p.pages].filter(Boolean).join(", ")}`, `(${p.year || "n.d."}).`];
  },
};

function write(p, style) {
  const q = { ...p, volume: clean(p.volume), issue: clean(p.issue), pages: clean(p.pages), year: clean(p.year) };
  const k = kindKey(q);
  const parts = WRITE[style](q, k).filter(s => s && !/^[\s.,;]*$/.test(s));
  const link = p.doi ? doiLink(p.doi) : p.link;
  if (style == "nature" ? k == "preprint" && link : link) {
    parts.push(style == "ieee" && p.doi ? `doi: ${p.doi}.` : style == "nature" ? `${link} (${q.year || "n.d."}).` : link);
  }
  return style == "ieee" ? parts.join(" ").replace(/([^.,”]) doi: /, "$1, doi: ") : parts.join(" ");
}

/** A citation as {text, html, markdown}. */
export function cite(p, style = "acs") {
  const s = write(p, style);
  const mark = (t, i, b) => t.replace(/\u0001([^\u0001]*)\u0001/g, i).replace(/\u0002([^\u0002]*)\u0002/g, b);
  return {
    text: mark(s, "$1", "$1"),
    html: mark(esc(s), "<i>$1</i>", "<b>$1</b>").replace(/(https?:\/\/[^\s<]+?)(?=\.?(?:\s|$))/, '<a href="$1">$1</a>'),
    markdown: mark(s.replace(/([*_[\]\\`])/g, "\\$1").replace(/https?:\S+/, u => u.replace(/\\([*_[\]])/g, "$1")), "*$1*", "**$1**"),
  };
}

// ---- BibTeX ----

const ascii = s => s.normalize("NFKD").replace(/ß/g, "ss").replace(/ø/gi, "o").replace(/ł/gi, "l").replace(/æ/gi, "ae").replace(/[^\x20-\x7e]/g, "");
const DULL = new Set("a an and the of on in for to with by from at as is are using via or its into".split(" "));

/** Something like smith2021electrorefining. */
export function keyOf(p) {
  const [n] = names(p.authors || p.editors);
  const word = ascii(clean(p.title)).toLowerCase().split(/[^a-z0-9]+/).find(w => w.length > 2 && !DULL.has(w)) ?? "";
  return `${ascii(n?.family ?? n?.group ?? "").toLowerCase().replace(/[^a-z]/g, "").slice(0, 24)}${p.year ?? ""}${word}` || "paper";
}

const UNSUB = Object.fromEntries(Object.entries(SUB).map(([a, b]) => [b, a == "−" ? "-" : a]));
const UNSUP = Object.fromEntries(Object.entries(SUP).map(([a, b]) => [b, a == "−" ? "-" : a]));
const run = (map, s) => [...s].map(c => map[c]).join("");
const SUBS = new RegExp(`[${Object.keys(UNSUB).join("")}]+`, "g");
const SUPS = new RegExp(`[${Object.keys(UNSUP).join("")}]+`, "g");
const tex = s => clean(s).replace(/\\/g, "\u0003").replace(/([&%$#_{}])/g, "\\$1").replace(/~/g, "\\textasciitilde{}").replace(/\^/g, "\\textasciicircum{}").replace(/\u0003/g, "\\textbackslash{}").replace(SUBS, m => `$_{${run(UNSUB, m)}}$`).replace(SUPS, m => `$^{${run(UNSUP, m)}}$`);
const ELEMENT = /^[^\p{L}]*(?:H|B|C|N|O|F|P|S|K|V|Y|W|U|He|Li|Ne|Na|Mg|Al|Si|Cl|Ar|Ca|Sc|Ti|Cr|Mn|Fe|Co|Ni|Cu|Zn|Ga|Ge|Se|Br|Kr|Rb|Sr|Zr|Nb|Mo|Tc|Ru|Rh|Pd|Ag|Cd|Sn|Sb|Te|Xe|Cs|Ba|La|Ce|Pr|Nd|Pm|Sm|Eu|Gd|Tb|Dy|Ho|Er|Tm|Yb|Lu|Hf|Ta|Re|Os|Ir|Pt|Au|Hg|Tl|Pb|Bi|Po|Rn|Fr|Ra|Ac|Th|Pa|Np|Pu|Am|Cm|Bk|Cf)[^\p{L}]*$/u;
/** Titles get their capitals taken away by most styles, unless they're in braces. */
const texTitle = s => clean(s).split(" ").map((w, i) => (/\p{Lu}/u.test(i ? w.replace(/^[^\p{L}]*\p{Lu}(?=\p{Ll}*[^\p{L}]*$)/u, "") : w.replace(/^[^\p{L}]*\p{Lu}/u, "")) || ELEMENT.test(w) || w.search(SUBS) >= 0 || w.search(SUPS) >= 0 ? `{${tex(w)}}` : tex(w))).join(" ");
const texNames = s => names(s).map(n => (n.group ? `{${tex(n.group)}}` : [n.family, n.suffix, n.given].filter(Boolean).map(tex).join(", "))).join(" and ");

export function toBibTeX(papers) {
  const used = new Set();
  return papers.map(p => {
    const k = kindKey(p);
    let key = keyOf(p);
    for (let i = 0, base = key; used.has(key); i++) {
      key = base + (i < 26 ? String.fromCharCode(97 + i) : i);
    }
    used.add(key);
    const type = { article: "article", book: "book", chapter: "incollection", conference: "inproceedings", report: "techreport", thesis: "phdthesis" }[k] ?? "misc";
    const arxiv = arxivOf(p.doi);
    const fields = {
      author: texNames(p.authors),
      editor: texNames(p.editors),
      title: texTitle(p.title),
      [{ incollection: "booktitle", inproceedings: "booktitle", article: "journal" }[type] ?? "howpublished"]: tex(p.journal),
      year: p.year,
      volume: tex(p.volume),
      number: tex(p.issue),
      pages: tex(p.pages).replace(/\s*[–—-]+\s*/g, "--"),
      [{ techreport: "institution", phdthesis: "school" }[type] ?? "publisher"]: tex(p.publisher),
      doi: clean(p.doi),
      url: clean(p.link || (p.doi ? "" : null)),
      ...(arxiv ? { eprint: arxiv, archivePrefix: "arXiv" } : {}),
      keywords: tex(p.tags),
    };
    return `@${type}{${key},\n${Object.entries(fields).filter(([, v]) => v != null && v !== "").map(([a, v]) => `  ${a} = {${v}}`).join(",\n")}\n}`;
  }).join("\n\n") + "\n";
}

const ACCENT = { "'": "\u0301", "`": "\u0300", "^": "\u0302", '"': "\u0308", "~": "\u0303", "=": "\u0304", ".": "\u0307", c: "\u0327", v: "\u030C", u: "\u0306", H: "\u030B", r: "\u030A", k: "\u0328", d: "\u0323", b: "\u0331" };
const LETTER = { ss: "ß", o: "ø", O: "Ø", l: "ł", L: "Ł", ae: "æ", AE: "Æ", oe: "œ", OE: "Œ", aa: "å", AA: "Å", i: "ı", j: "ȷ", alpha: "α", beta: "β", gamma: "γ", delta: "δ", Delta: "Δ", epsilon: "ε", theta: "θ", lambda: "λ", mu: "μ", nu: "ν", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", phi: "φ", chi: "χ", omega: "ω", Omega: "Ω", times: "×", pm: "±", circ: "°", degree: "°", textendash: "–", textemdash: "—", textasciitilde: "~", textbackslash: "\\", textasciicircum: "^", rightarrow: "→", to: "→", cdot: "·", ldots: "…", dots: "…" };

/** LaTeX as people write it in .bib files, as plain text. */
export function untex(s) {
  let t = String(s ?? "");
  t = t.replace(/\\(?:textsubscript|ensuremath\{_)\{([^{}]*)\}\}?/g, (_, x) => small(x, SUB)).replace(/\\textsuperscript\{([^{}]*)\}/g, (_, x) => small(x, SUP));
  t = t.replace(/\\(?:mathrm|text(?:it|bf|rm|tt|sc|sl)?|emph|textit|mbox|ce|mathit|mathbf)\s*\{/g, "{");
  t = t.replace(/\\([`'^"~=.])\s*(?:\{\s*\\?([a-zA-Z])\s*\}|\\?([a-zA-Z]))/g, (_, a, x, y) => ((x ?? y) + ACCENT[a]).normalize("NFC"));
  t = t.replace(/\\([cvuHrkdb])(?:\s+|\s*\{\s*\\?)([a-zA-Z])\}?/g, (_, a, x) => (x + ACCENT[a]).normalize("NFC"));
  t = t.replace(/\\([a-zA-Z]+)(?:\s*\{\}|\s+|(?![a-zA-Z]))/g, (m, x) => LETTER[x] ?? "");
  t = t.replace(/_\{?\s*([^\s{}$]+)\s*\}?(?=[^$]*\$)/g, (_, x) => small(x, SUB)).replace(/\^\{?\s*([^\s{}$]+)\s*\}?(?=[^$]*\$)/g, (_, x) => small(x, SUP));
  t = t.replace(/(^|[^\\])\$/g, "$1").replace(/(^|[^\\])\$/g, "$1").replace(/\\([&%$#_{} ])/g, (_, c) => (c == "{" ? "\u0001" : c == "}" ? "\u0002" : c)).replace(/[{}]/g, "").replace(/\u0001/g, "{").replace(/\u0002/g, "}");
  return clean(t.replace(/(^|[^\\])~/g, "$1 ").replace(/---/g, "—").replace(/--/g, "–").replace(/``|''/g, '"'));
}

/** Everything in a .bib file. */
export function fromBibTeX(text) {
  const out = [];
  const strings = { jan: "1", feb: "2", mar: "3", apr: "4", may: "5", jun: "6", jul: "7", aug: "8", sep: "9", oct: "10", nov: "11", dec: "12" };
  let i = 0;
  const skip = () => {
    while (i < text.length && /[\s,]/.test(text[i])) {
      i++;
    }
  };
  const value = () => {
    let v = "";
    for (;;) {
      skip();
      const c = text[i];
      if (c == "{" || c == '"') {
        let deep = 0;
        const from = ++i;
        for (; i < text.length; i++) {
          if (text[i] == "\\") {
            i++;
          } else if (text[i] == "{") {
            deep++;
          } else if (text[i] == "}" && (deep || c == "{")) {
            if (!deep--) {
              break;
            }
          } else if (text[i] == '"' && c == '"' && !deep) {
            break;
          }
        }
        v += text.slice(from, i++);
      } else {
        const m = /^[^\s,#}]+/.exec(text.slice(i, i + 300));
        if (!m) {
          return v;
        }
        i += m[0].length;
        v += strings[m[0].toLowerCase()] ?? m[0];
      }
      while (/\s/.test(text[i] ?? "")) {
        i++;
      }
      if (text[i] != "#") {
        return v;
      }
      i++;
    }
  };
  const start = /@\s*([a-zA-Z]+)\s*[{(]/g;
  for (let m; ((start.lastIndex = i), (m = start.exec(text))); ) {
    i = start.lastIndex;
    const type = m[1].toLowerCase();
    if (type == "comment" || type == "preamble") {
      continue;
    }
    const f = {};
    if (type != "string") {
      const key = /^\s*([^\s,=}]*)\s*(?=[,}])/.exec(text.slice(i, i + 400));
      i += key ? key[0].length : 0;
    }
    for (;;) {
      skip();
      const n = /^([a-zA-Z][\w:.+-]*)\s*=/.exec(text.slice(i, i + 200));
      if (!n) {
        break;
      }
      i += n[0].length;
      f[n[1].toLowerCase()] = value();
    }
    if (type == "string") {
      Object.assign(strings, f);
      continue;
    }
    const people = s => joinNames(String(s ?? "").replace(/\s+/g, " ").split(/\s+and\s+(?![^{]*\})/i).filter(x => clean(x) && !/^others$/i.test(clean(x))).map(x => {
      const whole = /^\s*\{([\s\S]*)\}\s*$/.exec(x);
      if (whole && !whole[1].includes("{")) {
        return { group: untex(whole[1]) };
      }
      const p = untex(x).split(/\s*,\s*/);
      return p.length == 3 ? { family: p[0], suffix: p[1], given: p[2] } : name(untex(x));
    }));
    const journal = untex(f.journal ?? f.journaltitle ?? f.booktitle ?? "");
    const arxiv = /arxiv/i.test(`${f.archiveprefix ?? ""}${f.eprinttype ?? ""}`) ? clean(f.eprint).replace(/v\d+$/, "") : arxivIn(journal);
    const doi = doiIn(untex(f.doi ?? "")) ?? doiIn(f.url) ?? (arxiv ? arxivDoi(arxiv) : null);
    const kind = { article: "article", book: "book", inbook: "chapter", incollection: "chapter", inproceedings: "conference", conference: "conference", proceedings: "book", techreport: "report", report: "report", phdthesis: "thesis", mastersthesis: "thesis", thesis: "thesis", dataset: "dataset" }[type] ?? (arxiv ? "preprint" : "other");
    out.push({
      title: untex(f.title), authors: people(f.author), year: yearOf(f.year ?? f.date), journal: arxiv && !journal ? "arXiv" : journal, volume: untex(f.volume), issue: untex(f.number ?? f.issue), pages: pageText(untex(f.pages)), doi,
      link: clean(f.url), tags: untex(f.keywords).replace(/\s*;\s*/g, ", "), abbreviation: untex(f.shortjournal), publisher: untex(f.publisher ?? f.institution ?? f.school), kind: KINDS[arxiv && kind == "article" ? "preprint" : kind], editors: people(f.editor), abstract: untex(f.abstract),
    });
  }
  return out.filter(p => p.title);
}

// ---- RIS, which nearly every other program reads ----

const RIS = { article: "JOUR", book: "BOOK", chapter: "CHAP", conference: "CPAPER", preprint: "UNPB", report: "RPRT", thesis: "THES", dataset: "DATA", other: "GEN" };

export const toRIS = papers => papers.map(p => {
  const k = kindKey(p);
  const [a, z] = clean(p.pages).split(/\s*[–-]\s*/);
  const who = n => (n.group ? n.group : [n.family, n.given, n.suffix].filter(Boolean).join(", "));
  const lines = [["TY", RIS[k]], ...names(p.authors).map(n => ["AU", who(n)]), ...names(p.editors).map(n => ["ED", who(n)]), ["TI", p.title], [k == "article" ? "JO" : "T2", p.journal], ["J2", p.abbreviation], ["VL", p.volume], ["IS", p.issue], ["SP", a], ["EP", z], ["PY", p.year], ["DO", p.doi], ["UR", p.link || (p.doi ? doiLink(p.doi) : "")], ["PB", p.publisher], ...clean(p.tags).split(/\s*,\s*/).map(t => ["KW", t]), ["AB", p.abstract]];
  return `${lines.filter(([, v]) => clean(v)).map(([t, v]) => `${t}  - ${clean(v)}`).join("\r\n")}\r\nER  - \r\n`;
}).join("\r\n");

export function fromRIS(text) {
  const out = [];
  let f = null;
  let last = null;
  for (const line of text.replace(/^\ufeff/, "").split(/\r?\n/)) {
    const m = /^([A-Z][A-Z0-9])\s{1,2}-\s?(.*)$/.exec(line);
    if (!m) {
      f && last && line.trim() && (f[last][f[last].length - 1] += ` ${line.trim()}`);
      continue;
    }
    const [, tag, v] = m;
    if (tag == "TY") {
      f = { TY: [v.trim()] };
    } else if (tag == "ER" && f) {
      const get = (...t) => clean(t.map(k => f[k]?.[0]).find(x => clean(x)));
      const all = (...t) => t.flatMap(k => f[k] ?? []);
      const [a, z] = [get("SP"), get("EP")];
      const doi = doiIn(get("DO", "M3")) ?? doiIn(get("UR", "L3"));
      const kind = Object.keys(RIS).find(k => RIS[k] == f.TY[0]) ?? { CONF: "conference", EJOUR: "article", MGZN: "article", JFULL: "article", EBOOK: "book", ECHAP: "chapter", EDBOOK: "book" }[f.TY[0]] ?? "other";
      out.push({
        title: plainTitle(get("TI", "T1", "CT")), authors: joinNames(all("AU", "A1").map(name)), year: yearOf(get("PY", "Y1", "DA")), journal: plainTitle(get("JO", "JF", "T2", "BT")), volume: get("VL"), issue: get("IS"), pages: pageText(z && z != a ? `${a}-${z}` : a), doi,
        link: get("UR"), tags: all("KW").map(clean).filter(Boolean).join(", "), abbreviation: get("J2", "JA"), publisher: get("PB"), kind: KINDS[kind], editors: joinNames(all("ED", "A2").map(name)), abstract: clean(get("AB", "N2")),
      });
      f = last = null;
    } else if (f) {
      (f[tag] ??= []).push(v);
      last = tag;
    }
  }
  return out.filter(p => p.title);
}

/** Reads whichever of the two it is. */
export const readList = text => (/^\s*TY\s{1,2}-/m.test(text) ? fromRIS(text) : fromBibTeX(text));
