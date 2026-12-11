// Unit tests for the pure helpers, run against the compiled server:
//   pnpm test
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { noticeFlips } = require("../dist-server/bounces");
const { unwrapTracking } = require("../dist-server/extract");
const { epubFilename } = require("../dist-server/gmail");
const { buildEpub } = require("../dist-server/epub");
const { JSDOM } = require("jsdom");
const { interstitialTarget, parsePage } = require("../dist-server/fetchArticle");
const { isPrivateAddress, safeFetch, readCapped } = require("../dist-server/safeFetch");

test("unwrapTracking follows tracker query params and path segments", () => {
  assert.equal(
    unwrapTracking("https://t.example/c?u=https%3A%2F%2Fnews.example%2Fa"),
    "https://news.example/a",
  );
  assert.equal(
    unwrapTracking("https://tracking.tldrnewsletter.com/CL0/https:%2F%2Fnews.example%2Fa/1/xyz"),
    "https://news.example/a",
  );
});

test("unwrapTracking keeps an article whose attribution param holds a URL", () => {
  const url = "https://blog.example/post?ref=https://x.com/someone&utm_source=https://t.co";
  assert.equal(unwrapTracking(url), url);
});

test("epubFilename keeps accented words and stays ASCII", () => {
  assert.equal(epubFilename("¿Cómo estás?"), "Como estas.epub");
});

test("epubFilename gives distinct non-Latin titles distinct names", () => {
  const a = epubFilename("日本語の記事");
  const b = epubFilename("другая статья");
  assert.match(a, /^article-[0-9a-f]{8}\.epub$/);
  assert.notEqual(a, b);
  assert.equal(epubFilename("日本語の記事"), a); // a resend keeps its name
});

const row = (id, filename, created_at, status = "sent") =>
  ({ id, title: filename, detail: "", status, filename, created_at });

test("noticeFlips flips the earliest unanswered send of the mentioned file", () => {
  const rows = [
    row(1, "Foo.epub", "2026-10-06T08:00:00"),
    row(2, "Foo.epub", "2026-10-06T09:00:00"),
  ];
  const text = "We couldn't deliver Foo.epub due to E013.";
  const { flips, code } = noticeFlips(text, "2026-10-06T10:00:00", rows);
  assert.equal(code, "E013");
  assert.deepEqual(flips.map((r) => r.id), [1]);
});

test("noticeFlips doesn't let a shorter filename claim a longer one's mention", () => {
  const rows = [
    row(1, "Article.epub", "2026-10-06T08:00:00"),
    row(2, "My Great Article.epub", "2026-10-06T08:00:00"),
  ];
  const { flips } = noticeFlips("Problem with My Great Article.epub due to E999", "2026-10-06T09:00:00", rows);
  assert.deepEqual(flips.map((r) => r.id), [2]);
});

test("noticeFlips ignores sends outside the 24h window", () => {
  const rows = [row(1, "Foo.epub", "2026-10-01T08:00:00")];
  const { flips } = noticeFlips("Foo.epub due to E013", "2026-10-06T09:00:00", rows);
  assert.equal(flips.length, 0);
});

async function chapterOf(html) {
  const zip = await JSZip.loadAsync(await buildEpub("T", "a", [{ title: "T", html }]));
  return zip.file("OEBPS/chap001.xhtml").async("string");
}

test("buildEpub flattens layout tables but keeps data tables", async () => {
  const xhtml = await chapterOf(`
    <table><tr><td><p>layout cell</p>
      <table><caption>Prices</caption><tr><th>a</th></tr><tr><td>1</td></tr></table>
    </td></tr></table>`);
  assert.equal((xhtml.match(/<table/g) ?? []).length, 1);
  assert.match(xhtml, /<caption>Prices<\/caption>/);
  assert.match(xhtml, /<div[^>]*><p[^>]*>layout cell<\/p>/);
});

test("buildEpub strips media and '>' inside attribute values", async () => {
  const xhtml = await chapterOf(`<p title="a > b">x</p><iframe src="https://e.x"></iframe><script>1</script>`);
  assert.doesNotMatch(xhtml, /<iframe|<script/);
  assert.match(xhtml, /title="a b"/);
});

test("buildEpub chapters stay well-formed XML on Outlook-style markup", async () => {
  const xhtml = await chapterOf(`
    <div xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:x"><p fb:like="1" xml:lang="es">Hola<o:p>!</o:p></p></div>
    <v:shape><v:textbox>vml</v:textbox></v:shape>
    <p "="" a<b="1">odd</p><!-- a -- b --><p>ctl\u000b\u001f</p>`);
  // Parsing as XML throws on anything malformed.
  const doc = new JSDOM(xhtml, { contentType: "application/xhtml+xml" }).window.document;
  assert.match(doc.body.textContent, /Hola!/);
  assert.match(xhtml, /xml:lang="es"/);
  assert.doesNotMatch(xhtml, /o:p|v:shape|fb:like|<!--/);
});

test("parsePage honours the page's own charset instead of assuming UTF-8", () => {
  const latin1 = Buffer.from("<html><body><p>Cómo está España</p></body></html>", "latin1");
  const byHeader = parsePage(latin1, "text/html; charset=ISO-8859-1", "https://e.example/");
  assert.equal(byHeader.body.textContent, "Cómo está España");
  const withMeta = Buffer.from(
    '<html><head><meta charset="windows-1252"></head><body><p>Cómo está España</p></body></html>', "latin1");
  assert.equal(parsePage(withMeta, "text/html", "https://e.example/").body.textContent, "Cómo está España");
  const utf8 = Buffer.from("<html><body><p>Cómo está España</p></body></html>", "utf8");
  assert.equal(parsePage(utf8, "", "https://e.example/").body.textContent, "Cómo está España");
});

test("isPrivateAddress separates local and private ranges from public ones", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.9", "169.254.169.254",
    "100.100.100.100", "0.0.0.0", "::1", "fd7a:115c:a1e0::1", "fe80::1", "::ffff:127.0.0.1", "not-an-ip"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700::1111"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test("safeFetch refuses local targets, including numeric and bracketed forms", async () => {
  for (const url of ["http://127.0.0.1:8377/api/log", "http://localhost:8377/", "http://[::1]/",
    "http://2130706433/", "http://192.168.1.1/reboot", "file:///etc/passwd"]) {
    await assert.rejects(safeFetch(url), /refusing to fetch/, url);
  }
});

test("readCapped stops at the cap instead of buffering the whole body", async () => {
  assert.equal((await readCapped(new Response("hello"), 10)).toString(), "hello");
  assert.equal(await readCapped(new Response("x".repeat(1000)), 100), null);
  const declared = new Response("x", { headers: { "content-length": "999999" } });
  assert.equal(await readCapped(declared, 100), null);
});

const HS_PAGE = "https://cXK-504.na1.hubspotlinks.com/Ctc/OQ+113/cXK-504/VX3g0M4";
const HS_BODY = `<html><head><script>window.location.replace(targetURL);</script></head>
<body><h4>You're being redirected</h4>
<p>If you're not redirected in a few seconds,
<a href="https://cxk-504.na1.hubspotlinks.com/events/public/v1/encoded/track/tc/OQ+113/VX3g0M4?a=1&amp;b=0">click here</a></p>
</body></html>`;

test("interstitialTarget follows HubSpot's no-JS redirect link", () => {
  assert.equal(
    interstitialTarget(HS_PAGE, HS_BODY),
    "https://cxk-504.na1.hubspotlinks.com/events/public/v1/encoded/track/tc/OQ+113/VX3g0M4?a=1&b=0",
  );
});

test("interstitialTarget ignores pages off the tracker and links off it", () => {
  // An ordinary article that happens to link into HubSpot is left alone.
  assert.equal(interstitialTarget("https://news.example/a", HS_BODY), null);
  const offTracker = `<a href="https://evil.example/track/x">click here</a>`;
  assert.equal(interstitialTarget(HS_PAGE, offTracker), null);
});

// ---------- podcast export ----------
const zlib = require("node:zlib");
const { htmlToText, toWinAnsi, podcastPrompts, buildDigest } = require("../dist-server/podcast");

/** Inflate every content stream of a PDF built by renderPdf. */
function pdfStreams(pdf) {
  const raw = pdf.toString("latin1");
  const out = [];
  const re = /\/Length (\d+) \/Filter \/FlateDecode >>\nstream\n/g;
  for (let m; (m = re.exec(raw)); ) {
    const start = m.index + m[0].length;
    out.push(zlib.inflateSync(pdf.subarray(start, start + Number(m[1]))).toString("latin1"));
  }
  return out;
}

test("htmlToText keeps paragraphs apart and drops markup-only content", () => {
  const text = htmlToText(
    "<h2>Title</h2><p>First  one.</p><p>Second<br>line.</p>" +
    "<ul><li>a</li><li><p>b</p></li></ul><script>x()</script><img alt='pic' src='x'>",
  );
  assert.equal(text, "Title\nFirst one.\nSecond\nline.\n- a\n- b");
});

test("toWinAnsi folds what a standard PDF font can't show", () => {
  assert.equal(toWinAnsi("café “ok” — 5 → 6 ő 🎧 日本").toString("latin1"),
    "caf\xe9 \x93ok\x94 \x97 5 -> 6 o  ");
});

test("podcastPrompts stay inside the customisation box", () => {
  for (const count of [1, 3, 4, 25, 120]) {
    for (const roundup of [false, true]) {
      const prompts = podcastPrompts(count, roundup);
      for (const style of ["debate", "brief"]) {
        for (const focus of ["key", "all"]) {
          const p = prompts[style][focus];
          assert.ok(p.length <= 500, `${style}/${focus}/${count}: ${p.length} chars`);
        }
      }
    }
  }
  assert.match(podcastPrompts(20, true).debate.key, /^20 news pieces I picked\. Roundups are followed/);
  assert.match(podcastPrompts(20).debate.key, /Pick the 4-5 stories/);
  assert.match(podcastPrompts(20).brief.all, /every story in order/);
  // Nothing to choose between with three pieces: both focuses read the same.
  assert.equal(podcastPrompts(3).debate.key, podcastPrompts(3).debate.all);
  assert.match(podcastPrompts(1).brief.key, /^One news piece I picked\./);
});

test("roundupLinks drops junk and a sponsor's other links", () => {
  const { roundupLinks } = require("../dist-server/extract");
  const links = roundupLinks(
    '<a href="https://ads.example/x">Search that never fails your agents (Sponsor)</a>' +
    '<a href="https://ads.example/try">extract content directly from webpages</a>' +
    '<a href="https://news.example/a">A real story about something (3 minute read)</a>' +
    '<a href="https://nl.example/unsub">unsubscribe</a>',
  );
  assert.deepEqual(links.map((l) => l.url), ["https://news.example/a"]);
});

test("buildDigest marks a roundup and the articles pulled in from it", () => {
  const { text } = buildDigest([
    { title: "TLDR today", html: "<p>Blurbs.</p>", source: "TLDR" },
    { title: "Story", html: "<p>Full text.</p>", source: "news.example", sourceUrl: "https://news.example/a", via: "TLDR today" },
  ]);
  assert.match(text, /Source: TLDR\n\nThis is a roundup newsletter\./);
  assert.match(text, /Source: news\.example \(https:\/\/news\.example\/a\) — linked from "TLDR today"/);
});

test("buildDigest makes a PDF whose xref points at every object", () => {
  const long = "<p>" + "word ".repeat(1500) + "</p><p>(parens) and \\ backslash</p>";
  const digest = buildDigest([
    { title: "First piece", html: long, source: "news.example", sourceUrl: "https://news.example/a" },
    { title: "Second piece", html: "<p>Short one.</p>", source: "A Newsletter" },
  ], new Date(2026, 11, 11));
  assert.equal(digest.title, "News digest — Dec 11");
  assert.equal(digest.filename, "News digest Dec 11.pdf");
  assert.match(digest.text, /1\. First piece\n\nSource: news\.example \(https:\/\/news\.example\/a\)\n\n/);

  const raw = digest.pdf.toString("latin1");
  assert.ok(raw.startsWith("%PDF-1.4\n"));
  const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(raw)[1]);
  assert.equal(raw.slice(startxref, startxref + 5), "xref\n");
  const offsets = [...raw.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  offsets.forEach((offset, i) => {
    assert.ok(raw.startsWith(`${i + 1} 0 obj\n`, offset), `object ${i + 1} at ${offset}`);
  });

  const pages = pdfStreams(digest.pdf);
  assert.ok(pages.length > 1, "1500 words need more than one page");
  assert.equal(Number(/\/Count (\d+)/.exec(raw)[1]), pages.length);
  const all = pages.join("");
  assert.ok(all.includes("(2. Second piece) Tj"));
  assert.ok(all.includes("(\\(parens\\) and \\\\ backslash) Tj"));
});
