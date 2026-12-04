import { encodeFunctionData } from "viem";
import { permissionedResolverAbi } from "@paidcheck/ens-v2";
import { ERC8004_TESTNET } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID } from "@paidcheck/hedera";
import { submitOnce, type VerdictEntry } from "@paidcheck/ledger";
import type { MinterContext } from "./context.js";
import { sendOnce } from "./txlog.js";
import { finalizeCalls } from "./records.js";
import { checkBinding } from "./verify.js";
import { currentPrices, gasLine, hcsFeeLine, writeLines } from "./ledgerLines.js";
import type { MintJob } from "./types.js";

export class NotReadyError extends Error {
  constructor(message: string, readonly checks?: Record<string, boolean>) {
    super(message);
  }
}

/**
 * Finalize (the paid work): verify the binding on chain, write the mint verdict to HCS,
 * then grant the seller's per-key roles and set paidcheck:bound = "<topicId>@<sequence>"
 * in one Sepolia transaction. Throws NotReadyError (nothing written) if any check fails,
 * e.g. the seller has not sent setAgentWallet yet. Idempotent and resumable.
 */
export async function finalize(ctx: MinterContext, job: MintJob): Promise<MintJob> {
  if (job.status === "finalized" || job.status === "settled") return job;
  if (job.status !== "prepared" && job.status !== "finalizing") throw new NotReadyError(`job is ${job.status}`);
  const verdictKey = `${job.id}:verdict:mint`;

  if (!job.hcs[verdictKey]?.sequence) {
    const binding = await checkBinding(ctx, job);
    if (!binding.ok) {
      const failed = Object.entries(binding.checks).filter(([, v]) => !v).map(([k]) => k);
      throw new NotReadyError(`binding incomplete: ${failed.join(", ")}`, binding.checks);
    }
    job.status = "finalizing";
    await ctx.store.save(job);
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

  const bound = `${job.verdict!.topicId}@${job.verdict!.sequence}`;
  await sendOnce(ctx.sepolia, ctx.store, job, "sepolia.finalize", {
    to: job.resolver!,
    data: encodeFunctionData({
      abi: permissionedResolverAbi, functionName: "multicall",
      args: [finalizeCalls(job.name, job.input.seller.evm, bound)],
    }),
  });

  const prices = await currentPrices(ctx);
  await writeLines(ctx, job, [gasLine(job, "sepolia.finalize", prices)]);
  const hcsLine = hcsFeeLine(job, "finalize", prices);
  if (hcsLine) await writeLines(ctx, job, [hcsLine]);
  job.status = "finalized";
  await ctx.store.save(job);
  return job;
}
