/**
 * Fetches the document an agentURI resolves to. ERC-8478: "fetches the document it resolves
 * to when the check runs (a data: URI is decoded in place)". The document is untrusted data:
 * size-capped, time-limited, parsed as JSON and never interpreted further.
 */
import type { Reads } from "@paidcheck/binding";
import { assertPublicHttps } from "./net.js";

const MAX_BYTES = 256_000;

export async function fetchRegistrationFile(uri: string, timeoutMs = 8_000): Promise<Reads["registration"]> {
  let text: string;
  if (uri.startsWith("data:")) {
    const m = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(uri);
    if (!m) throw new Error("malformed data: URI");
    text = m[2] ? Buffer.from(m[3]!, "base64").toString("utf8") : decodeURIComponent(m[3]!);
  } else {
    const url = uri.startsWith("ipfs://")
      ? `${(process.env.IPFS_GATEWAY ?? "https://ipfs.io/ipfs/").replace(/\/?$/, "/")}${uri.slice(7)}`
      : uri;
    if (!/^https:\/\//.test(url)) throw new Error("unsupported agentURI scheme");
    await assertPublicHttps(url);
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`registration file HTTP ${res.status}`);
    text = await res.text();
  }
  if (text.length > MAX_BYTES) throw new Error("registration file too large");
  const file = JSON.parse(text);
  if (!file || typeof file !== "object" || (file.services !== undefined && !Array.isArray(file.services))) {
    throw new Error("registration file is not an object with a services list");
  }
  return file as Reads["registration"];
}

/** The ENS name the file claims: services[name=ENS].endpoint (ERC-8004). */
export function claimedEnsName(file: Reads["registration"]): string | undefined {
  const e = file?.services?.find((s) => s.name === "ENS")?.endpoint;
  return typeof e === "string" && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/i.test(e) ? e.toLowerCase() : undefined;
}
