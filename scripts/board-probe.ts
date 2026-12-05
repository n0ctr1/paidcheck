/**
 * paidcheck buys from the sellers on its payee board, with its own account, to fill in the
 * checks after payment (P1 exact debit, P2 2xx in time, P3 no second charge on a retry with the
 * same Idempotency-Key, P4 paid to the payTo of the 402). These purchases are paidcheck's own
 * inputs: each is a cost line on the ledger (item board.purchase / board.retry) and a probe
 * verdict on HCS (for: "board").
 *
 * Buyer policy (CLAUDE.md, tiers): unbound payees are paid only within a limit, mismatch never.
 * Here the limit is per purchase: BOARD_PROBE_MAX_HBAR (default 0.6) and BOARD_PROBE_MAX_USDC
 * (default 0.01); a seller asking more is skipped. Testnet only. Skipped too: the control row
 * (paidcheck itself) and services that would buy from a URL paidcheck chooses (Shopper), which
 * would make the purchase circular.
 *
 *   npx tsx scripts/board-probe.ts            # dry run: lists what would be bought and the cost
 *   npx tsx scripts/board-probe.ts --buy      # buys; run on the API host (one operator)
 *   ... --only <text>                         # only targets whose URL contains <text> (repeatable)
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { formatUnits, submitOnce } from "@paidcheck/ledger";
import type { PaymentRequirement } from "@paidcheck/binding";
import { errorMessage } from "@paidcheck/minter";
import { fetchTarget402, type BoardTarget } from "../packages/api/src/board.js";
import { checkContextFrom } from "../packages/api/src/check.js";
import { HBAR, ProbeStore, probeEntry, runProbe, writeProbeLines, type ProbeRecord } from "../packages/api/src/probe.js";
import { loadMinterContext, parseEcdsaKey } from "../packages/api/src/context.js";
import { economyMode } from "../packages/api/src/economy.js";

const buy = process.argv.includes("--buy");
const only = process.argv.flatMap((a, i, all) => (all[i - 1] === "--only" ? [a] : []));
const MAX_HBAR = BigInt(Math.round(Number(process.env.BOARD_PROBE_MAX_HBAR ?? 0.6) * 1e8));
const MAX_USDC = BigInt(Math.round(Number(process.env.BOARD_PROBE_MAX_USDC ?? 0.01) * 1e6));
const SKIP = [/^https:\/\/api\.paidcheck\.dev\//, /^https:\/\/shopper-service-xi\.vercel\.app\//];

const ctx = await loadMinterContext();
// Adaptive: board purchases are optional spending; only in normal mode (economy.ts).
if (buy) {
  const e = await economyMode(ctx);
  if (e.mode !== "normal") {
    console.log(`economy is ${e.mode} (${e.reason}): not buying for the board`);
    process.exit(0);
  }
}
const cctx = checkContextFrom(ctx);
const store = new ProbeStore(process.env.PROBES_DIR?.trim() || "data/probes");
const board = JSON.parse(await readFile(process.env.BOARD_FILE?.trim() || "data/board.json", "utf8")) as { targets: BoardTarget[] };
const client = x402Client.fromConfig({
  schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(
    ctx.operatorAccountId, PrivateKey.fromStringECDSA(parseEcdsaKey(process.env.HEDERA_PRIVATE_KEY!).slice(2)), { network: "hedera:testnet" },
  )) }],
  // Limits are applied above, per asset (BOARD_PROBE_MAX_*); the default controls refuse HBAR.
  spendControls: false,
});
const show = (r: PaymentRequirement) => r.asset === HBAR ? `${formatUnits(BigInt(r.amount ?? 0), 8)} HBAR` : `${formatUnits(BigInt(r.amount ?? 0), 6)} USDC`;

for (const t of board.targets) {
  if (only.length && !only.some((o) => t.url.includes(o))) continue;
  if (SKIP.some((re) => re.test(t.url))) { console.log(`skip ${t.url}: control row or circular`); continue; }
  let pr;
  try { pr = await fetchTarget402(t); } catch (e) { console.log(`skip ${t.url}: ${errorMessage(e)}`); continue; }
  // The client pays the first testnet entry it supports, in the seller's order.
  const req = pr.accepts.find((a) => a.network === "hedera:testnet") as PaymentRequirement | undefined;
  if (!req?.amount) { console.log(`skip ${t.url}: no Hedera testnet entry`); continue; }
  const cap = req.asset === HBAR ? MAX_HBAR : MAX_USDC;
  if (BigInt(req.amount) > cap) { console.log(`skip ${t.url}: asks ${show(req)}, over the limit`); continue; }
  console.log(`${buy ? "buy" : "would buy"} ${t.url}: ${show(req)} to ${req.payTo} (up to twice if the retry is charged)`);
  if (!buy) continue;

  const r: ProbeRecord = {
    id: randomUUID(), at: new Date().toISOString(), resourceUrl: pr.resourceUrl, url: t.url, requirement: req,
    payment: { txId: "board" }, unbound: "allow", for: "board", hcs: {},
    ...(t.method === "POST" ? { request: { method: "POST" as const, body: t.body ?? "{}" } } : {}),
  };
  await store.save(r);
  try {
    await runProbe(ctx, cctx, client, store, r);
  } catch (e) {
    r.notes = [...(r.notes ?? []), `probe error: ${errorMessage(e).slice(0, 200)}`];
    await store.save(r);
  }
  const k = `probe:${r.id}`;
  const done = await submitOnce(ctx.hcs, ctx.topics.verdicts, probeEntry(r, k), r.hcs[k], async (s) => { r.hcs[k] = s; await store.save(r); });
  r.ref = `${ctx.topics.verdicts}/${done.sequence}`;
  await store.save(r);
  await writeProbeLines(ctx, store, r);
  console.log(`  ${r.report?.tier} ${JSON.stringify(r.checks)} purchase ${r.purchase?.tx ?? "-"} retry ${r.purchase?.retryTx ?? (r.purchase?.retryReplayed ? "replayed" : "-")} -> ${r.ref}`);
}
process.exit(0);
