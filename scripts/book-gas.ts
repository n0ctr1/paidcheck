/**
 * Books gas of a transaction paidcheck sent outside a mint (its own identity, migrations) as a
 * cost line on the ledger topic, so the book shows every cost:
 *
 *   npx tsx scripts/book-gas.ts <sepolia|hedera> <tx hash> <label>
 *
 * Idempotent: the line's key is self:<chain>:<hash>, written at most once (reconcile-before-retry).
 */
import { formatEther, type Hex } from "viem";
import { submitOnce, toUsd, type LedgerEntry } from "@paidcheck/ledger";
import { currentPrices } from "@paidcheck/minter";
import { loadMinterContext } from "../packages/api/src/context.js";

const [chain, hash, label] = process.argv.slice(2) as ["sepolia" | "hedera", Hex, string];
if (!["sepolia", "hedera"].includes(chain) || !/^0x[0-9a-f]{64}$/i.test(hash ?? "") || !label) {
  throw new Error("usage: book-gas.ts <sepolia|hedera> <tx hash> <label>");
}
const ctx = await loadMinterContext();
const pc = chain === "sepolia" ? ctx.sepolia.pc : ctx.hedera.pc;
const r = await pc.getTransactionReceipt({ hash });
const wei = r.gasUsed * r.effectiveGasPrice;
const prices = await currentPrices(ctx);
const px = chain === "sepolia" ? prices.eth : prices.hbar;
const line: LedgerEntry = {
  v: 1, k: `self:${chain}:${hash.toLowerCase()}`, t: "cost", tag: "operational", item: `${chain}.gas:${label}`,
  // Hedera JSON-RPC reports gas price in weibar (18 decimals), like wei.
  amt: formatEther(wei), unit: chain === "sepolia" ? "ETH" : "HBAR", usd: toUsd(wei, 18, px.usd), px, ref: hash,
};
const done = await submitOnce(ctx.hcs, ctx.topics.ledger, line, undefined, async () => {});
console.log(`${line.item}: ${line.amt} ${line.unit} ($${line.usd}) -> ${ctx.topics.ledger}@${done.sequence}`);
process.exit(0);
