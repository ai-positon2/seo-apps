// ── Suggested fixes, written for each finding ───────────────────────────────
//
// The catalog says what to do about a rule ("add concise alt text that conveys
// the image's purpose"); this writes the fix itself for one finding: the alt
// text for that image, the title for that page, the label for that link, with
// the exact tag to paste. Every other rule gets a "general" fix: the change to
// make for this one finding (which URL to point the image at, which redirect to
// add), from the finding's evidence, a live check of what it points at, and
// the working URLs of the same crawl that look like what it meant.
//
// On request only (a button on the problem's page), a batch at a time: every
// suggestion is a model call, and an image one sends the image. Each page in a
// batch is fetched once (through safeEgress, as the crawler would) for the
// context the stored crawl does not keep — the text around an image, the
// page's main copy — and falls back to what the crawl stored when the fetch
// fails. One model call per page covers every finding the batch has on it.
//
// No I/O of its own beyond `fetchPage` and the model client, both injectable,
// so the tests run with neither.

const cheerio = require("cheerio");
const axios = require("axios");
const { safeGet, safeAxiosConfig, assertPublicUrl } = require("../../services/safeEgress");
const {
  createLlmClient, DEFAULT_MODEL_ID, structuredTaskParams, assertNotTruncated,
} = require("../../services/llmProviders");

// What kind of copy each rule takes. A rule not listed gets a "general" fix:
// its remedy is a change (a URL, a redirect, a setting), not a piece of copy.
const KIND_BY_RULE = {
  "image-alt-missing": "alt",
  "open-graph-image-alt-missing": "ogImageAlt",
  "title-missing": "title",
  "title-short": "title",
  "title-long": "title",
  "title-duplicate": "title",
  "h1-title-duplicate": "title",
  "meta-missing": "meta",
  "meta-short": "meta",
  "meta-long": "meta",
  "meta-duplicate": "meta",
  "h1-missing": "h1",
  "h1-multiple": "h1",
  "h1-duplicate": "h1",
  "anchor-nondescriptive": "anchor",
  "anchor-missing": "anchor",
  "open-graph-description-missing": "ogDescription",
};

// The length each kind is written to, and what the model is told about it.
const LIMITS = {
  alt: { max: 125, brief: "alt text, at most 120 characters (usually far fewer), describing what the image shows and why it is on this page; no \"image of\"; empty only if the image is purely decorative" },
  ogImageAlt: { max: 125, brief: "og:image:alt text, at most 125 characters, describing the share image" },
  title: { max: 60, brief: "a unique page title of 30–60 characters, the page's main topic first, the brand last if it fits" },
  meta: { max: 160, brief: "a meta description of 120–160 characters that summarises this page and gives a reason to click" },
  h1: { max: 70, brief: "one H1 heading of at most 70 characters naming the page's main topic" },
  anchor: { max: 60, brief: "link text of 2–8 words saying where the link goes or what it does" },
  ogDescription: { max: 200, brief: "an og:description of 100–200 characters for social shares of this page" },
  general: { max: 450, brief: "the specific fix for this one finding, in one to three sentences: name the exact URL, element or setting to change and what to change it to" },
};

const MAX_BATCH = 25;
const PAGE_CONCURRENCY = 3;
const MAX_IMAGES_PER_CALL = 8;
const FETCH_TIMEOUT_MS = 15_000;
const MODEL_TIMEOUT_MS = 60_000;

const PROBE_TIMEOUT_MS = 8_000;
// Rules whose finding is the page itself answering an error.
const PAGE_ERROR_RULE = /(?:^|-)(?:4xx|5xx|404|broken|error)(?:-|$)/;
const MAX_CANDIDATES = 3;

const kindOf = (ruleId) => (ruleId ? KIND_BY_RULE[ruleId] || "general" : null);
const supportsRule = (ruleId) => Boolean(kindOf(ruleId));

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
const escAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const escText = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

function absolute(raw, base) {
  try { return new URL(raw, base).href; } catch { return null; }
}

function fileName(url) {
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop() || "";
    return decodeURIComponent(last).slice(0, 120);
  } catch { return ""; }
}

/** The exact tag to paste, built from the suggestion — never by the model. */
function snippetFor(kind, value, finding) {
  switch (kind) {
    case "alt": {
      const src = finding.targetUrl || "…";
      return `<img src="${escAttr(src)}" alt="${escAttr(value)}">`;
    }
    case "ogImageAlt": return `<meta property="og:image:alt" content="${escAttr(value)}">`;
    case "title": return `<title>${escText(value)}</title>`;
    case "meta": return `<meta name="description" content="${escAttr(value)}">`;
    case "h1": return `<h1>${escText(value)}</h1>`;
    case "anchor": return `<a href="${escAttr(finding.targetUrl || "…")}">${escText(value)}</a>`;
    case "ogDescription": return `<meta property="og:description" content="${escAttr(value)}">`;
    default: return "";
  }
}

/** Where to make the change, in words. */
function placeFor(kind, value) {
  switch (kind) {
    case "alt": return value ? "Set this alt attribute on the image." : "Decorative image: set alt=\"\" (no space) so screen readers skip it.";
    case "title": return "Replace the page's <title> in the <head>.";
    case "meta": return "Add or replace the meta description in the <head>.";
    case "h1": return "Use this as the page's only <h1>; turn any other H1s into H2s.";
    case "anchor": return "Replace the link's visible text (or add it as aria-label if the design needs the short label).";
    case "ogImageAlt": return "Add beside the og:image tag in the <head>.";
    case "ogDescription": return "Add to the <head> beside the other og: tags.";
    default: return "";
  }
}

// ── What a finding points at ────────────────────────────────────────────────

/** The target's answer now: { status, finalUrl } or { error }. */
async function defaultProbe(url) {
  try {
    await assertPublicUrl(url);
    const res = await axios.head(url, safeAxiosConfig({
      timeout: PROBE_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: () => true,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; SEOStudioBot/1.0; suggested fixes)" },
    }));
    const finalUrl = res.request?.res?.responseUrl || url;
    return { status: res.status, finalUrl: finalUrl !== url ? finalUrl : null };
  } catch (err) {
    return { error: String(err.code || err.message || "no response").slice(0, 80) };
  }
}

// "hero-banner-1200x600.webp" and "hero-banner.jpg" are the same picture to a
// person; the size suffix, extension and case are dropped before comparing.
function stem(url) {
  const name = fileName(url).toLowerCase();
  return name.replace(/\.[a-z0-9]{2,5}$/, "").replace(/[-_](?:\d+x\d+|scaled|copy|\d{1,2})$/g, "");
}
function pathTokens(url) {
  try {
    return new URL(url).pathname.toLowerCase().split(/[\/\-_.]+/).filter((t) => t.length > 2);
  } catch { return []; }
}

/**
 * Up to three working URLs of the same crawl that look like what a broken
 * link or image meant: the same file name first, then the most shared path
 * words. Images only match images, pages only pages.
 */
function candidatesFor(target, working = [], wantImage = false) {
  if (!target || !working.length) return [];
  const targetStem = stem(target);
  const targetTokens = new Set(pathTokens(target));
  const scored = [];
  for (const w of working) {
    if (!w?.url || w.url === target) continue;
    const isImage = /^image\//i.test(w.contentType || "") || /\.(?:jpe?g|png|gif|webp|avif|svg)(?:\?|$)/i.test(w.url);
    if (wantImage !== isImage) continue;
    let score = 0;
    if (targetStem && stem(w.url) === targetStem) score += 10;
    for (const t of pathTokens(w.url)) if (targetTokens.has(t)) score += 1;
    if (score >= 2) scored.push({ url: w.url, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, MAX_CANDIDATES).map((c) => c.url);
}

// ── Page context ────────────────────────────────────────────────────────────

async function defaultFetchPage(url) {
  const res = await safeGet(url, {
    timeout: FETCH_TIMEOUT_MS,
    maxContentLength: 5 * 1024 * 1024,
    responseType: "text",
    headers: { "User-Agent": "Mozilla/5.0 (compatible; SEOStudioBot/1.0; suggested fixes)" },
    validateStatus: (s) => s >= 200 && s < 400,
  });
  return typeof res.data === "string" ? res.data : String(res.data || "");
}

/** What the model needs from the live page, read once per page. */
function readPage(html, pageUrl) {
  const $ = cheerio.load(html);
  const lang = clean($("html").first().attr("lang")).slice(0, 20);
  const title = clean($("title").first().text());
  const meta = clean($('meta[name="description" i]').attr("content"));
  const h1s = $("h1").map((_, el) => clean($(el).text())).get().filter(Boolean).slice(0, 3);
  const h2s = $("h2").map((_, el) => clean($(el).text())).get().filter(Boolean).slice(0, 8);

  const images = new Map();
  $("img").each((_, el) => {
    const img = $(el);
    const raw = img.attr("src") || img.attr("data-src") || "";
    const src = absolute(raw, pageUrl);
    if (!src || images.has(src)) return;
    const figure = clean(img.closest("figure").find("figcaption").first().text());
    const parentText = clean(img.parent().text()).slice(0, 200);
    const link = img.closest("a");
    const heading = clean(img.closest("section, article, div").find("h1, h2, h3").first().text()).slice(0, 120);
    images.set(src, {
      caption: figure.slice(0, 200),
      nearbyText: parentText,
      heading,
      linksTo: link.length ? absolute(link.attr("href") || "", pageUrl) : null,
      title: clean(img.attr("title")).slice(0, 120),
    });
  });

  const links = new Map();
  $("a[href]").each((_, el) => {
    const a = $(el);
    const href = absolute(a.attr("href"), pageUrl);
    if (!href || links.has(href)) return;
    links.set(href, {
      text: clean(a.text()).slice(0, 80),
      around: clean(a.parent().text()).slice(0, 220),
    });
  });

  $("script, style, noscript, svg, nav, footer, header, form").remove();
  const mainText = clean(($("main").first().text() || $("article").first().text() || $("body").text())).slice(0, 2500);
  return { lang, title, meta, h1s, h2s, images, links, mainText, fetched: true };
}

function storedContext(stored = {}) {
  return {
    lang: "",
    title: clean(stored.title),
    meta: clean(stored.metaDescription),
    h1s: stored.h1 ? [clean(stored.h1)] : [],
    h2s: stored.h2 ? [clean(stored.h2)] : [],
    images: new Map(),
    links: new Map(),
    mainText: clean(stored.contentSample),
    fetched: false,
  };
}

// The language to write in: <html lang> when the page declares one, else
// English unless the page's own text is plainly in another language, which
// the model is left to judge from mainText. Without this the model wrote
// Spanish copy for an English site.
const LANGUAGE_NAMES = {
  en: "English", es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese",
  nl: "Dutch", ja: "Japanese", zh: "Chinese", ko: "Korean", hi: "Hindi", ar: "Arabic",
};
// English unless the page itself declares another language. Leaving it to the
// model ("the page's own language", then a field in the page data) still gave
// Spanish alt text on Gentle Dental, whose <html lang="en">.
function languageOf(ctx) {
  const code = String(ctx.lang || "").toLowerCase().split(/[-_]/)[0];
  if (code && LANGUAGE_NAMES[code]) return LANGUAGE_NAMES[code];
  return "English";
}

// A value that reads as Spanish, French, Portuguese or German when English
// was asked for: two or more of their function words, or accented letters
// English copy does not use.
const FOREIGN_WORDS = /\b(?:de|del|la|las|los|el|para|con|y|que|una|un|en|por|les|des|une|avec|pour|und|der|die|das|mit|für|com|uma|em|não)\b/gi;
const FOREIGN_LETTERS = /[áéíóúñ¿¡çãõàèùâêîôûäöüß]/gi;
function looksNotEnglish(text) {
  const s = String(text || "");
  return (s.match(FOREIGN_WORDS) || []).length >= 2 || (s.match(FOREIGN_LETTERS) || []).length >= 2;
}

// ── The model call ──────────────────────────────────────────────────────────

function systemPrompt(language) {
  return [
    "You are a senior technical SEO and accessibility editor. For each item, write the exact replacement copy for one finding on one web page.",
    `LANGUAGE: write every "value" in ${language} only, even when the image, its file name or any page text is in another language. Write "why" in English.`,
    "Be specific to this page and this element; never generic (\"Learn more\", \"Image\", \"Home page\").",
    "Do not invent facts, prices, names or claims that are not supported by the page context.",
    "For alt text: describe what the image shows and its purpose here, using the image itself when it is attached, plus its file name and nearby text. If it is a pure spacer, icon next to text that says the same thing, or decoration, set decorative true and value \"\". If the image is a link, describe where the link goes.",
    "For kind \"general\": write the fix for THIS finding only, never the rule's general advice. Name the exact URL or element and what to change it to. Use targetCheck (what the target answers now) and candidates (working URLs from the same site that look like what was meant): if a candidate is clearly the same asset or page, tell them to point the reference at it; if the target now works or redirects, say so and give the final URL to link to directly; otherwise say to restore the file at that address or remove the reference. Give \"before\" and \"after\" whenever the fix is a change to code or config: for a broken or redirected link or image, before = the tag as it is now (use found/targetUrl) and after = the same tag with the new URL; for a page that should redirect, before = \"\" and after = one redirect rule, e.g. \"Redirect 301 /old-path https://example.com/new-path\" (Apache) — say in value that it can be added in the CMS's redirect manager instead. Leave them empty only when there is no code to change.",
    "Return JSON: {\"fixes\":[{\"id\":\"<item id>\",\"value\":\"<the copy or the fix>\",\"decorative\":false,\"before\":\"\",\"after\":\"\",\"why\":\"<one short sentence>\"}]} with one entry per item.",
  ].join("\n");
}

function itemFor(finding, kind, ctx, extra = new Map()) {
  const item = {
    id: finding.id,
    kind,
    write: LIMITS[kind].brief,
    found: clean(finding.detectedValue || finding.detail).slice(0, 300),
  };
  if (kind === "alt") {
    const info = ctx.images.get(finding.targetUrl) || {};
    Object.assign(item, {
      imageUrl: finding.targetUrl || null,
      fileName: finding.targetUrl ? fileName(finding.targetUrl) : "",
      caption: info.caption || "",
      nearbyText: info.nearbyText || "",
      sectionHeading: info.heading || "",
      imageLinksTo: info.linksTo || "",
    });
  }
  if (kind === "anchor") {
    const info = ctx.links.get(finding.targetUrl) || {};
    Object.assign(item, {
      linkTarget: finding.targetUrl || "",
      currentLabel: info.text || clean(finding.detectedValue),
      textAroundLink: info.around || "",
    });
  }
  if (kind === "general") {
    const facts = extra.get(finding.id) || {};
    Object.assign(item, {
      rule: facts.rule || { id: finding.ruleId },
      detail: clean(finding.detail).slice(0, 400),
      targetUrl: finding.targetUrl || "",
      targetCheck: facts.targetCheck || null,
      candidates: facts.candidates || [],
    });
  }
  if (kind === "title" || kind === "meta") item.current = kind === "title" ? ctx.title : ctx.meta;
  if (kind === "h1") item.currentH1s = ctx.h1s;
  return item;
}

function userContent(pageUrl, ctx, items, withImages) {
  const text = JSON.stringify({
    page: {
      url: pageUrl,
      writeIn: languageOf(ctx),
      title: ctx.title,
      metaDescription: ctx.meta,
      h1: ctx.h1s,
      h2: ctx.h2s,
      mainText: ctx.mainText,
      contextSource: ctx.fetched ? "live page" : "stored crawl (the page could not be fetched now)",
    },
    items,
  });
  const parts = [{ type: "text", text }];
  if (withImages) {
    for (const item of items) {
      if (item.kind !== "alt" || !/^https?:\/\//i.test(item.imageUrl || "")) continue;
      if (/\.svg(\?|$)/i.test(item.imageUrl)) continue;
      parts.push({ type: "text", text: `Image for item ${item.id}:` });
      parts.push({ type: "image_url", image_url: { url: item.imageUrl, detail: "low" } });
    }
  }
  return parts;
}

async function askModel(client, pageUrl, ctx, items) {
  const hasImages = items.some((i) => i.kind === "alt" && /^https?:\/\//i.test(i.imageUrl || ""));
  const language = languageOf(ctx);
  const call = (withImages, insist = false) => client.chat.completions.create({
    model: client.model,
    messages: [
      { role: "system", content: systemPrompt(language) },
      { role: "user", content: userContent(pageUrl, ctx, items, withImages) },
      ...(insist ? [{ role: "user", content: `Your previous answer was not in ${language}. Answer again with every value in ${language}.` }] : []),
    ],
    response_format: { type: "json_object" },
    max_completion_tokens: 600 + items.reduce((n, i) => n + (i.kind === "general" ? 450 : 220), 0),
    ...structuredTaskParams(client),
  }, { timeout: MODEL_TIMEOUT_MS, maxRetries: 1 });
  let completion;
  let sawImages = hasImages;
  try {
    completion = await call(hasImages);
  } catch (err) {
    // An image the provider cannot download (hotlink protection, a 403)
    // fails the whole call; the text context still makes a usable suggestion.
    if (!hasImages) throw err;
    completion = await call(false);
    sawImages = false;
  }
  assertNotTruncated(completion);
  let parsed = JSON.parse(completion.choices?.[0]?.message?.content || "{}");
  // Asked once more when English copy came back in another language.
  if (language === "English" && (parsed.fixes || []).some((f) => looksNotEnglish(f?.value))) {
    const again = await call(sawImages, true);
    assertNotTruncated(again);
    const retried = JSON.parse(again.choices?.[0]?.message?.content || "{}");
    if (Array.isArray(retried.fixes) && retried.fixes.length) parsed = retried;
  }
  return { fixes: Array.isArray(parsed.fixes) ? parsed.fixes : [], sawImages };
}

// ── The batch ───────────────────────────────────────────────────────────────

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const at = next++;
      out[at] = await fn(list[at], at);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Suggested fixes for a batch of findings.
 *
 * @param {Array}  findings   the run's finding instances ({ id, ruleId, url, targetUrl, detail, detectedValue })
 * @param {object} [opts]
 * @param {Map}    [opts.storedPages] url → the crawl's stored result, the fallback context
 * @param {Function} [opts.fetchPage] url → html (tests stub it)
 * @param {object} [opts.client]      a createLlmClient client (tests stub it)
 * @param {Map}    [opts.catalog]     ruleId → catalog entry, for a general fix's rule
 * @param {Array}  [opts.workingUrls] [{ url, contentType }] answering 2xx in this crawl
 * @param {Function} [opts.probe]     url → { status, finalUrl } | { error } (tests stub it)
 * @returns {Promise<{ fixes: Object<string, object>, errors: Object<string, string> }>}
 *   fixes keyed by finding id: { kind, value, decorative, why, snippet, place, model, sawImage, context, generatedAt }
 */
async function suggestFixes(findings, opts = {}) {
  const usable = (findings || []).filter((f) => f && f.id && supportsRule(f.ruleId) && f.url).slice(0, MAX_BATCH);
  const fetchPage = opts.fetchPage || defaultFetchPage;
  const client = opts.client || createLlmClient(process.env.AI_FIX_MODEL || DEFAULT_MODEL_ID);
  const storedPages = opts.storedPages || new Map();
  const catalog = opts.catalog || new Map();
  const probe = opts.probe || defaultProbe;

  // A general fix's facts: its rule, what its target answers now, and the
  // working URLs that look like what it meant.
  const extra = new Map();
  const general = usable.filter((f) => kindOf(f.ruleId) === "general");
  await mapLimit(general, 5, async (f) => {
    const entry = catalog.get(f.ruleId);
    const facts = {
      rule: entry
        ? { id: f.ruleId, title: entry.title, description: entry.description, generalAdvice: entry.recommendation }
        : { id: f.ruleId },
    };
    // A link-shaped finding is about what it points at; an error page with
    // no target is about itself (a 404 page wants a redirect to the page
    // that replaced it).
    const target = f.targetUrl || (PAGE_ERROR_RULE.test(f.ruleId) ? f.url : "");
    if (target && /^https?:\/\//i.test(target)) {
      facts.targetCheck = await probe(target);
      const broken = facts.targetCheck.error || facts.targetCheck.status >= 400;
      if (broken) {
        const wantImage = /image/i.test(f.ruleId) || /\.(?:jpe?g|png|gif|webp|avif|svg)(?:\?|$)/i.test(target);
        facts.candidates = candidatesFor(target, opts.workingUrls || [], wantImage);
      }
    }
    extra.set(f.id, facts);
  });

  const byPage = new Map();
  for (const f of usable) {
    if (!byPage.has(f.url)) byPage.set(f.url, []);
    byPage.get(f.url).push(f);
  }

  const fixes = {};
  const errors = {};
  const generatedAt = new Date().toISOString();

  await mapLimit([...byPage.entries()], PAGE_CONCURRENCY, async ([pageUrl, pageFindings]) => {
    let ctx;
    try {
      ctx = readPage(await fetchPage(pageUrl), pageUrl);
    } catch {
      ctx = storedContext(storedPages.get(pageUrl));
    }
    // Images go to the model a few at a time; everything else in one call.
    const alts = pageFindings.filter((f) => kindOf(f.ruleId) === "alt");
    const rest = pageFindings.filter((f) => kindOf(f.ruleId) !== "alt");
    const chunks = [];
    for (let at = 0; at < alts.length; at += MAX_IMAGES_PER_CALL) chunks.push(alts.slice(at, at + MAX_IMAGES_PER_CALL));
    if (rest.length) {
      if (chunks.length && chunks[0].length + rest.length <= MAX_IMAGES_PER_CALL + 6) chunks[0] = chunks[0].concat(rest);
      else chunks.push(rest);
    }
    for (const chunk of chunks) {
      const items = chunk.map((f) => itemFor(f, kindOf(f.ruleId), ctx, extra));
      try {
        const { fixes: answers, sawImages } = await askModel(client, pageUrl, ctx, items);
        const byId = new Map(answers.map((a) => [String(a?.id), a]));
        for (const f of chunk) {
          const kind = kindOf(f.ruleId);
          const answer = byId.get(String(f.id));
          if (!answer || typeof answer.value !== "string") {
            errors[f.id] = "No suggestion came back for this finding.";
            continue;
          }
          const decorative = kind === "alt" && answer.decorative === true;
          let value = decorative ? "" : clean(answer.value);
          if (!decorative && !value) {
            errors[f.id] = "The suggestion came back empty.";
            continue;
          }
          if (value.length > LIMITS[kind].max + 20) value = `${value.slice(0, LIMITS[kind].max).replace(/\s+\S*$/, "")}…`;
          // A general fix's code is the model's own before/after; every other
          // kind's tag is built here from the copy.
          const code = (v) => String(v || "").trim().slice(0, 1_500);
          const before = kind === "general" ? code(answer.before) : "";
          const after = kind === "general" ? code(answer.after) : "";
          fixes[f.id] = {
            kind,
            value,
            decorative,
            why: clean(answer.why).slice(0, 240),
            snippet: kind === "general" ? after : snippetFor(kind, value, f),
            ...(before ? { before } : {}),
            ...(kind === "general" && extra.get(f.id)?.candidates?.length ? { candidates: extra.get(f.id).candidates } : {}),
            place: placeFor(kind, value),
            model: client.model,
            sawImage: kind === "alt" ? sawImages : undefined,
            context: ctx.fetched ? "live page" : "stored crawl",
            generatedAt,
          };
        }
      } catch (err) {
        for (const f of chunk) errors[f.id] = `Could not write a suggestion: ${err.message}`;
      }
    }
  });

  return { fixes, errors };
}

module.exports = {
  KIND_BY_RULE,
  MAX_BATCH,
  supportsRule,
  kindOf,
  suggestFixes,
  snippetFor,
  _private: { readPage, storedContext, itemFor, candidatesFor, stem },
};
