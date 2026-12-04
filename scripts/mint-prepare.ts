/**
 * Runs (or resumes) the prepare phase of one mint job outside the API, e.g. after a crash.
 *   npx tsx scripts/mint-prepare.ts <jobId>
 *   npx tsx scripts/mint-prepare.ts --new <label>      (job for the SECOND test seller)
 * MINT_CRASH_AFTER_BROADCAST=<txKey> exits right after that transaction is broadcast (tests).
 */
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getMirrorAccount } from "@paidcheck/hedera";
import { loadMinterContext } from "@paidcheck/api";
import { prepare } from "@paidcheck/minter";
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
    id = job.id;
  }
  const job = await ctx.store.get(id!);
  if (!job) throw new Error(`no job ${id}`);
  console.log(`job ${job.id} (${job.name}): ${job.status}`);
  const done = await prepare(ctx, job);
  console.log(`job ${done.id}: ${done.status}, agent ${done.agentId}, quote $${done.quote?.usd}`);
} finally {
  ctx.hcs.close();
}
