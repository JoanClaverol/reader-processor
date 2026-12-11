// Local dashboard API: pick newsletter bodies/links, preview them, send to Kindle.
import express from "express";
import path from "path";
import { loadConfig, ROOT, type Config } from "./config";
import * as store from "./store";
import * as gmail from "./gmail";
import { cleanNewsletterHtml, analyzeNewsletter, domainOf, roundupLinks } from "./extract";
import { fetchArticle, cleanArticleHtml, resolveFinalUrl, FetchError } from "./fetchArticle";
import { loginFor } from "./siteAuth";
import { textOf, wordCountOfText } from "./html";
import { checkBounces } from "./bounces";
import { buildEpub, type EpubSection } from "./epub";
import { minutesFor, wordCountOf } from "./stats";
import { buildDigest, digestName, htmlToText, podcastPrompts } from "./podcast";
import { drainOutbox, notePiece, noteworthy } from "./llibreta";

const app = express();
app.disable("x-powered-by");

// The dashboard can read the user's email, so it must only ever answer the
// user's own browser: reject any request whose Host header isn't a loopback
// name (defeats DNS rebinding) and any state-changing request originating
// from another website. READER_PROCESSOR_HOSTS (comma-separated) adds names
// for a trusted private proxy, e.g. a `tailscale serve` *.ts.net hostname.
const LOCAL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  ...(process.env.READER_PROCESSOR_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
]);
app.use((req, res, next) => {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  if (!LOCAL_HOSTS.has(host)) {
    return res.status(403).json({ error: "Forbidden: non-local Host header" });
  }
  const origin = req.headers.origin;
  if (origin && req.method !== "GET") {
    let ok = false;
    try {
      ok = LOCAL_HOSTS.has(new URL(origin).hostname);
    } catch {
      ok = false;
    }
    if (!ok) return res.status(403).json({ error: "Forbidden: cross-origin request" });
  }
  // Origin is absent on cross-site GETs, so the check above can't stop another
  // website from making the server fetch arbitrary URLs (including LAN hosts)
  // via /api/preview/article. Browsers label every such request with
  // Sec-Fetch-Site; only the dashboard's own fetches say same-origin.
  const site = req.headers["sec-fetch-site"];
  if (req.path.startsWith("/api/") && (site === "cross-site" || site === "same-site")) {
    return res.status(403).json({ error: "Forbidden: cross-site request" });
  }
  next();
});
// A pasted article arrives as one JSON body, well past the 100kb default.
app.use(express.json({ limit: "8mb" }));

const STATIC_DIR = path.join(ROOT, "public");
app.use("/static", express.static(STATIC_DIR));
app.get("/", (_req, res) => res.sendFile(path.join(STATIC_DIR, "index.html")));

function parseSender(from: string): string {
  const m = /^"?([^"<]*)"?\s*<[^>]+>\s*$/.exec(from);
  const name = m?.[1]?.trim();
  return name || from.replace(/[<>]/g, "").trim();
}

async function getMessage(g: gmail.Gmail, msgId: string): Promise<store.CachedMessage> {
  const cached = store.getCachedMessages([msgId]).get(msgId);
  if (cached) return cached;
  const msg = await gmail.fetchMessage(g, msgId);
  store.cacheMessage(msg);
  return msg;
}

async function getArticleCached(url: string) {
  const cached = store.getArticle(url);
  // A copy fetched before the site had a [[site_login]] is the teaser above
  // the paywall; fetch it again signed in. Judged by where the article lives,
  // not by the key, which is usually a newsletter's tracking link.
  const stale = !!cached && !cached.authed && !!loginFor(cached.final_url);
  if (cached && !stale) return { url: cached.final_url, title: cached.title, html: cached.html };
  const article = await fetchArticle(url);
  store.putArticle(
    url, article.url, article.title, article.html, wordCountOf(article.html), !!article.authed,
  );
  return article;
}

async function loadNewsletters(config: Config) {
  const g = gmail.gmailClient();
  const ids = await gmail.listNewsletterIds(g, config.sourceLabel, config.daysBack);
  const cached = store.getCachedMessages(ids);
  // A cold cache (first run, or after the weekly prune) means one Gmail call
  // per message; a few at a time instead of strictly one after another.
  const missing = ids.filter((id) => !cached.has(id));
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const msg = await gmail.fetchMessage(g, missing[next++]);
      store.cacheMessage(msg);
      cached.set(msg.id, msg);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  const messages = ids.map((id) => cached.get(id)!);
  const sent = store.sentKeys();
  const wordCounts = store.articleWordCounts();
  return messages
    .map((msg) => {
      const { links, wordCount } = analyzeNewsletter(msg.html, msg.subject);
      return {
        id: msg.id,
        sender_display: parseSender(msg.sender),
        subject: msg.subject,
        date_iso: msg.date_iso,
        body_sent: sent.has(`body:${msg.id}`),
        minutes: minutesFor(wordCount),
        links: links.map((link) => ({
          ...link,
          minutes:
            link.minutes ??
            (wordCounts.has(link.url) ? minutesFor(wordCounts.get(link.url)!) : null),
          sent: sent.has(`link:${link.url}`),
        })),
      };
    })
    .sort((a, b) => (a.date_iso < b.date_iso ? 1 : a.date_iso > b.date_iso ? -1 : 0));
}

app.get("/api/newsletters", async (_req, res) => {
  try {
    const config = loadConfig();
    res.json({
      newsletters: await loadNewsletters(config),
      kindle_email: config.kindleEmail,
      days_back: config.daysBack,
      notes_enabled: config.llibreta !== null,
    });
  } catch (e) {
    const authRequired = gmail.isAuthError(e);
    res.status(authRequired ? 401 : 503).json({
      error: String((e as Error).message ?? e),
      code: authRequired ? "gmail_auth_required" : "setup_required",
    });
  }
});

app.get("/api/preview/body/:msgId", async (req, res) => {
  try {
    const g = gmail.gmailClient();
    const msg = await getMessage(g, req.params.msgId);
    res.json({ title: msg.subject, html: cleanNewsletterHtml(msg.html, msg.subject) });
  } catch (e) {
    res.status(500).json({ error: String((e as Error).message ?? e) });
  }
});

app.get("/api/preview/article", async (req, res) => {
  const url = String(req.query.url ?? "");
  try {
    const article = await getArticleCached(url);
    res.json({ title: article.title, html: article.html, url: article.url });
  } catch (e) {
    const status = e instanceof FetchError ? 502 : 500;
    res.status(status).json({
      error: String((e as Error).message ?? e),
      // Lets the dashboard offer the paste dialog only where it can help.
      pasteable: e instanceof FetchError && e.pasteable,
    });
  }
});

// A bot-walled article can still be read in the user's own browser. Accept a
// paste of what they see there into the same cache a successful fetch fills,
// so preview and send treat it like any other article from then on.
app.post("/api/article/paste", async (req, res) => {
  const url = String(req.body?.url ?? "");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return res.status(400).json({ error: "not a valid URL" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return res.status(400).json({ error: "URL must be http(s)" });
  }
  // Resolve first: a newsletter shortcode must not end up as the article's
  // host, or the EPUB credits the tracker and relative images resolve there.
  const finalUrl = await resolveFinalUrl(url);
  const html = cleanArticleHtml(String(req.body?.html ?? ""), finalUrl);
  // One text extraction feeds both the length check and the word count: each
  // is a full synchronous parse, and this body can be megabytes.
  const text = textOf(html).trim();
  if (text.length < 200) {
    return res
      .status(400)
      .json({ error: "pasted content is too short — needs at least 200 characters of text" });
  }
  const title =
    String(req.body?.title ?? "").replace(/\s+/g, " ").trim() || domainOf(finalUrl);
  // Keyed by the URL the dashboard asked for, so preview and send find it.
  // Marked as the subscriber's copy: it came from the user's own browser, and
  // a later signed-in refetch must not overwrite what they chose to paste.
  store.putArticle(url, finalUrl, title, html, wordCountOfText(text), true);
  res.json({ title, url: finalUrl });
});

/** `warning: true` marks bookkeeping that failed after a successful send. */
interface SendResult {
  title: string;
  ok: boolean;
  detail: string;
  warning?: boolean;
}

interface SendItem {
  kind: "body" | "link";
  msg_id: string;
  url?: string | null;
}

function isSendItem(x: unknown): x is SendItem {
  const item = x as Partial<SendItem> | null;
  return (
    typeof item?.msg_id === "string" && item.msg_id !== "" &&
    (item.kind === "body" || (item.kind === "link" && typeof item.url === "string"))
  );
}

interface Resolved {
  item: SendItem;
  section: EpubSection;
  /** The newsletter's sender, or the article's domain. */
  author: string;
}

/**
 * Resolve every item to a section (title + faithful html + source), in the
 * order given. `concurrency` is for a podcast that pulls in a roundup's twenty
 * links at once; sends stay one at a time.
 */
async function resolveItems(
  g: gmail.Gmail,
  items: SendItem[],
  onFail: (item: SendItem, shown: string, detail: string) => void,
  concurrency = 1,
): Promise<Resolved[]> {
  const resolveOne = async (item: SendItem): Promise<Resolved | null> => {
    let title: string | null = null;
    let url: string | null = item.url ?? null;
    try {
      const msg = await getMessage(g, item.msg_id);
      if (item.kind === "body") {
        return {
          item,
          section: { title: msg.subject, html: cleanNewsletterHtml(msg.html, msg.subject) },
          author: parseSender(msg.sender),
        };
      }
      const article = await getArticleCached(item.url as string);
      title = article.title;
      url = article.url;
      return {
        item,
        section: { title: article.title, html: article.html, sourceUrl: article.url },
        author: domainOf(article.url),
      };
    } catch (e) {
      onFail(item, title ?? url ?? item.msg_id, String((e as Error).message ?? e));
      return null;
    }
  };
  const slots: (Resolved | null)[] = new Array(items.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      slots[i] = await resolveOne(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return slots.filter((r): r is Resolved => r !== null);
}

const isSendItems = (items: unknown[]): items is SendItem[] => items.every(isSendItem);

app.post("/api/send", async (req, res) => {
  const items: unknown[] = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!isSendItems(items)) {
    return res.status(400).json({ error: "each item needs a msg_id and kind body|link (links need a url)" });
  }
  const bundle: boolean = !!req.body?.bundle && items.length > 1;
  // Asked for by the dashboard's switch; a request without it saves nothing.
  const wantNotes: boolean = req.body?.notes === true;
  // Setup problems (no config, no token) must reach the dashboard as JSON, not
  // as Express's HTML error page.
  let config: Config;
  let g: gmail.Gmail;
  try {
    config = loadConfig();
    g = gmail.gmailClient();
  } catch (e) {
    const authRequired = gmail.isAuthError(e);
    return res.status(authRequired ? 401 : 503).json({
      error: String((e as Error).message ?? e),
      code: authRequired ? "gmail_auth_required" : "setup_required",
    });
  }
  const results: SendResult[] = [];
  const touched = new Set<string>();
  // What reached the Kindle, to be kept as notes once the sends are done.
  const delivered: { r: Resolved; collection: string | null }[] = [];

  // The book is in Amazon's hands before this row is ever written, so a failed
  // write must never be reported as a failed send. It used to be: recordSent
  // sat inside the same try as sendEpub, and that catch called recordSent
  // again, so a database that refused one write refused both, the second throw
  // escaped the handler, and a delivered book left no row at all — which is
  // how a real Kindle bounce later arrived with nothing to match it against.
  // Same rule as the labelling below: bookkeeping reports, never overrules.
  const logSent = (
    item: SendItem,
    title: string,
    status: string,
    detail = "",
    filename: string | null = null,
  ) => {
    try {
      store.recordSent(item.msg_id, item.kind, item.url ?? null, title, status, detail, filename);
    } catch (e) {
      results.push({
        title: "send log",
        ok: false,
        warning: true,
        detail: `couldn't record "${title}" as ${status} — ${String((e as Error).message ?? e)}`,
      });
    }
  };

  const resolved = await resolveItems(g, items, (item, shown, detail) => {
    logSent(item, shown, "error", detail);
    results.push({ title: shown, ok: false, detail });
  });

  if (bundle && resolved.length > 0) {
    // One book, each item a chapter with its own TOC entry.
    const date = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const bookTitle = `Reading digest — ${date}`;
    // Only the build and the send belong in the try — see logSent above.
    let filename: string | null = null;
    let failure = "";
    try {
      const epub = await buildEpub(bookTitle, "reader-processor", resolved.map((r) => r.section));
      filename = await gmail.sendEpub(g, config.kindleEmail, bookTitle, epub);
    } catch (e) {
      failure = String((e as Error).message ?? e);
    }
    for (const r of resolved) {
      if (filename === null) {
        logSent(r.item, r.section.title, "error", failure);
        results.push({ title: r.section.title, ok: false, detail: failure });
        continue;
      }
      logSent(r.item, r.section.title, "sent", `in "${bookTitle}"`, filename);
      touched.add(r.item.msg_id);
      delivered.push({ r, collection: bookTitle });
      results.push({ title: r.section.title, ok: true, detail: `chapter of "${bookTitle}"` });
    }
  } else {
    for (const r of resolved) {
      let filename: string;
      try {
        const epub = await buildEpub(r.section.title, r.author, [r.section]);
        filename = await gmail.sendEpub(g, config.kindleEmail, r.section.title, epub);
      } catch (e) {
        const detail = String((e as Error).message ?? e);
        logSent(r.item, r.section.title, "error", detail);
        results.push({ title: r.section.title, ok: false, detail });
        continue;
      }
      logSent(r.item, r.section.title, "sent", "", filename);
      touched.add(r.item.msg_id);
      delivered.push({ r, collection: null });
      results.push({ title: r.section.title, ok: true, detail: "" });
    }
  }

  // Everything above has already been emailed and recorded as 'sent'. A Gmail
  // hiccup here used to escape the handler, so Express answered with an HTML
  // 500, the dashboard failed to parse it and reported every delivered book as
  // a failure. Labelling is bookkeeping: report it, never let it rewrite the
  // outcome. Per-message try/catch so one bad id can't skip the rest.
  if (touched.size > 0) {
    const warn = (detail: string) =>
      results.push({ title: `"${config.sentLabel}" label`, ok: false, warning: true, detail });
    try {
      const labelId = await gmail.ensureLabel(g, config.sentLabel);
      const failed = (
        await Promise.all(
          [...touched].map((msgId) =>
            gmail.addLabel(g, msgId, labelId).then(() => null, () => msgId)),
        )
      ).filter((id): id is string => id !== null);
      if (failed.length > 0) {
        warn(`couldn't label ${failed.length} of ${touched.size} message(s) — everything above was still sent`);
      }
    } catch (e) {
      warn(`${String((e as Error).message ?? e)} — everything above was still sent`);
    }
  }
  // What was sent is also kept as notes in the Llibreta, like a podcast's
  // articles. Bookkeeping again: it can add a warning, never undo a send.
  let notes: { queued: number; already: number } | undefined;
  const llibreta = wantNotes ? config.llibreta : null;
  if (llibreta && delivered.length > 0) {
    try {
      let queued = 0;
      for (const d of delivered) if (queueNote(d.r, "kindle", d.collection)) queued++;
      notes = { queued, already: delivered.length - queued };
      void drainOutbox(llibreta).catch(() => {});
    } catch (e) {
      results.push({
        title: "Llibreta notes",
        ok: false,
        warning: true,
        detail: `couldn't queue the notes — ${String((e as Error).message ?? e)} — everything above was still sent`,
      });
    }
  }
  res.json({ results, notes });
});

// The selection as one PDF for NotebookLM, plus the prompts for its Audio
// Overview. Nothing is emailed and nothing is kept: the dashboard hands the
// file to the phone's share sheet (or a download) itself.
const MIN_ARTICLE_WORDS = 150;

interface PodcastPiece extends Resolved {
  /** Title of the roundup newsletter this article was pulled in from. */
  via?: string;
}

/**
 * Everything a podcast is made of: the ticked items plus, for each roundup the
 * user asked to expand, the articles it links. Failures go to `results`.
 */
async function gatherPodcast(
  g: gmail.Gmail, items: SendItem[], expandIds: unknown[], results: SendResult[],
): Promise<{ pieces: PodcastPiece[]; from: string[] }> {
  // A roundup the user asked to expand brings its article links along, right
  // after it. `pulled` remembers which items came in that way and from where.
  const expand = new Set<unknown>(expandIds);
  const taken = new Set(items.filter((i) => i.kind === "link").map((i) => i.url));
  const pulled = new Map<SendItem, { via: string; title: string }>();
  const work: SendItem[] = [];
  for (const item of items) {
    work.push(item);
    if (item.kind !== "body" || !expand.has(item.msg_id)) continue;
    try {
      const msg = await getMessage(g, item.msg_id);
      for (const link of roundupLinks(msg.html, msg.subject)) {
        if (taken.has(link.url)) continue; // ticked by hand, or linked twice
        taken.add(link.url);
        const extra: SendItem = { kind: "link", msg_id: item.msg_id, url: link.url };
        pulled.set(extra, { via: msg.subject, title: link.title });
        work.push(extra);
      }
    } catch {
      /* resolveItems reports this same failure for the newsletter itself */
    }
  }

  const loaded = await resolveItems(g, work, (item, shown, detail) =>
    results.push({ title: pulled.get(item)?.title ?? shown, ok: false, detail }), 4);
  // A link nobody ticked has to earn its place: "manage your subscription" and
  // login walls fetch fine and say nothing.
  const resolved = loaded.filter((r) => {
    if (!pulled.has(r.item) || wordCountOf(r.section.html) >= MIN_ARTICLE_WORDS) return true;
    results.push({ title: r.section.title, ok: false, detail: "too short to be an article" });
    return false;
  });
  // The digest is named after the newsletters its pieces came out of. Each of
  // these messages was just read to resolve its item, so this is the cache.
  const from: string[] = [];
  for (const id of new Set(resolved.map((r) => r.item.msg_id))) {
    try {
      from.push(parseSender((await getMessage(g, id)).sender));
    } catch {
      /* it goes by the date alone */
    }
  }
  return { pieces: resolved.map((r) => ({ ...r, via: pulled.get(r.item)?.via })), from };
}

/** The podcast request both endpoints take, or the error to answer with. */
function podcastRequest(
  req: express.Request, res: express.Response,
): { g: gmail.Gmail; items: SendItem[]; expand: unknown[] } | null {
  const items: unknown[] = Array.isArray(req.body?.items) ? req.body.items : [];
  if (items.length === 0 || !isSendItems(items)) {
    res.status(400).json({ error: "each item needs a msg_id and kind body|link (links need a url)" });
    return null;
  }
  try {
    const expand = Array.isArray(req.body?.expand) ? req.body.expand : [];
    return { g: gmail.gmailClient(), items, expand };
  } catch (e) {
    const authRequired = gmail.isAuthError(e);
    res.status(authRequired ? 401 : 503).json({
      error: String((e as Error).message ?? e),
      code: authRequired ? "gmail_auth_required" : "setup_required",
    });
    return null;
  }
}

/** Put one resolved piece in the notes outbox; false when it was already saved or queued. */
function queueNote(
  r: Resolved, channel: "podcast" | "kindle", collection: string | null, via?: string,
): boolean {
  const piece = notePiece({
    kind: r.item.kind,
    msgId: r.item.msg_id,
    url: r.section.sourceUrl ?? r.item.url ?? null,
    title: r.section.title,
    source: r.author,
    via,
    text: htmlToText(r.section.html),
  }, channel, collection);
  return piece !== null && store.enqueueNote(piece);
}

/** The [llibreta] block, or null when there is none or the config can't be read. */
function llibretaConfig(): Config["llibreta"] {
  try {
    return loadConfig().llibreta;
  } catch {
    return null;
  }
}

app.post("/api/podcast", async (req, res) => {
  const asked = podcastRequest(req, res);
  if (!asked) return;
  const results: SendResult[] = [];
  const { pieces, from } = await gatherPodcast(asked.g, asked.items, asked.expand, results);
  if (pieces.length === 0) {
    return res.status(502).json({ error: "none of the selected items could be loaded", results });
  }
  const digest = buildDigest(pieces.map((r) => ({
    title: r.section.title,
    html: r.section.html,
    source: r.author,
    sourceUrl: r.section.sourceUrl,
    via: r.via,
  })), from);
  for (const r of pieces) {
    results.push({ title: r.section.title, ok: true, detail: "" });
    // The log is bookkeeping: a failed write must not cost the user the file.
    try {
      store.recordPodcast(
        r.item.msg_id, r.item.kind, r.section.sourceUrl ?? r.item.url ?? null,
        r.section.title, `in "${digest.title}"`,
      );
    } catch {
      /* the digest is still good */
    }
  }
  res.json({
    title: digest.title,
    filename: digest.filename,
    pdf_base64: digest.pdf.toString("base64"),
    text: digest.text,
    words: digest.words,
    pieces: pieces.length,
    prompts: podcastPrompts(pieces.length),
    notes_enabled: llibretaConfig() !== null,
    results,
  });
});

// The same pieces, kept as notes in the Llibreta so they can be asked about
// later. Its own request, made once the podcast has actually left the
// dashboard: preparing runs again at every switch of the dialog, and a digest
// that was only looked at is not something the user listened to. The pieces
// are gathered again rather than remembered from the prepare, which costs
// nothing (they are cached) and survives a restart in between.
app.post("/api/podcast/notes", async (req, res) => {
  const llibreta = llibretaConfig();
  if (!llibreta) return res.status(409).json({ error: "no [llibreta] block in config.toml" });
  const asked = podcastRequest(req, res);
  if (!asked) return;
  const { pieces, from } = await gatherPodcast(asked.g, asked.items, asked.expand, []);
  if (pieces.length === 0) {
    return res.status(502).json({ error: "none of the selected items could be loaded" });
  }
  const day = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const collection = digestName(from, day).title;
  // Only the news itself: not the roundup the stories were listed in.
  const keep = noteworthy(pieces.map((r) => ({
    r, kind: r.item.kind, msgId: r.item.msg_id, pulledIn: r.via !== undefined,
  }))).map((k) => k.r);
  let queued = 0;
  for (const r of keep) {
    if (queueNote(r, "podcast", collection, r.via)) queued++;
  }
  void drainOutbox(llibreta).catch(() => {});
  res.json({ queued, already: keep.length - queued });
});

app.get("/api/log", (_req, res) => {
  res.json({ entries: store.recentLog(), notes: store.outboxSummary() });
});

// Notes that could not be delivered wait in the outbox; look in on it every
// minute. Each note carries its own next-try time, so this is cheap when idle.
const notesPoll = () => {
  const llibreta = llibretaConfig();
  if (llibreta) void drainOutbox(llibreta).catch(() => {});
};
setTimeout(notesPoll, 8_000);
setInterval(notesPoll, 60_000);

// Bounces arrive minutes after a send; the background poll keeps the log
// honest so /api/log stays a plain local read (never blocks on Gmail).
const bouncePoll = () => checkBounces().catch(() => {});
setTimeout(bouncePoll, 5_000);
setInterval(bouncePoll, 5 * 60 * 1000);

const port = Number(process.env.PORT ?? 8377);
// Loopback only — never reachable from the local network.
app.listen(port, "127.0.0.1", () => {
  console.log(`reader-processor listening on http://localhost:${port}`);
});
