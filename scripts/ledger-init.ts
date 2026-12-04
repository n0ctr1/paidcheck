/**
 * Creates the two HCS topics (ledger: revenue/cost/funding/seed; verdicts) once and writes
 * the seed lines: the operator balances at the start of the demo period. Seed is its own
 * ledger type and tag and is never revenue. Idempotent (topics reused, seed keys reconciled).
 */
import { formatEther } from "viem";
import { Hcs, ethUsd, hbarUsd, submitOnce, toUsd, type LedgerEntry } from "@paidcheck/ledger";
import { getMirrorAccount } from "@paidcheck/hedera";
import { loadSepolia } from "./lib/sepolia.js";
import { loadHedera, parseEcdsaKey } from "./lib/hedera.js";
import { readTopics, writeTopics } from "./lib/topics.js";

const sep = loadSepolia();
const hed = loadHedera();
const hcs = new Hcs(hed.operatorAccountId, parseEcdsaKey(process.env.HEDERA_PRIVATE_KEY!), hed.mirrorUrl);

try {
  let topics = await readTopics();
  if (!topics) {
    topics = {
      ledger: await hcs.createTopic("paidcheck ledger v1: revenue, cost, funding, seed"),
      verdicts: await hcs.createTopic("paidcheck verdicts v1"),
    };
    await writeTopics(topics);
    console.log(`created topics ledger ${topics.ledger}, verdicts ${topics.verdicts}`);
  } else console.log(`topics: ledger ${topics.ledger}, verdicts ${topics.verdicts}`);

  const acct = await getMirrorAccount(hed.mirrorUrl, hed.operatorAccountId);
  const hbar = await hbarUsd(hed.mirrorUrl);
  const eth = await ethUsd(sep.publicClient);
  const ethBal = await sep.publicClient.getBalance({ address: sep.owner.account.address });

  const lines: LedgerEntry[] = [
    {
      v: 1, k: `seed:hedera:${hed.operatorAccountId}`, t: "seed", tag: "seed", item: "operator HBAR at start",
      amt: (Number(acct!.balanceTinybar) / 1e8).toString(), unit: "HBAR",
      usd: toUsd(acct!.balanceTinybar, 8, hbar.usd), px: hbar, ref: hed.operatorAccountId,
    },
    {
      v: 1, k: `seed:sepolia:${sep.owner.account.address.toLowerCase()}`, t: "seed", tag: "seed", item: "operator Sepolia ETH at start",
      amt: formatEther(ethBal), unit: "ETH", usd: toUsd(ethBal, 18, eth.usd), px: eth, ref: sep.owner.account.address,
    },
  ];
  for (const line of lines) {
    // No local state: submitOnce looks the key up on the mirror node before writing.
    const r = await submitOnce(hcs, topics.ledger, line, undefined, async () => {});
    console.log(`  ${line.k}: seq ${r.sequence} (${line.amt} ${line.unit} = $${line.usd})`);
  }
} finally {
  hcs.close();
}
