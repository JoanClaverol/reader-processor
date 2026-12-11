"use strict";
// Notes for the Llibreta. Its own file, so its own process: the store opens
// its database under READER_PROCESSOR_HOME, which has to be set before any
// module is loaded — and must never be the real data directory.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
process.env.READER_PROCESSOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "reader-notes-"));

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseLlibreta } = require("../dist-server/config");
const store = require("../dist-server/store");
const { postArticle, drainOutbox, retryDelayMs, plainUrl, noteworthy, notePiece, RejectedError } = require("../dist-server/llibreta");

const piece = (over = {}) => ({
  externalId: "https://example.com/a",
  messageId: "m1",
  kind: "link",
  url: "https://example.com/a",
  title: "An article",
  source: "example.com",
  via: "The Roundup",
  channel: "podcast",
  collection: "The Roundup — Dec 11",
  text: "First paragraph.\nSecond paragraph.",
  ...over,
});
const cfg = { url: "http://127.0.0.1:1/ingest/article", token: "s3cret" };
const log = () => store.recentLog().map((r) => `${r.status}:${r.title}:${r.detail}`);

test("parseLlibreta only lets the token travel over https or to this machine", () => {
  assert.equal(parseLlibreta(undefined), null);
  assert.deepEqual(
    parseLlibreta({ url: "http://127.0.0.1:8449/ingest/article", token: " t " }),
    { url: "http://127.0.0.1:8449/ingest/article", token: "t" },
  );
  assert.equal(parseLlibreta({ url: "https://notes.example/ingest/article", token: "t" }).token, "t");
  assert.throws(() => parseLlibreta({ url: "http://notes.example/ingest/article", token: "t" }), /https/);
  assert.throws(() => parseLlibreta({ url: "https://u:p@notes.example/x", token: "t" }), /credentials/);
  assert.throws(() => parseLlibreta({ url: "https://notes.example/x" }), /token is required/);
  // The message must never repeat the secret.
  assert.throws(
    () => parseLlibreta({ url: "ftp://x", token: "hunter2" }),
    (e) => !e.message.includes("hunter2"),
  );
});

test("postArticle sends the article and the token, and tells a refusal from a bad moment", async () => {
  const seen = [];
  const answer = (status, body) => async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  const saved = await postArticle(cfg, piece(), answer(200, { id: "n1", status: "saved" }));
  assert.deepEqual(saved, { id: "n1", status: "saved" });
  assert.equal(seen[0].url, cfg.url);
  assert.equal(seen[0].init.headers.Authorization, "Bearer s3cret");
  assert.equal(seen[0].init.redirect, "error");
  assert.deepEqual(JSON.parse(seen[0].init.body), {
    external_id: "https://example.com/a",
    title: "An article",
    text: "First paragraph.\nSecond paragraph.",
    source: "example.com",
    channel: "podcast",
    url: "https://example.com/a",
    via: "The Roundup",
    collection: "The Roundup — Dec 11",
  });
  // A whole newsletter has no URL and no roundup: the keys are left out.
  await postArticle(cfg, piece({ url: null, via: null }), answer(200, { id: "n2", status: "exists" }));
  const body = JSON.parse(seen[1].init.body);
  assert.ok(!("url" in body) && !("via" in body));

  await assert.rejects(postArticle(cfg, piece(), answer(400, { error: "text is empty" })), RejectedError);
  await assert.rejects(
    postArticle(cfg, piece(), answer(502, { error: "model failed" })),
    (e) => !(e instanceof RejectedError) && /model failed/.test(e.message),
  );
  await assert.rejects(
    postArticle(cfg, piece(), answer(401, {})),
    (e) => !(e instanceof RejectedError) && !e.message.includes("s3cret"),
  );
});

test("plainUrl drops tracking so one article has one address", () => {
  assert.equal(
    plainUrl("https://example.com/a/?utm_source=substack&utm_medium=email&page=2#top"),
    "https://example.com/a/?page=2",
  );
  assert.equal(plainUrl("https://example.com/a?id=7&fbclid=x"), "https://example.com/a?id=7");
  assert.equal(
    plainUrl("https://example.com/a/?_hsenc=p2ANqtz-_abc&_hsmi=123&__hstc=9"),
    "https://example.com/a/",
  );
  assert.equal(plainUrl("not a url"), "not a url");
});

test("noteworthy keeps the news and drops the roundup it was listed in", () => {
  const p = (name, kind, msgId, pulledIn = false) => ({ name, kind, msgId, pulledIn });
  const kept = noteworthy([
    p("roundup", "body", "m1"),
    p("story a", "link", "m1", true),
    p("story b", "link", "m1", true),
    p("essay", "body", "m2"), // a newsletter that is itself the piece
    p("ticked by hand", "link", "m2"),
    p("roundup with no story fetched", "body", "m3"),
  ]).map((x) => x.name);
  assert.deepEqual(kept, [
    "story a", "story b", "essay", "ticked by hand", "roundup with no story fetched",
  ]);
});

test("notePiece names an article by its address and a newsletter by its Gmail id", () => {
  const article = notePiece({
    kind: "link", msgId: "m1", url: "https://news.example/a?utm_source=x#top",
    title: "A", source: "news.example", text: "body",
  }, "kindle", null);
  assert.equal(article.externalId, "https://news.example/a");
  assert.equal(article.url, "https://news.example/a");
  assert.equal(article.channel, "kindle");
  assert.equal(article.via, null);
  assert.equal(article.collection, null);

  const letter = notePiece({
    kind: "body", msgId: "m2", url: null, title: "Weekly", source: "Someone", text: "body",
  }, "kindle", "Reading digest — Dec 11");
  assert.equal(letter.externalId, "gmail:m2");
  assert.equal(letter.url, null);
  assert.equal(letter.collection, "Reading digest — Dec 11");

  // Nothing to read is nothing to keep.
  assert.equal(notePiece({
    kind: "link", msgId: "m3", url: "https://news.example/b", title: "B", source: "s", text: "  ",
  }, "kindle", null), null);
});

test("retryDelayMs backs off from a minute to six hours", () => {
  assert.equal(retryDelayMs(0), 60_000);
  assert.ok(retryDelayMs(3) > retryDelayMs(1));
  assert.equal(retryDelayMs(50), 6 * 3_600_000);
});

test("an article is queued once, sent once, and never queued again once saved", async () => {
  assert.equal(store.enqueueNote(piece()), true);
  assert.equal(store.enqueueNote(piece()), false, "already waiting");
  const posted = [];
  await drainOutbox(cfg, async (_c, p) => {
    posted.push(p.externalId);
    return { id: "n1", status: "saved" };
  });
  assert.deepEqual(posted, ["https://example.com/a"]);
  assert.deepEqual(store.outboxSummary(), { waiting: 0, lastError: null });
  assert.equal(log()[0], "note:An article:saved to Llibreta");
  assert.equal(store.enqueueNote(piece()), false, "already saved");
});

test("when the Llibreta is away the note waits, and the ones behind it are not tried", async () => {
  const t0 = Date.parse("2026-12-11T10:00:00Z");
  store.enqueueNote(piece({ externalId: "gmail:m2", kind: "body", url: null, title: "Newsletter" }), t0);
  store.enqueueNote(piece({ externalId: "https://example.com/b", url: "https://example.com/b", title: "B" }), t0 + 1000);
  let calls = 0;
  const down = async () => {
    calls++;
    throw new Error("connect ECONNREFUSED");
  };
  await drainOutbox(cfg, down, () => t0 + 2000);
  assert.equal(calls, 1, "one failure ends the run");
  assert.deepEqual(store.outboxSummary(), { waiting: 2, lastError: "connect ECONNREFUSED" });

  // A minute later the first one is due again; back up, both go through, in order.
  const sent = [];
  await drainOutbox(cfg, async (_c, p) => {
    sent.push(p.title);
    return { id: "x", status: p.title === "B" ? "exists" : "saved" };
  }, () => t0 + 2000 + 61_000);
  assert.deepEqual(sent, ["B", "Newsletter"]);
  assert.equal(store.outboxSummary().waiting, 0);
  assert.ok(log().includes("note:B:already in Llibreta"));
});

test("an article the Llibreta is still organising is asked about again, not counted as saved", async () => {
  const t0 = Date.parse("2026-12-11T12:00:00Z");
  store.enqueueNote(piece({ externalId: "https://example.com/p", title: "P" }), t0);
  store.enqueueNote(piece({ externalId: "https://example.com/q", title: "Q" }), t0 + 1000);
  const asked = [];
  const answer = (statusOfP) => async (_c, p) => {
    asked.push(p.title);
    return { id: "x", status: p.title === "P" ? statusOfP : "saved" };
  };
  await drainOutbox(cfg, answer("pending"), () => t0 + 2000);
  assert.deepEqual(asked, ["P", "Q"], "the one behind it still goes");
  assert.equal(store.outboxSummary().waiting, 1);
  assert.ok(!log().some((l) => l.startsWith("note:P:")));
  await drainOutbox(cfg, answer("exists"), () => t0 + 2000 + 61_000);
  assert.equal(store.outboxSummary().waiting, 0);
  assert.equal(log()[0], "note:P:already in Llibreta");
});

test("a refused article is dropped with its reason and can be tried again later", async () => {
  const p = piece({ externalId: "https://example.com/c", url: "https://example.com/c", title: "C" });
  store.enqueueNote(p);
  await drainOutbox(cfg, async () => {
    throw new RejectedError("text is empty");
  });
  assert.equal(store.outboxSummary().waiting, 0);
  assert.equal(log()[0], "error:C:Llibreta refused it — text is empty");
  assert.equal(store.enqueueNote(p), true, "not remembered as saved");
  await drainOutbox(cfg, async () => ({ id: "n", status: "saved" }));
});

test("a note that could not be delivered for a week is given up on, with the reason logged", async () => {
  const t0 = Date.parse("2026-12-01T10:00:00Z");
  store.enqueueNote(piece({ externalId: "https://example.com/d", title: "D" }), t0);
  await drainOutbox(cfg, async () => {
    throw new Error("the Llibreta refused the token");
  }, () => t0 + 8 * 86_400_000);
  assert.equal(store.outboxSummary().waiting, 0);
  assert.match(log()[0], /^error:D:not saved to Llibreta after a week — the Llibreta refused the token$/);
});

test("postArticle reaches a real HTTP server on this machine", async () => {
  let got;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      got = { auth: req.headers.authorization, path: req.url, body: JSON.parse(body) };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "abc", status: "saved", title: "An article" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/ingest/article`;
    const out = await postArticle({ url, token: "tok" }, piece());
    assert.deepEqual(out, { id: "abc", status: "saved" });
    assert.equal(got.auth, "Bearer tok");
    assert.equal(got.path, "/ingest/article");
    assert.equal(got.body.external_id, "https://example.com/a");
  } finally {
    server.close();
  }
});

test("an article sent to the Kindle after a podcast is still one note", () => {
  const same = (channel) => notePiece({
    kind: "link", msgId: "m9", url: "https://news.example/once?utm_medium=email",
    title: "Once", source: "news.example", text: "body",
  }, channel, null);
  assert.equal(store.enqueueNote(same("podcast")), true);
  assert.equal(store.enqueueNote(same("kindle")), false);
});
