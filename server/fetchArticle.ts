// Fetch a web article and extract its readable content, content-collector
// style: prefer a known text-rich content container (keeps ALL text and
// images), fall back to Mozilla Readability, then clean the result.
import { Readability } from "@mozilla/readability";
import { parseHtml, textOf } from "./html";
import { BlockedAddressError, BROWSER_UA, readCapped, safeFetch } from "./safeFetch";
import { cookieFor, loginFor, signIn, SiteLoginError } from "./siteAuth";

export const FETCH_HEADERS = {
  "User-Agent": BROWSER_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

// Ordered by preference; the first selector with a text-rich element wins.
const CONTENT_SELECTORS = [
  "[data-elementor-type='wp-post']",
  ".learndash-content-body",
  "article",
  "main",
  "[role='main']",
  "#content .entry-content",
  ".post-content",
];

// Elements that are never article content.
const JUNK_SELECTORS = [
  "script", "style", "noscript", "iframe", "svg", "form", "button",
  "nav", "aside", "header", "footer", "[role='navigation']",
  ".screen-reader-text",
].join(",");

export class FetchError extends Error {
  /**
   * Whether hand-pasting the page would actually get around this. False for a
   * bad URL, a PDF, or a timeout — offering the paste dialog there just sends
   * the user off to do work that cannot help.
   */
  readonly pasteable: boolean;
  constructor(message: string, pasteable = false) {
    super(message);
    this.pasteable = pasteable;
  }
}

/**
 * The site answered with a bot wall instead of the article. Worth its own type:
 * these products fingerprint the TLS handshake, so no retry and no amount of
 * header tuning gets through — only the user's own browser will, which is what
 * the paste fallback is for. Saying so beats a bare "HTTP 403", which reads
 * like a broken link and invites pointless retries.
 */
export class BlockedError extends FetchError {
  constructor(message: string) {
    super(message, true);
  }
}

// Substrings that identify a bot wall, mapped to the name worth reporting.
const BLOCK_VENDORS: [string, string][] = [
  ["captcha-delivery.com", "DataDome"],
  ["datadome", "DataDome"],
  ["cdn-cgi/challenge-platform", "Cloudflare"],
  ["cf-browser-verification", "Cloudflare"],
  ["just a moment...", "Cloudflare"],
  ["_incapsula_resource", "Imperva"],
  ["px-captcha", "PerimeterX"],
  ["perimeterx", "PerimeterX"],
  ["please enable js", "a JavaScript bot wall"],
  ["enable javascript and cookies", "a JavaScript bot wall"],
  ["verifying you are human", "a JavaScript bot wall"],
];

/**
 * Name the bot wall behind a response, or null if it looks like an ordinary
 * error. Vendor markers are checked at any status because some walls answer
 * 200 with a challenge page; the status codes stand in as evidence only when
 * no marker is recognisable.
 */
// Statuses where a challenge page is plausible. A 404 or 500 is the origin's
// own error even when Cloudflare has injected its challenge script into the
// response, so matching markers there would report a dead link as a bot wall.
const WALL_STATUSES = new Set([200, 401, 403, 503]);

function detectBotWall(status: number, body: string): string | null {
  if (!WALL_STATUSES.has(status)) return null;
  const hay = body.slice(0, 20_000).toLowerCase();
  for (const [marker, vendor] of BLOCK_VENDORS) {
    if (hay.includes(marker)) return `blocks automated fetching (${vendor})`;
  }
  if (status === 401 || status === 403) {
    return `blocks automated fetching (HTTP ${status})`;
  }
  return null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

const PASTE_HINT = 'open it in your browser, then use "Paste article"';

export interface Article {
  url: string;
  title: string;
  html: string;
  /** Fetched signed in to the site, as a [[site_login]] subscriber. */
  authed?: boolean;
}

/** Find the most text-rich known content container, or null. */
function pickMainContent(doc: Document): Element | null {
  for (const selector of CONTENT_SELECTORS) {
    let best: Element | null = null;
    let bestLen = 0;
    doc.querySelectorAll(selector).forEach((el) => {
      const len = (el.textContent ?? "").trim().length;
      if (len > bestLen) {
        bestLen = len;
        best = el;
      }
    });
    if (best && bestLen > 200) return best;
  }
  return null;
}

/** Prefer the container's own <h1>, else the page's, else document.title. */
function pickTitle(doc: Document, main: Element): string {
  const h1 = main.querySelector("h1") ?? doc.querySelector("h1");
  const heading = (h1?.textContent ?? "").trim();
  if (heading) return heading;
  return (doc.title || "").split(/\s[|–—]\s/)[0].trim();
}

/** Return the highest-resolution URL from a srcset attribute. */
function pickFromSrcset(srcset: string): string | null {
  const candidates = srcset
    .split(",")
    .map((part) => {
      const [url, descriptor] = part.trim().split(/\s+/);
      const width = descriptor?.endsWith("w")
        ? parseInt(descriptor)
        : descriptor?.endsWith("x")
          ? parseFloat(descriptor) * 1000
          : 0;
      return { url, width: isNaN(width) ? 0 : width };
    })
    .filter((c) => c.url);
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.width - a.width);
  return candidates[0].url;
}

/**
 * Clean extracted article HTML (content-collector's cleanHtml): drop junk
 * elements, emoji <img> → character, resolve image/anchor URLs to absolute,
 * flatten srcset, strip presentational attributes. Applied ONLY to fetched
 * web articles — newsletter email bodies are never cleaned this way.
 */
export function cleanArticleHtml(html: string, baseUrl: string): string {
  const doc = parseHtml(html);

  doc.querySelectorAll(JUNK_SELECTORS).forEach((el) => el.remove());

  doc.querySelectorAll("img.emoji").forEach((img) => {
    img.replaceWith(doc.createTextNode(img.getAttribute("alt") ?? ""));
  });

  doc.querySelectorAll("img").forEach((img) => {
    const srcset = img.getAttribute("srcset");
    let src = img.getAttribute("src") ?? img.getAttribute("data-src") ?? "";
    if (srcset) src = pickFromSrcset(srcset) ?? src;
    img.removeAttribute("srcset");
    if (src) {
      try {
        img.setAttribute("src", new URL(src, baseUrl).href);
      } catch {
        img.removeAttribute("src");
      }
    }
    if (!img.getAttribute("src")) img.remove();
  });

  doc.querySelectorAll("a[href]").forEach((a) => {
    try {
      const abs = new URL(a.getAttribute("href")!, baseUrl);
      if (abs.protocol === "http:" || abs.protocol === "https:") {
        a.setAttribute("href", abs.href);
      } else {
        a.removeAttribute("href");
      }
    } catch {
      a.removeAttribute("href");
    }
  });

  doc.querySelectorAll("*").forEach((el) => {
    for (const attr of [...el.attributes]) {
      const name = attr.name;
      if (
        name === "style" || name === "class" || name === "id" ||
        name.startsWith("data-") || name.startsWith("aria-") ||
        name.startsWith("on") || name === "role"
      ) {
        el.removeAttribute(name);
      }
    }
  });

  return doc.body?.innerHTML ?? html;
}

// HubSpot's click tracker doesn't answer with an HTTP redirect: it serves a
// 200 "You're being redirected" page that fingerprints the browser in JS
// before navigating. Its no-JS fallback <a> points at the tracker's own
// /track/ endpoint, which does redirect properly to the article.
const HUBSPOT_TRACKER = /(^|\.)hubspotlinks\.com$/i;

const isHubSpotTracker = (url: string) => HUBSPOT_TRACKER.test(hostOf(url));

/**
 * Where a JS redirect page served at pageUrl wants to go, or null if it isn't
 * one we recognise. Only HubSpot's tracker, and only a link back into that
 * tracker, so an article that merely links to HubSpot is never hijacked.
 */
export function interstitialTarget(pageUrl: string, body: string): string | null {
  if (!isHubSpotTracker(pageUrl)) return null;
  const doc = parseHtml(body.slice(0, 200_000), pageUrl);
  for (const a of doc.querySelectorAll("a[href]")) {
    let href: URL;
    try {
      href = new URL(a.getAttribute("href")!, pageUrl);
    } catch {
      continue;
    }
    if (
      href.protocol === "https:" && HUBSPOT_TRACKER.test(href.hostname) &&
      href.pathname.includes("/track/") && href.href !== pageUrl
    ) {
      return href.href;
    }
  }
  return null;
}

/**
 * Follow redirects and report where a URL actually lands, ignoring the status —
 * a bot wall still names the destination it refused to serve. Opaque shortcodes
 * (links.tldrnewsletter.com/uegIWW) carry no destination for unwrapTracking to
 * read, so only a request reveals it. Falls back to the input, because a slow
 * resolver must never cost the user a paste.
 */
export async function resolveFinalUrl(url: string, hops = 0): Promise<string> {
  const landed = await followRedirects(url);
  // A HEAD can't see HubSpot's JS redirect page; read it to find the way on.
  if (hops < 2 && isHubSpotTracker(landed)) {
    try {
      const resp = await safeFetch(landed, {
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(8_000),
      });
      const page = await readCapped(resp, MAX_PAGE_BYTES);
      const next = interstitialTarget(resp.url, page?.toString("utf8") ?? "");
      if (next) return resolveFinalUrl(next, hops + 1);
    } catch {
      /* fall through: the tracker URL is still better than nothing */
    }
  }
  return landed;
}

async function followRedirects(url: string): Promise<string> {
  // HEAD first: the redirect chain is all we want and there is no body to
  // download. But a redirector that rejects the method outright never
  // redirects at all, so fall back to GET when HEAD is refused — silently
  // keeping the shortcode is the failure this function exists to prevent.
  for (const method of ["HEAD", "GET"] as const) {
    let resp: Response;
    try {
      resp = await safeFetch(url, {
        method,
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return url; // unreachable or timed out; the caller's URL is all we have
    }
    // Nothing here reads the body; drop it so the socket returns to the pool.
    await resp.body?.cancel().catch(() => {});
    if (resp.url && resp.url !== url) return resp.url;
    if (resp.status !== 405 && resp.status !== 501) return url; // HEAD honoured
  }
  return url;
}

const MAX_PAGE_BYTES = 15 * 1024 * 1024;
const NOT_A_PAGE = /^\s*(image|audio|video|font)\/|^\s*application\/(pdf|zip|gzip|octet-stream|epub\+zip)/i;

/**
 * Parse a fetched page from its bytes, so a page served as ISO-8859-1 or
 * windows-1252 (plenty of Spanish news sites) keeps its accents instead of
 * arriving as UTF-8 mojibake.
 */
export function parsePage(bytes: Buffer, contentType: string, url: string): Document {
  // Bytes that decode cleanly as UTF-8 are UTF-8, whatever the labels say (or
  // don't: jsdom's fallback for an unlabelled page is windows-1252). Only the
  // rest goes through charset sniffing.
  try {
    return parseHtml(new TextDecoder("utf-8", { fatal: true }).decode(bytes), url);
  } catch {
    /* not UTF-8 */
  }
  const htmlType = /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(contentType);
  return parseHtml(bytes, url, htmlType ? contentType : undefined);
}

interface Page {
  url: string;
  status: number;
  ctype: string;
  bytes: Buffer;
  /** Only ever searched for ASCII markers and links; parsePage does the real decode. */
  body: string;
  /** The session cookie the final hop went out with, if any. */
  sentCookie: string | null;
}

/** One guarded download of an HTML page, with every refusal turned into a FetchError. */
async function fetchPage(url: string): Promise<Page> {
  let sentCookie: string | null = null;
  let resp: Response;
  try {
    resp = await safeFetch(
      url,
      { headers: FETCH_HEADERS, signal: AbortSignal.timeout(25_000) },
      // Asked per hop, so the last answer is what the final page was sent.
      { cookieFor: (hop) => (sentCookie = cookieFor(hop)) },
    );
  } catch (e) {
    throw new FetchError(e instanceof BlockedAddressError ? e.message : `fetch failed: ${e}`);
  }
  const ctype = resp.headers.get("content-type") ?? "";
  // A link to a PDF, a video or a download used to be read into memory whole
  // before anyone looked at what it was.
  if (resp.ok && NOT_A_PAGE.test(ctype)) {
    await resp.body?.cancel().catch(() => {});
    throw new FetchError(`not an HTML page (content-type: ${ctype})`);
  }
  const bytes = await readCapped(resp, MAX_PAGE_BYTES).catch(() => Buffer.alloc(0));
  if (bytes === null) {
    throw new FetchError(`page is too large to process (over ${MAX_PAGE_BYTES / 1024 / 1024} MB)`);
  }
  const body = bytes.toString("utf8");
  const host = hostOf(resp.url);
  if (!resp.ok) {
    // Rate limiting is the one refusal that time alone fixes; calling it a
    // block would send the user off to paste a page a retry would have got.
    if (resp.status === 429) {
      throw new FetchError(`${host} is rate-limiting us (HTTP 429) — wait a few minutes and retry`);
    }
    const wall = detectBotWall(resp.status, body);
    if (wall) throw new BlockedError(`${host} ${wall} — ${PASTE_HINT}`);
    throw new FetchError(`fetch failed: HTTP ${resp.status}`);
  }
  if (!ctype.includes("html") && !/^\s*<(!doctype|html)/i.test(body)) {
    throw new FetchError(`not an HTML page (content-type: ${ctype || "unknown"})`);
  }
  return { url: resp.url, status: resp.status, ctype, bytes, body, sentCookie };
}

/** WordPress marks the page of a signed-in visitor on its <body>. */
export function isLoggedIn(doc: Document): boolean {
  return !!doc.body?.classList.contains("logged-in");
}

/** hops counts JS redirect pages already followed, so two can't ping-pong. */
export async function fetchArticle(url: string, hops = 0): Promise<Article> {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new FetchError(`not a valid URL: ${url}`);
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new FetchError(`refusing to fetch non-http(s) URL: ${url}`);
  }
  let page = await fetchPage(url);
  const next = hops < 2 ? interstitialTarget(page.url, page.body) : null;
  if (next) return fetchArticle(next, hops + 1);
  let doc = parsePage(page.bytes, page.ctype, page.url);

  // A site the user subscribes to: what came back signed out is the teaser
  // above the paywall. Sign in and ask again rather than pass it off as the
  // article — and if that can't be done, say so instead of sending the teaser.
  let authed = false;
  if (loginFor(page.url)) {
    if (!isLoggedIn(doc)) {
      const site = hostOf(page.url);
      try {
        await signIn(page.url, page.sentCookie);
      } catch (e) {
        if (!(e instanceof SiteLoginError)) throw e;
        throw new FetchError(`${e.message} — ${PASTE_HINT}`, true);
      }
      page = await fetchPage(page.url);
      doc = parsePage(page.bytes, page.ctype, page.url);
      if (!loginFor(page.url) || !isLoggedIn(doc)) {
        throw new FetchError(
          `signed in to ${site} but it still serves the signed-out page — ${PASTE_HINT}`, true,
        );
      }
    }
    authed = true;
  }
  const { body, status } = page;
  const host = hostOf(page.url);

  let rawHtml: string;
  let title: string;
  const main = pickMainContent(doc);
  if (main) {
    rawHtml = main.innerHTML;
    title = pickTitle(doc, main);
  } else {
    const article = new Readability(doc).parse();
    if (!article?.content) {
      // A wall that answers 200 with a challenge page lands here, not above.
      const wall = detectBotWall(status, body);
      if (wall) throw new BlockedError(`${host} ${wall} — ${PASTE_HINT}`);
      throw new FetchError(
        `couldn't extract readable content from this page — ${PASTE_HINT}`, true,
      );
    }
    rawHtml = article.content;
    title = (article.title ?? "").trim();
  }

  const html = cleanArticleHtml(rawHtml, page.url);
  const textLength = textOf(html).trim().length;
  if (textLength < 200) {
    const wall = detectBotWall(status, body);
    if (wall) throw new BlockedError(`${host} ${wall} — ${PASTE_HINT}`);
    throw new FetchError(
      `extraction produced almost no text (paywall or JS-only page?) — ${PASTE_HINT}`, true,
    );
  }
  // A scraped <h1> can span nested elements (banners, badges), yielding a
  // multi-line textContent; collapse it so titles are always one line.
  return { url: page.url, title: (title || url).replace(/\s+/g, " ").trim(), html, authed };
}
