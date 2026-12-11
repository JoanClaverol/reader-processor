// Outbound fetches for URLs that come out of newsletters. Opening an email
// prefetches every link in it, so whoever can land a mail under the source
// label picks URLs this machine then requests — and it sits inside a home LAN
// or a tailnet. Refuse anything that resolves to a loopback, private or
// link-local address, at every redirect hop, and never download without a cap.
import { lookup } from "dns/promises";
import { BlockList, isIP } from "net";

const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) {
  PRIVATE.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) {
  PRIVATE.addSubnet(network, prefix, "ipv6");
}

/** True for anything that isn't a public unicast IP (IPv4-mapped IPv6 included). */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4");
}

export class BlockedAddressError extends Error {}

async function assertPublic(url: URL): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedAddressError(`refusing to fetch non-http(s) URL: ${url.href}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host, { all: true })).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new BlockedAddressError(`refusing to fetch ${host}: it is a local or private address`);
  }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;

export const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.4 Safari/605.1.15";

export interface SafeFetchOptions {
  /**
   * Cookie to send to this exact hop, or null. Asked again at every redirect,
   * so a session for one site can never ride a redirect to another.
   */
  cookieFor?: (url: URL) => string | null;
  /** false returns the first response as it is, redirect or not. */
  follow?: boolean;
}

/**
 * fetch() that follows redirects itself so every hop is checked. The returned
 * response's `url` is where the chain ended, as with redirect: "follow".
 */
export async function safeFetch(
  url: string, init: RequestInit = {}, opts: SafeFetchOptions = {},
): Promise<Response> {
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublic(current);
    let hopInit: RequestInit = { ...init, redirect: "manual" };
    if (opts.cookieFor) {
      const headers = new Headers(init.headers);
      headers.delete("cookie");
      const cookie = opts.cookieFor(current);
      if (cookie) headers.set("cookie", cookie);
      hopInit = { ...hopInit, headers };
    }
    const resp = await fetch(current, hopInit);
    const location = resp.headers.get("location");
    if (opts.follow === false || !REDIRECTS.has(resp.status) || !location) return resp;
    await resp.body?.cancel().catch(() => {});
    current = new URL(location, current);
  }
  throw new Error(`too many redirects from ${url}`);
}

/** Read a body with the cap enforced while streaming; null once it is exceeded. */
export async function readCapped(resp: Response, maxBytes: number): Promise<Buffer | null> {
  if (Number(resp.headers.get("content-length") ?? 0) > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    return null;
  }
  if (!resp.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = resp.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
