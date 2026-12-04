/**
 * Runs (or resumes) only the on-chain mint steps of a job, without payment. For the
 * crash/resume test; such jobs are test artifacts and are retired afterwards.
 *   npx tsx scripts/mint-steps.ts --new <label>   (job for the SECOND test seller)
 *   npx tsx scripts/mint-steps.ts <jobId>
 * MINT_CRASH_AFTER_BROADCAST=<txKey> exits right after that transaction is broadcast.
 */
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getMirrorAccount } from "@paidcheck/hedera";
import { loadMinterContext } from "@paidcheck/api";
import { mintSteps } from "@paidcheck/minter";
import { signOwnedAccountConsent } from "@paidcheck/bindkit";

const ctx = await loadMinterContext();
try {
  let id = process.argv[2];
  if (id === "--new") {
    const label = process.argv[3]!;
    const wallet = privateKeyToAccount(process.env.SECOND_PRIVATE_KEY as Hex);
    const acct = await getMirrorAccount(ctx.mirrorUrl, wallet.address);
    const name = `${label}.${ctx.parentName}`;
    const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 365 * 86_400);
    const job = await ctx.store.create(name, {
      label,
      seller: { accountId: acct!.account, evm: wallet.address },
      agentContext: `fixture seller for ${name}`,
      endpoint: `https://${label}.fixtures.paidcheck.invalid/x402`,
      consent: {
        expiresAt: expiresAt.toString(),
        signature: await signOwnedAccountConsent(wallet, name, expiresAt, ctx.sepolia.wallet.chain.id),
      },
    });
    job.status = "minting";
    await ctx.store.save(job);
    id = job.id;
  }
  const job = await ctx.store.get(id!);
  if (!job) throw new Error(`no job ${id}`);
  console.log(`job ${job.id} (${job.name}): ${job.status}`);
  await mintSteps(ctx, job);
  console.log(`job ${job.id}: minted, agent ${job.agentId}`);
} finally {
  ctx.hcs.close();
}
