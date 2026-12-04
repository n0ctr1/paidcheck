/**
 * Outbound fetches to URLs taken from untrusted input (402 answers, agentURIs) go only to
 * public HTTPS hosts: the API shares its host with other services on loopback.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function isPrivate(ip: string): boolean {
  if (isIP(ip) === 6) {
    const x = ip.toLowerCase();
    if (x === "::1" || x === "::" || x.startsWith("fe8") || x.startsWith("fe9") || x.startsWith("fea") || x.startsWith("feb")) return true;
    if (x.startsWith("fc") || x.startsWith("fd")) return true;
    const v4 = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    return v4 ? isPrivate(v4[1]!) : false;
  }
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export async function assertPublicHttps(url: string): Promise<URL> {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("only https URLs are fetched");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (addrs.length === 0 || addrs.some((a) => isPrivate(a.address))) throw new Error(`refusing to fetch a non-public address for ${u.hostname}`);
  return u;
}
