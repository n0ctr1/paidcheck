/**
 * One-off migration of names minted before the handover existed (ENSv2 Enhanced Access Control):
 * writes the records later mints get at once (ENSIP-5 profile, ENSIP-9/11 Hedera address,
 * paidcheck:status), then hands the resolver to the seller, keeping only paidcheck's two keys.
 *
 *   npx tsx scripts/handover.ts            # dry run: simulates every name, sends nothing
 *   npx tsx scripts/handover.ts --send     # sends, one transaction per name, gas booked on the ledger
 *
 * Run on the API host (one writer per operator key). Idempotent: a name whose resolver no longer
 * grants paidcheck its root roles is skipped.
 */
import { encodeFunctionData, type Hex } from "viem";
import { RESOLVER_OPERATOR_ROLES, dnsEncode, permissionedResolverAbi, resolveAddr, resolveText } from "@paidcheck/ens-v2";
import { STATUS_KEY, currentPrices, expectedRecords, gasLine, handoverCalls, recordCalls, sendOnce, writeLines } from "@paidcheck/minter";
import { loadMinterContext } from "../packages/api/src/context.js";

const send = process.argv.includes("--send");
const ctx = await loadMinterContext();
const op = ctx.sepolia.wallet.account.address;

for (const job of await ctx.store.list()) {
  if (job.status !== "done" || !job.resolver || !job.agentId) continue;
  const resolver = job.resolver as Hex;
  const held = await ctx.sepolia.pc.readContract({ address: resolver, abi: permissionedResolverAbi, functionName: "hasRootRoles", args: [RESOLVER_OPERATOR_ROLES, op] });
  if (!held) { console.log(`${job.name}: already handed over, skip`); continue; }

  // Only the records that are missing or differ; existing ones (seller edits) stay untouched.
  const want = expectedRecords(job.input, BigInt(job.agentId), ctx.usdcTokenId);
  const todo = { texts: {} as Record<string, string>, data: {}, addrs: {} as Record<string, Hex> };
  for (const k of ["description", "url", "avatar"]) {
    if (!(await resolveText(ctx.sepolia.pc, job.name, k))) todo.texts[k] = want.texts[k]!;
  }
  for (const [c, a] of Object.entries(want.addrs)) {
    if ((await resolveAddr(ctx.sepolia.pc, job.name, BigInt(c))).toLowerCase() !== a.toLowerCase()) todo.addrs[c] = a;
  }
  const dns = dnsEncode(job.name);
  const calls = [
    ...recordCalls(job.name, todo),
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, STATUS_KEY, "active"] }),
    ...handoverCalls(job.name, job.input.seller.evm, op),
  ];
  const data = encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [calls] });
  await ctx.sepolia.pc.call({ account: op, to: resolver, data }); // throws if the multicall would revert
  console.log(`${job.name}: ${Object.keys(todo.texts).join(", ") || "no texts"}; addr ${Object.keys(todo.addrs).join(", ") || "-"}; status; handover -> ${job.input.seller.evm} (simulated ok)`);
  if (!send) continue;
  const { record } = await sendOnce(ctx.sepolia, ctx.store, job, "sepolia.handover", { to: resolver, data });
  await writeLines(ctx, job, [gasLine(job, "sepolia.handover", await currentPrices(ctx))]);
  console.log(`  sent ${record.hash}`);
}

// The Hedera client keeps the event loop alive.
process.exit(0);
