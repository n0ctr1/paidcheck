/**
 * Moves testnet USDC from the operator to paidcheck's own fixture seller, so the fixture can
 * pay for /mint in the demo. The line is a `funding` entry tagged `fixture`: the fixture's
 * later payments come back to the operator and are tagged `fixture` too, so none of this
 * money is ever counted as revenue.
 *   npx tsx scripts/fund-fixture-usdc.ts <seller account 0.0.x> <amount USDC> <label>
 * Exactly once per label: the signed transfer is persisted in data/fixture-funding/<label>.json
 * before it is submitted, and a rerun reconciles it on the mirror node first.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { loadMinterContext } from "@paidcheck/api";
import { formatUnits, submitOnce, type LedgerEntry, type SubmitIntent } from "@paidcheck/ledger";

const [to, amountArg, label] = process.argv.slice(2);
if (!to || !/^0\.0\.\d+$/.test(to) || !amountArg || !/^\d+(\.\d{1,6})?$/.test(amountArg) || !label || !/^[a-z0-9-]+$/.test(label)) {
  console.error("usage: fund-fixture-usdc.ts <0.0.x> <amount USDC, up to 6 decimals> <label [a-z0-9-]>");
  process.exit(2);
}
const [i, f = ""] = amountArg.split(".");
const atomic = BigInt(i + f.padEnd(6, "0"));

interface State {
  to: string;
  amountAtomic: string;
  transfer?: { txId: string; bytes: string; done?: boolean };
  hcs?: SubmitIntent;
}

const dir = "data/fixture-funding";
const file = `${dir}/${label}.json`;
await mkdir(dir, { recursive: true });
const state: State = await readFile(file, "utf8").then(JSON.parse).catch(() => ({ to, amountAtomic: atomic.toString() }));
if (state.to !== to || state.amountAtomic !== atomic.toString()) {
  throw new Error(`${file} was written for ${state.to} / ${state.amountAtomic}; use a new label`);
}
const save = () => writeFile(file, JSON.stringify(state, null, 2) + "\n");

const ctx = await loadMinterContext();
try {
  for (let attempt = 0; !state.transfer?.done; attempt++) {
    if (attempt >= 3) throw new Error("transfer did not settle after 3 attempts");
    if (!state.transfer) {
      state.transfer = await ctx.payout.build(to, atomic, `paidcheck fixture funding ${label}`);
      await save();
    }
    await ctx.payout.submit(state.transfer.bytes);
    let o: "settled" | "failed" | "unknown" = "unknown";
    for (let n = 0; n < 20 && o === "unknown"; n++) {
      o = await ctx.payout.outcome(state.transfer.txId);
      if (o === "unknown") await new Promise((r) => setTimeout(r, 3_000));
    }
    if (o === "settled") state.transfer.done = true;
    else if (o === "failed") state.transfer = undefined;
    else throw new Error(`transfer ${state.transfer.txId} not visible on the mirror node yet; rerun to reconcile`);
    await save();
  }

  const amount = formatUnits(atomic, 6);
  const line: LedgerEntry = {
    v: 1, k: `fixture-funding:${label}`, t: "funding", tag: "fixture", item: "usdc for fixture seller",
    amt: amount, unit: "USDC", usd: amount, ref: state.transfer!.txId, from: to,
  };
  const done = await submitOnce(ctx.hcs, ctx.topics.ledger, line, state.hcs, async (s) => {
    state.hcs = s;
    await save();
  });
  console.log(`transfer https://hashscan.io/testnet/transaction/${state.transfer!.txId}`);
  console.log(`ledger ${ctx.topics.ledger} seq ${done.sequence}`);
} finally {
  ctx.hcs.close();
}
