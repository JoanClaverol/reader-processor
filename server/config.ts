import { chmodSync, existsSync, readFileSync } from "fs";
import os from "os";
import path from "path";
import { parse } from "smol-toml";

// Package root — static assets and compiled code live here.
export const ROOT = path.resolve(__dirname, "..");

// User state (config.toml + data/) lives in APP_HOME, resolved as:
//   1. $READER_PROCESSOR_HOME, if set
//   2. the package root itself, when it already holds a config.toml or data/
//      (a dev checkout that predates the home-directory layout)
//   3. ~/.reader-processor
function resolveAppHome(): string {
  const env = process.env.READER_PROCESSOR_HOME;
  if (env) return path.resolve(env);
  if (existsSync(path.join(ROOT, "config.toml")) || existsSync(path.join(ROOT, "data"))) {
    return ROOT;
  }
  return path.join(os.homedir(), ".reader-processor");
}

export const APP_HOME = resolveAppHome();
export const DATA_DIR = path.join(APP_HOME, "data");
const CONFIG_PATH = path.join(APP_HOME, "config.toml");

/** A site the user subscribes to, and how to sign in to it as them. */
export interface SiteLogin {
  /** Bare hostname, lower case, no "www.". */
  host: string;
  username: string;
  password: string;
  loginUrl: string;
}

/** Where articles are saved as notes: the Llibreta's article-only entry. */
export interface Llibreta {
  url: string;
  token: string;
}

export interface Config {
  kindleEmail: string;
  sourceLabel: string;
  sentLabel: string;
  daysBack: number;
  siteLogins: SiteLogin[];
  /** Absent when no [llibreta] block is configured: nothing is saved as a note. */
  llibreta: Llibreta | null;
}

const bareHost = (host: string) => host.trim().toLowerCase().replace(/^www\./, "");

/**
 * Read the [[site_login]] blocks. Strict on purpose: the login URL is where
 * the password gets posted, so it must be https and on the site it is for —
 * a typo or a pasted look-alike must fail here, not send the password away.
 * Errors name the host only, never the credentials.
 */
export function parseSiteLogins(raw: unknown): SiteLogin[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error("site_login must be written as [[site_login]] blocks");
  }
  return raw.map((entry, i) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const host = bareHost(String(e.host ?? ""));
    const where = `site_login #${i + 1}${host ? ` (${host})` : ""}`;
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
      throw new Error(`${where}: host must be a plain domain such as "example.com"`);
    }
    const username = String(e.username ?? "");
    const password = String(e.password ?? "");
    if (!username || !password) throw new Error(`${where}: username and password are required`);
    let login: URL;
    try {
      login = new URL(String(e.login_url ?? `https://${host}/wp-login.php`));
    } catch {
      throw new Error(`${where}: login_url is not a valid URL`);
    }
    if (login.protocol !== "https:" || bareHost(login.hostname) !== host || login.port) {
      throw new Error(`${where}: login_url must be an https address on ${host}`);
    }
    return { host, username, password, loginUrl: login.href };
  });
}

/**
 * Read the [llibreta] block. The token is posted to this URL, so it must not
 * travel in the clear: https anywhere, plain http only to this machine (the
 * near end of an SSH tunnel). Errors never repeat the token.
 */
export function parseLlibreta(raw: unknown): Llibreta | null {
  if (raw === undefined) return null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("llibreta must be written as a [llibreta] block");
  }
  const e = raw as Record<string, unknown>;
  const token = String(e.token ?? "").trim();
  if (!token) throw new Error("llibreta: token is required");
  let url: URL;
  try {
    url = new URL(String(e.url ?? ""));
  } catch {
    throw new Error("llibreta: url is not a valid URL");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("llibreta: url must be https, or http on 127.0.0.1 (an SSH tunnel)");
  }
  if (url.username || url.password) throw new Error("llibreta: url must not carry credentials");
  return { url: url.href, token };
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(
      `Missing ${CONFIG_PATH}. Copy config.toml.example there and fill in your @kindle.com address.`,
    );
  }
  const raw = parse(readFileSync(CONFIG_PATH, "utf8")) as Record<string, unknown>;
  const kindleEmail = String(raw.kindle_email ?? "");
  if (!kindleEmail.endsWith("@kindle.com")) {
    throw new Error(`${CONFIG_PATH}: kindle_email must be your @kindle.com address`);
  }
  const daysBack = Number(raw.days_back ?? 14);
  if (!Number.isInteger(daysBack) || daysBack < 1) {
    throw new Error(`${CONFIG_PATH}: days_back must be a whole number of days, 1 or more`);
  }
  let siteLogins: SiteLogin[];
  try {
    siteLogins = parseSiteLogins(raw.site_login);
  } catch (e) {
    throw new Error(`${CONFIG_PATH}: ${(e as Error).message}`);
  }
  let llibreta: Llibreta | null;
  try {
    llibreta = parseLlibreta(raw.llibreta);
  } catch (e) {
    throw new Error(`${CONFIG_PATH}: ${(e as Error).message}`);
  }
  if (siteLogins.length || llibreta) {
    // The file now holds secrets; make it owner-only, as the token already is.
    try {
      chmodSync(CONFIG_PATH, 0o600);
    } catch {
      /* not ours to change */
    }
  }
  return {
    kindleEmail,
    sourceLabel: String(raw.source_label ?? "newsletter"),
    sentLabel: String(raw.sent_label ?? "kindle-sent"),
    daysBack,
    siteLogins,
    llibreta,
  };
}
