/**
 * Retires unpaid jobs as test artifacts: revokes their subname and writes a zero-amount
 * note line on the ledger explaining their cost lines.
 *   npx tsx scripts/retire-jobs.ts "<reason>" <jobId> [<jobId> ...]
 */
import { loadMinterContext } from "@paidcheck/api";
import { retireUnpaidJob } from "@paidcheck/minter";

const [reason, ...ids] = process.argv.slice(2);
if (!reason || ids.length === 0) {
  console.error('usage: retire-jobs.ts "<reason>" <jobId> [...]');
  process.exit(2);
}
const ctx = await loadMinterContext();
try {
  for (const id of ids) {
    const job = await ctx.store.get(id);
    if (!job) throw new Error(`no job ${id}`);
    await retireUnpaidJob(ctx, job, reason);
    console.log(`${id} ${job.name}: ${job.status}, revoke ${job.txs["sepolia.unregisterName"]?.hash ?? "-"}, note seq ${job.hcs[`${id}:note:retired`]?.sequence}`);
  }
} finally {
  ctx.hcs.close();
}
