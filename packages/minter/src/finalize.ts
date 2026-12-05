import { encodeFunctionData } from "viem";
import { permissionedResolverAbi } from "@paidcheck/ens-v2";
import { ERC8004_TESTNET } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID } from "@paidcheck/hedera";
import { submitOnce, type VerdictEntry } from "@paidcheck/ledger";
import type { MinterContext } from "./context.js";
import { TerminalError } from "./errors.js";
import { sendOnce } from "./txlog.js";
import { finalizeCalls } from "./records.js";
import { checkBinding } from "./verify.js";
import { currentPrices, gasLine, writeLines } from "./ledgerLines.js";
import type { MintJob } from "./types.js";

/**
 * Finalize, once the seller's setAgentWallet is on chain: verify the whole binding at pinned
 * blocks, write the mint verdict to HCS, then set paidcheck:bound = "<topicId>@<sequence>" and
 * paidcheck:status = "active" and hand the resolver over to the seller (paidcheck keeps only
 * those two keys) in one Sepolia transaction. A failed check here is
 * paidcheck's fault (every input was checked and paid for), so it is terminal. Resumable.
 */
export async function finalizeSteps(ctx: MinterContext, job: MintJob): Promise<void> {
  const verdictKey = `${job.id}:verdict:mint`;
  if (!job.verdict) {
    const binding = await checkBinding(ctx, job);
    if (!binding.ok) {
      const failed = Object.entries(binding.checks).filter(([, v]) => !v).map(([k]) => k);
      throw new TerminalError(`binding check failed: ${failed.join(", ")}`);
    }
    const verdict: VerdictEntry = {
      v: 1, k: verdictKey, t: "verdict", verdict: "bound", name: job.name, resolver: binding.resolver,
      agent: `eip155:${HEDERA_TESTNET_CHAIN_ID}:${ERC8004_TESTNET.identityRegistry}#${job.agentId}`,
      wallet: binding.wallet, payTo: job.input.seller.accountId, checks: binding.checks,
      blocks: { sepolia: binding.blocks.sepolia.toString(), hedera: binding.blocks.hedera.toString() }, job: job.id,
    };
    const done = await submitOnce(ctx.hcs, ctx.topics.verdicts, verdict, job.hcs[verdictKey], async (i) => {
      job.hcs[verdictKey] = i;
      await ctx.store.save(job);
    });
    job.verdict = { topicId: ctx.topics.verdicts, sequence: done.sequence, checks: binding.checks };
    await ctx.store.save(job);
  }

  const bound = `${job.verdict.topicId}@${job.verdict.sequence}`;
  await sendOnce(ctx.sepolia, ctx.store, job, "sepolia.finalize", {
    to: job.resolver!,
    data: encodeFunctionData({
      abi: permissionedResolverAbi, functionName: "multicall",
      args: [finalizeCalls(job.name, job.input.seller.evm, ctx.sepolia.wallet.account.address, bound)],
    }),
  });

  const prices = await currentPrices(ctx);
  await writeLines(ctx, job, [gasLine(job, "sepolia.finalize", prices)]);
  // HCS fees are booked by the API's fee book (packages/api/src/fees.ts), once each.
}
