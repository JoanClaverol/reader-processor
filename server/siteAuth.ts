// Sign in to sites the user pays for, so the article fetcher gets what a
// subscriber sees instead of the teaser above the paywall. Configured by the
// user in config.toml ([[site_login]]); WordPress's standard login form only.
//
// Rules this module keeps:
//   - the session cookie goes to the configured host over https, nowhere else;
//   - sessions live in memory only, never in the database or on disk;
//   - nothing thrown or logged here carries a username, password or cookie;
//   - a refused sign-in is not repeated for a while, so a wrong password can't
//     turn a batch of article fetches into a lockout.
import { loadConfig, type SiteLogin } from "./config";
import { BROWSER_UA, safeFetch } from "./safeFetch";

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

interface Deps {
  logins: () => SiteLogin[];
  fetcher: Fetcher;
  now: () => number;
}

const RETRY_AFTER_MS = 10 * 60_000;
// A session this young that the site already shows as signed out is not an
// expired session, it is a sign-in the site doesn't honour. Signing in again
// for every article would only hammer the login form.
const FRESH_MS = 60_000;

let configCache: { at: number; list: SiteLogin[] } | null = null;

/** config.toml is re-read on every request elsewhere; don't parse it per hop. */
function configuredLogins(): SiteLogin[] {
  if (!configCache || Date.now() - configCache.at > 5_000) {
    let list: SiteLogin[] = [];
    try {
      list = loadConfig().siteLogins;
    } catch {
      /* a broken config is reported by the dashboard's own requests */
    }
    configCache = { at: Date.now(), list };
  }
  return configCache.list;
}

const DEFAULTS: Deps = {
  logins: configuredLogins,
  fetcher: (url, init) => safeFetch(url, init, { follow: false }),
  now: Date.now,
};
let deps: Deps = DEFAULTS;

interface Session {
  cookie: string | null;
  signedInAt: number;
  pending: Promise<void> | null;
  failedAt: number;
  failure: string;
}
const sessions = new Map<string, Session>();

/** For tests: swap the config source, the network and the clock. */
export function configureSiteAuth(overrides: Partial<Deps> = {}): void {
  deps = { ...DEFAULTS, ...overrides };
  sessions.clear();
}

export class SiteLoginError extends Error {}

/** The login that covers this URL, or null. https on the site's own host only. */
export function loginFor(url: string | URL): SiteLogin | null {
  let u: URL;
  try {
    u = typeof url === "string" ? new URL(url) : url;
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  return deps.logins().find((l) => l.host === host) ?? null;
}

function sessionOf(login: SiteLogin): Session {
  // Keyed by the credentials too, so correcting them in config.toml starts
  // clean instead of waiting out the old failure.
  const key = `${login.host}\n${login.username}\n${login.password}`;
  let s = sessions.get(key);
  if (!s) {
    s = { cookie: null, signedInAt: 0, pending: null, failedAt: 0, failure: "" };
    sessions.set(key, s);
  }
  return s;
}

/** The session cookie to send to this URL right now, if there is one. */
export function cookieFor(url: string | URL): string | null {
  const login = loginFor(url);
  return login ? sessionOf(login).cookie : null;
}

/** Fold Set-Cookie lines into one Cookie header, dropping the ones being cleared. */
export function cookieHeaderFrom(setCookies: string[]): string {
  const jar = new Map<string, string>();
  for (const line of setCookies) {
    const pair = line.split(";", 1)[0];
    const eq = pair.indexOf("=");
    if (eq < 1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!value || value === "deleted" || /;\s*max-age=0\b/i.test(line)) jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function authenticate(login: SiteLogin): Promise<string> {
  const form = new URLSearchParams({
    log: login.username,
    pwd: login.password,
    rememberme: "forever",
    "wp-submit": "Log In",
    redirect_to: `https://${login.host}/`,
    testcookie: "1",
  });
  let resp: Response;
  try {
    resp = await deps.fetcher(login.loginUrl, {
      method: "POST",
      headers: {
        "User-Agent": BROWSER_UA,
        "Content-Type": "application/x-www-form-urlencoded",
        // WordPress refuses a login from a client that didn't keep this one.
        Cookie: "wordpress_test_cookie=WP%20Cookie%20check",
        Referer: login.loginUrl,
      },
      body: form.toString(),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new SiteLoginError(`couldn't reach ${login.host} to sign in`);
  }
  await resp.body?.cancel().catch(() => {});
  const cookie = cookieHeaderFrom(resp.headers.getSetCookie());
  if (!/(^|; )wordpress_logged_in_[^=;]*=/.test(cookie)) {
    throw new SiteLoginError(
      resp.status < 400
        ? `${login.host} did not accept the sign-in (wrong username or password in ` +
          "[[site_login]], or the site wants a captcha)"
        : `sign-in to ${login.host} failed (HTTP ${resp.status})`,
    );
  }
  return cookie;
}

/**
 * Make sure there is a session for this URL's site that is newer than `sent`,
 * the cookie the caller's request went out with (null if none). Callers that
 * raced each other share one sign-in.
 */
export async function signIn(url: string | URL, sent: string | null): Promise<void> {
  const login = loginFor(url);
  if (!login) throw new SiteLoginError("no [[site_login]] covers this address");
  const s = sessionOf(login);
  // Someone else signed in while this request was out; just use theirs.
  if (s.cookie && s.cookie !== sent) return;
  if (!s.pending) {
    if (s.cookie && deps.now() - s.signedInAt < FRESH_MS) {
      throw new SiteLoginError(
        `${login.host} shows the signed-out page right after signing in`,
      );
    }
    const wait = s.failedAt + RETRY_AFTER_MS - deps.now();
    if (s.failedAt && wait > 0) {
      throw new SiteLoginError(
        `${s.failure} — not trying again for ${Math.ceil(wait / 60_000)} min`,
      );
    }
    s.cookie = null;
    s.pending = authenticate(login)
      .then(
        (cookie) => {
          s.cookie = cookie;
          s.signedInAt = deps.now();
          s.failedAt = 0;
        },
        (e) => {
          s.failedAt = deps.now();
          s.failure = e instanceof SiteLoginError ? e.message : `sign-in to ${login.host} failed`;
          throw new SiteLoginError(s.failure);
        },
      )
      .finally(() => {
        s.pending = null;
      });
  }
  await s.pending;
}
