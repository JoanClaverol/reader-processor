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
const { htmlToText, toWinAnsi, podcastPrompts, buildDigest, digestName } = require("../dist-server/podcast");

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
  for (const count of [1, 2, 3, 4, 25, 120]) {
    const prompts = podcastPrompts(count);
    assert.deepEqual(Object.keys(prompts), ["debate", "story", "brief"]);
    for (const style of ["debate", "story", "brief"]) {
      for (const focus of ["key", "all"]) {
        const p = prompts[style][focus];
        assert.ok(p.length <= 500, `${style}/${focus}/${count}: ${p.length} chars`);
        // Whole sentences about the listener, never a description of the PDF.
        assert.match(p, /^I (have|want) /);
        assert.match(p, /\.$/);
        assert.doesNotMatch(p, /news pieces|Roundups|undefined|  /);
      }
    }
  }
  const many = podcastPrompts(20);
  assert.match(many.debate.key, /Pick the few stories that matter most and, for each, first explain/);
  assert.match(many.debate.all, /Go through every story and, for each, first explain/);
  assert.match(many.story.key, /connects the few stories that matter most/);
  assert.match(many.story.all, /leaving no story out/);
  assert.match(many.brief.all, /every story, the most important first/);
  // Nothing to choose between with three pieces: both focuses read the same.
  for (const style of ["debate", "story", "brief"]) {
    assert.equal(podcastPrompts(3)[style].key, podcastPrompts(3)[style].all);
    assert.equal(podcastPrompts(1)[style].key, podcastPrompts(1)[style].all);
  }
  assert.match(podcastPrompts(3).debate.key, /For each story, first explain/);
  // One piece has no "each story" and no thread to find between stories.
  const single = podcastPrompts(1);
  assert.match(single.debate.key, /own\. First explain in plain words/);
  assert.match(single.story.key, /why this is happening/);
  assert.doesNotMatch(single.story.key, /Find the thread|stories/);
  assert.match(single.brief.key, /^I have a few minutes and want to be up to date\. Say in one plain sentence/);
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

test("digestName names a digest after the newsletters it draws on", () => {
  const name = (from) => digestName(from, "Dec 11");
  assert.deepEqual(name(["El Orden Mundial"]),
    { title: "El Orden Mundial — Dec 11", filename: "El Orden Mundial Dec 11.pdf" });
  // Two issues of one newsletter are still one name.
  assert.equal(name(["TLDR", "TLDR AI", "TLDR"]).filename, "TLDR + TLDR AI Dec 11.pdf");
  assert.equal(name(["A", "B", "C", "D"]).title, "A, B + 2 more — Dec 11");
  // Nothing a file system refuses, and accents are kept.
  assert.equal(name(["elDiario.es | Adelanto de noticias"]).filename,
    "elDiario.es Adelanto de noticias Dec 11.pdf");
  assert.equal(name(["../Política: “hoy” 🤖"]).filename, "Política hoy Dec 11.pdf");
  assert.equal(name(["🤖", "  "]).filename, "News digest Dec 11.pdf");
  assert.equal(name(["x".repeat(90)]).filename, "x".repeat(40) + " Dec 11.pdf");
});

test("buildDigest makes a PDF whose xref points at every object", () => {
  const long = "<p>" + "word ".repeat(1500) + "</p><p>(parens) and \\ backslash</p>";
  const digest = buildDigest([
    { title: "First piece", html: long, source: "news.example", sourceUrl: "https://news.example/a" },
    { title: "Second piece", html: "<p>Short one.</p>", source: "A Newsletter" },
  ], [], new Date(2026, 11, 11));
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

// ---- site sign-in (paywalled articles) ----
const { parseSiteLogins } = require("../dist-server/config");
const siteAuth = require("../dist-server/siteAuth");
const { isLoggedIn } = require("../dist-server/fetchArticle");

const EOM = { host: "news.example", username: "reader", password: "s3cret-pw", loginUrl: "https://news.example/wp-login.php" };
const loginResponse = (cookies, status = 302) => {
  const headers = new Headers();
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status, headers });
};
const GOOD_COOKIES = [
  "wordpress_test_cookie=WP%20Cookie%20check; path=/; secure",
  "wordpress_sec_abc=reader%7C1%7Ctok; path=/wp-admin; secure; HttpOnly",
  "wordpress_logged_in_abc=reader%7C1%7Ctok; path=/; secure; HttpOnly",
  "wordpress_logged_in_abc=reader%7C1%7Ctok; path=/blog; secure; HttpOnly",
];

test("parseSiteLogins normalises the host and defaults to the WordPress login", () => {
  assert.deepEqual(parseSiteLogins(undefined), []);
  assert.deepEqual(
    parseSiteLogins([{ host: " WWW.News.Example ", username: "reader", password: "s3cret-pw" }]),
    [EOM],
  );
  const custom = parseSiteLogins([{ ...EOM, login_url: "https://www.news.example/entrar/" }]);
  assert.equal(custom[0].loginUrl, "https://www.news.example/entrar/");
});

test("parseSiteLogins refuses a login URL that would send the password elsewhere", () => {
  const base = { host: "news.example", username: "reader", password: "s3cret-pw" };
  for (const login_url of [
    "http://news.example/wp-login.php", "https://news.example.evil.test/wp-login.php",
    "https://evil-news.example/wp-login.php", "https://news.example:8443/wp-login.php", "nope",
  ]) {
    assert.throws(() => parseSiteLogins([{ ...base, login_url }]), /login_url/, login_url);
  }
  for (const bad of [{ ...base, password: "" }, { ...base, username: undefined }, { ...base, host: "https://news.example/" }, "x"]) {
    assert.throws(() => parseSiteLogins([bad]), (e) => !/s3cret-pw/.test(e.message));
  }
  assert.throws(() => parseSiteLogins({ host: "news.example" }), /\[\[site_login\]\]/);
});

test("the session cookie only ever goes to the configured site over https", async () => {
  siteAuth.configureSiteAuth({ logins: () => [EOM], fetcher: async () => loginResponse(GOOD_COOKIES) });
  await siteAuth.signIn("https://news.example/a", null);
  for (const url of ["https://news.example/a", "https://www.news.example/b?x=1", "https://NEWS.example/"]) {
    assert.match(siteAuth.cookieFor(url), /wordpress_logged_in_abc=/, url);
  }
  for (const url of [
    "http://news.example/a", "https://evil-news.example/a", "https://news.example.evil.test/a",
    "https://sub.news.example/a", "https://news.example:8443/a", "https://other.example/", "not a url",
  ]) {
    assert.equal(siteAuth.cookieFor(url), null, url);
    assert.equal(siteAuth.loginFor(url), null, url);
  }
});

test("cookieHeaderFrom keeps live cookies once and drops the ones being cleared", () => {
  assert.equal(
    siteAuth.cookieHeaderFrom([
      ...GOOD_COOKIES,
      "old_session= ; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/",
      "gone=deleted; Max-Age=0; path=/",
      "malformed",
    ]),
    "wordpress_test_cookie=WP%20Cookie%20check; wordpress_sec_abc=reader%7C1%7Ctok; wordpress_logged_in_abc=reader%7C1%7Ctok",
  );
});

test("signIn posts the WordPress form once for callers that race", async () => {
  const calls = [];
  siteAuth.configureSiteAuth({
    logins: () => [EOM],
    fetcher: async (url, init) => {
      calls.push({ url, init });
      await new Promise((r) => setTimeout(r, 10));
      return loginResponse(GOOD_COOKIES);
    },
  });
  await Promise.all([1, 2, 3, 4].map(() => siteAuth.signIn("https://news.example/a", null)));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://news.example/wp-login.php");
  assert.equal(calls[0].init.method, "POST");
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get("log"), "reader");
  assert.equal(form.get("pwd"), "s3cret-pw");
  assert.equal(form.get("rememberme"), "forever");
  // A request that went out before the sign-in finished reuses it, no second post.
  await siteAuth.signIn("https://news.example/b", null);
  assert.equal(calls.length, 1);
});

test("a refused sign-in is not repeated for ten minutes and never leaks the password", async () => {
  let calls = 0;
  let clock = 1_000_000;
  siteAuth.configureSiteAuth({
    logins: () => [EOM],
    now: () => clock,
    fetcher: async () => {
      calls++;
      return loginResponse(["wordpress_test_cookie=WP%20Cookie%20check; path=/"], 200);
    },
  });
  const refused = (e) =>
    e instanceof siteAuth.SiteLoginError && /news\.example did not accept/.test(e.message) &&
    !/s3cret-pw|reader\b/.test(e.message);
  await assert.rejects(siteAuth.signIn("https://news.example/a", null), refused);
  clock += 9 * 60_000;
  await assert.rejects(siteAuth.signIn("https://news.example/a", null), /not trying again for 1 min/);
  assert.equal(calls, 1);
  assert.equal(siteAuth.cookieFor("https://news.example/a"), null);
  clock += 2 * 60_000;
  await assert.rejects(siteAuth.signIn("https://news.example/a", null), refused);
  assert.equal(calls, 2);
});

test("corrected credentials are tried at once, without waiting out the old failure", async () => {
  let current = EOM;
  let calls = 0;
  siteAuth.configureSiteAuth({
    logins: () => [current],
    fetcher: async (_url, init) => {
      calls++;
      const ok = new URLSearchParams(init.body).get("pwd") === "right";
      return ok ? loginResponse(GOOD_COOKIES) : loginResponse([], 200);
    },
  });
  await assert.rejects(siteAuth.signIn("https://news.example/a", null), /did not accept/);
  current = { ...EOM, password: "right" };
  await siteAuth.signIn("https://news.example/a", null);
  assert.equal(calls, 2);
});

test("a session the site ignores is not renewed for every article", async () => {
  let calls = 0;
  let clock = 5_000_000;
  siteAuth.configureSiteAuth({
    logins: () => [EOM],
    now: () => clock,
    fetcher: async () => {
      calls++;
      return loginResponse([`wordpress_logged_in_abc=session${calls}; path=/`]);
    },
  });
  await siteAuth.signIn("https://news.example/a", null);
  const first = siteAuth.cookieFor("https://news.example/a");
  // The page still came back signed out with the brand-new cookie.
  await assert.rejects(siteAuth.signIn("https://news.example/a", first), /right after signing in/);
  assert.equal(calls, 1);
  // Weeks later the same thing means the session expired: sign in again.
  clock += 15 * 86_400_000;
  await siteAuth.signIn("https://news.example/a", first);
  assert.equal(calls, 2);
  assert.match(siteAuth.cookieFor("https://news.example/a"), /session2/);
  siteAuth.configureSiteAuth();
});

test("isLoggedIn reads WordPress's body class", () => {
  const page = (cls) => parsePage(Buffer.from(`<html><body class="${cls}"><p>x</p></body></html>`), "text/html", "https://news.example/a");
  assert.equal(isLoggedIn(page("single logged-in member")), true);
  assert.equal(isLoggedIn(page("single not-member not-logged-in")), false);
});

test("safeFetch asks for the cookie at every hop, so it never follows a redirect off-site", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), cookie: new Headers(init.headers).get("cookie"), ua: new Headers(init.headers).get("user-agent") });
    return seen.length === 1
      ? new Response(null, { status: 302, headers: { location: "https://8.8.8.8/landing" } })
      : new Response("ok");
  };
  try {
    const resp = await safeFetch(
      "https://93.184.216.34/start",
      { headers: { "User-Agent": "ua", Cookie: "stray=1" } },
      { cookieFor: (u) => (u.hostname === "93.184.216.34" ? "session=abc" : null) },
    );
    assert.equal(await resp.text(), "ok");
    assert.deepEqual(seen, [
      { url: "https://93.184.216.34/start", cookie: "session=abc", ua: "ua" },
      { url: "https://8.8.8.8/landing", cookie: null, ua: "ua" },
    ]);
    seen.length = 0;
    const first = await safeFetch("https://93.184.216.34/start", {}, { follow: false });
    assert.equal(first.status, 302);
    assert.equal(seen.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("fetchArticle signs in when a subscribed site serves the signed-out page", async () => {
  const { fetchArticle } = require("../dist-server/fetchArticle");
  const SITE = "93.184.216.34"; // an IP literal, so no DNS is needed
  const full = "<p>" + "The whole article, for subscribers only. ".repeat(20) + "</p>";
  const page = (cls, inner) =>
    new Response(`<!doctype html><html><head><title>Piece</title></head><body class="${cls}"><article><h1>Piece</h1>${inner}</article></body></html>`,
      { headers: { "content-type": "text/html; charset=utf-8" } });
  const realFetch = globalThis.fetch;
  const seen = [];
  const respond = (u, cookie) => {
    if (u.host === "8.8.8.8") {
      return new Response(null, { status: 302, headers: { location: `https://${SITE}/piece/` } });
    }
    if (u.pathname === "/wp-login.php") {
      return loginResponse(["wordpress_logged_in_abc=tok; path=/; secure"]);
    }
    return cookie?.includes("wordpress_logged_in_abc=tok")
      ? page("single logged-in", full)
      : page("single not-member", "<p>" + "Only the teaser above the paywall. ".repeat(10) + "</p>");
  };
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    const cookie = new Headers(init.headers).get("cookie");
    seen.push(`${init.method ?? "GET"} ${u.host}${u.pathname} ${cookie ? "cookie" : "-"}`);
    const resp = respond(u, cookie);
    // A hand-made Response has no url; a fetched one names what it answered.
    Object.defineProperty(resp, "url", { value: u.href });
    return resp;
  };
  siteAuth.configureSiteAuth({
    logins: () => [{ host: SITE, username: "reader", password: "s3cret-pw", loginUrl: `https://${SITE}/wp-login.php` }],
  });
  try {
    const article = await fetchArticle("https://8.8.8.8/track/abc");
    assert.equal(article.authed, true);
    assert.equal(article.url, `https://${SITE}/piece/`);
    assert.match(article.html, /for subscribers only/);
    assert.doesNotMatch(article.html, /teaser/);
    assert.deepEqual(seen, [
      "GET 8.8.8.8/track/abc -",          // the tracker never sees the session
      `GET ${SITE}/piece/ -`,
      `POST ${SITE}/wp-login.php cookie`,  // WordPress's test cookie only
      `GET ${SITE}/piece/ cookie`,
    ]);
    seen.length = 0;
    await fetchArticle(`https://${SITE}/piece/`);
    assert.deepEqual(seen, [`GET ${SITE}/piece/ cookie`]); // session reused, no second sign-in
  } finally {
    globalThis.fetch = realFetch;
    siteAuth.configureSiteAuth();
  }
});
