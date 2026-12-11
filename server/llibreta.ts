// Saving articles as notes in the Llibreta (the user's second brain), so that
// what went into a podcast or to the Kindle can be asked about later. The Llibreta organises
// each article itself (title, tags, embedding) and answers once it has, which
// can take a minute; so nothing here runs inside a request. Articles wait in
// an outbox and one sender works through it, one article at a time.
import type { Llibreta } from "./config";
import * as store from "./store";

export interface SaveResult {
  id: string;
  /**
   * "saved"; "exists" when the Llibreta already had this article; "pending"
   * while an earlier request for it is still being organised there, which is
   * not yet a save: that run can still fail.
   */
  status: string;
}

/** A refusal that sending again cannot fix: the Llibreta rejected the article itself. */
export class RejectedError extends Error {}

type Fetch = typeof fetch;

// The Llibreta answers only once its model has organised the note, and it
// gives two models two minutes each. Hanging up sooner would not stop it; it
// would only leave this side not knowing how it ended.
const SAVE_TIMEOUT_MS = 260_000;

export async function postArticle(
  cfg: Llibreta, piece: store.NotePiece, fetchImpl: Fetch = fetch,
): Promise<SaveResult> {
  // Plain fetch, not safeFetch: the address comes from the user's own config
  // and is normally this machine's end of an SSH tunnel, which safeFetch
  // exists to refuse. Redirects are not followed, so the token goes nowhere else.
  const resp = await fetchImpl(cfg.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify({
      external_id: piece.externalId,
      title: piece.title,
      text: piece.text,
      source: piece.source,
      channel: piece.channel,
      ...(piece.url ? { url: piece.url } : {}),
      ...(piece.via ? { via: piece.via } : {}),
      ...(piece.collection ? { collection: piece.collection } : {}),
    }),
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await resp.json()) as Record<string, unknown>;
  } catch {
    /* an error page, or nothing: the status says enough */
  }
  if (resp.ok && typeof data.id === "string") {
    return { id: data.id, status: String(data.status ?? "saved") };
  }
  const reason = typeof data.error === "string" ? data.error : `HTTP ${resp.status}`;
  // 400 is about this article and will be the same next time. Everything else
  // (a wrong token, the entry switched off, the model failing) is about the
  // setup or the moment, and is worth another try once it is put right.
  if (resp.status === 400) throw new RejectedError(reason);
  throw new Error(resp.status === 401 ? "the Llibreta refused the token" : reason);
}

/**
 * An article's address without the visitor-tracking it picked up on the way
 * (utm_source and friends). The address is how the same article is recognised
 * the second time, and two newsletters linking it tag it differently.
 */
export function plainUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  for (const key of [...u.searchParams.keys()]) {
    // HubSpot's (_hsenc, _hsmi, __hs*) also name the subscriber the email went to.
    if (/^(utm_.+|fbclid|gclid|mc_cid|mc_eid|_hsenc|_hsmi|__hs[a-z]+)$/i.test(key)) {
      u.searchParams.delete(key);
    }
  }
  u.hash = "";
  return u.href;
}

/**
 * The pieces of a podcast worth keeping as notes. A roundup newsletter whose
 * articles were pulled in is left out: it is one line per story, and each
 * story is already there whole. A newsletter that is itself the piece (an
 * essay, or a roundup none of whose links could be fetched) stays.
 */
export function noteworthy<T extends { kind: string; msgId: string; pulledIn: boolean }>(
  pieces: T[],
): T[] {
  const expanded = new Set(pieces.filter((p) => p.pulledIn).map((p) => p.msgId));
  return pieces.filter((p) => !(p.kind === "body" && expanded.has(p.msgId)));
}

/**
 * One piece, as the note the Llibreta will get; null when it has no text. An
 * article is known by its address, so the same one reaching a podcast and the
 * Kindle is one note; a whole newsletter has no address of its own and its
 * Gmail id stands in.
 */
export function notePiece(
  p: {
    kind: string; msgId: string; url: string | null; title: string;
    source: string; via?: string | null; text: string;
  },
  channel: "podcast" | "kindle",
  collection: string | null,
): store.NotePiece | null {
  if (!p.text.trim()) return null;
  const url = p.kind === "link" && p.url ? plainUrl(p.url) : null;
  return {
    externalId: url ?? `gmail:${p.msgId}`,
    messageId: p.msgId,
    kind: p.kind,
    url,
    title: p.title,
    source: p.source,
    via: p.via ?? null,
    channel,
    collection,
    text: p.text,
  };
}

/** How long to wait before try number `attempts + 1`: a minute, then longer, up to six hours. */
export function retryDelayMs(attempts: number): number {
  const steps = [1, 5, 15, 60, 180, 360];
  return steps[Math.min(attempts, steps.length - 1)] * 60_000;
}

// Same lifetime as the article cache: the server keeps no content for longer.
const GIVE_UP_AFTER_MS = 7 * 86_400_000;

let draining = false;

/**
 * Send what is due, oldest first, until nothing is. One run at a time: a
 * second call while one is going returns at once, and the running one picks
 * up whatever was added meanwhile.
 */
export async function drainOutbox(
  cfg: Llibreta,
  post: (cfg: Llibreta, piece: store.NotePiece) => Promise<SaveResult> = postArticle,
  now: () => number = Date.now,
): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    for (let row = store.nextDueNote(now()); row; row = store.nextDueNote(now())) {
      try {
        const saved = await post(cfg, row);
        if (saved.status === "pending") {
          // An earlier try is still running over there. Ask again later, and
          // carry on with the rest: nothing is wrong with the connection.
          store.noteRetryLater(
            row.id, "Llibreta is still organising it", now() + retryDelayMs(row.attempts),
          );
          continue;
        }
        store.noteSettled(
          row, "note", saved.status === "exists" ? "already in Llibreta" : "saved to Llibreta",
        );
      } catch (e) {
        const reason = String((e as Error).message ?? e);
        const age = now() - Date.parse(`${row.createdAt}Z`);
        if (e instanceof RejectedError) {
          store.noteSettled(row, "error", `Llibreta refused it — ${reason}`);
        } else if (age > GIVE_UP_AFTER_MS) {
          store.noteSettled(row, "error", `not saved to Llibreta after a week — ${reason}`);
        } else {
          store.noteRetryLater(row.id, reason, now() + retryDelayMs(row.attempts));
          // The trouble is the connection or the Llibreta, not this article:
          // the ones behind it would only fail the same way, one timeout each.
          return;
        }
      }
    }
  } finally {
    draining = false;
  }
}
