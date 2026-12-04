/**
 * Smoke test of a deployed paidcheck API, from the outside:
 *   npx tsx scripts/smoke.ts <api base URL> [<name to check, e.g. demo2.paidcheck.eth>]
 * 1. GET /health is ok on hedera:testnet.
 * 2. A malformed quote request is refused with 400.
 * 3. An unknown job is 404, and paying for it is refused before any 402 is issued.
 * 4. Optionally: the name's paidcheck:bound record on Sepolia points at a verdict on HCS
 *    that says "bound" for that name (read from chain and the mirror node, not from the API).
 * A paid mint end to end is run separately with bindkit (--api <base URL>).
 */
import "dotenv/config";
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { resolveText } from "../packages/minter/src/ens.js";

const [base, name] = process.argv.slice(2);
if (!base) {
  console.error("usage: smoke.ts <api base URL> [<name>]");
  process.exit(2);
}
const api = base.replace(/\/$/, "");
const mirror = (process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com").replace(/\/$/, "");
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed++;
};

const health = await fetch(`${api}/health`);
const h = (await health.json().catch(() => ({}))) as { ok?: boolean; network?: string };
check("GET /health", health.status === 200 && h.ok === true && h.network === "hedera:testnet", JSON.stringify(h));

const bad = await fetch(`${api}/mint/prepare`, { method: "POST", headers: { "content-type": "application/json" }, body: "{\"label\":\"x\"}" });
check("malformed quote -> 400", bad.status === 400, String(bad.status));

const missing = await fetch(`${api}/mint/0000000000000000`);
check("unknown job -> 404", missing.status === 404, String(missing.status));
const pay = await fetch(`${api}/mint/0000000000000000/pay`, { method: "POST" });
check("pay for unknown job refused before 402", pay.status === 404, String(pay.status));

if (name) {
  const pc = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL || undefined) });
  const bound = await resolveText(pc, name, "paidcheck:bound");
  const m = /^(0\.0\.\d+)@(\d+)$/.exec(bound);
  check(`${name} paidcheck:bound set`, !!m, bound || "(empty)");
  if (m) {
    const res = await fetch(`${mirror}/api/v1/topics/${m[1]}/messages/${m[2]}`);
    const msg = res.ok ? JSON.parse(Buffer.from(((await res.json()) as { message: string }).message, "base64").toString("utf8")) : null;
    check(`verdict ${bound} is bound for ${name}`, msg?.t === "verdict" && msg.verdict === "bound" && msg.name === name, msg ? `${msg.verdict} ${msg.name}` : "not found");
  }
}

console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
