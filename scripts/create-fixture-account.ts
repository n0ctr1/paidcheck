/**
 * Creates one of paidcheck's own fixture accounts (e.g. the demo buyer): an ECDSA account
 * with an EVM alias, funded with a little HBAR from the operator and able to receive USDC
 * (automatic token association). Its payments are fixture traffic: add the account to
 * FIXTURE_ACCOUNTS on the server so they are tagged `fixture`, never revenue.
 *
 *   npx tsx scripts/create-fixture-account.ts <label [a-z0-9-]> <HBAR> <ENV_PREFIX>
 *
 * The private key is appended to the local .env as <ENV_PREFIX>_PRIVATE_KEY before the
 * account is created, and never printed. Ledger: the HBAR is a `funding` line tagged
 * `fixture`; the creation fee is a `cost` line. Exactly once per label
 * (data/fixture-accounts/<label>.json).
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { AccountCreateTransaction, Hbar, PrivateKey, TransactionRecord } from "@hiero-ledger/sdk";
import { loadMinterContext } from "@paidcheck/api";
import { formatUnits, hbarUsd, submitOnce, toUsd, type LedgerEntry, type SubmitIntent } from "@paidcheck/ledger";

const [label, hbarArg, prefix] = process.argv.slice(2);
if (!label || !/^[a-z0-9-]+$/.test(label) || !hbarArg || !/^\d+(\.\d{1,8})?$/.test(hbarArg) || !prefix || !/^[A-Z][A-Z0-9_]*$/.test(prefix)) {
  console.error("usage: create-fixture-account.ts <label> <HBAR> <ENV_PREFIX>");
  process.exit(2);
}

interface State { label: string; evm: string; accountId?: string; txId?: string; feeTinybar?: string; hcs: Record<string, SubmitIntent> }

const dir = "data/fixture-accounts";
const file = `${dir}/${label}.json`;
await mkdir(dir, { recursive: true });
let state: State | null = await readFile(file, "utf8").then(JSON.parse).catch(() => null);
const save = () => writeFile(file, JSON.stringify(state, null, 2) + "\n");
const keyVar = `${prefix}_PRIVATE_KEY`;

const env = await readFile(".env", "utf8");
let key: PrivateKey;
if (new RegExp(`^${keyVar}=`, "m").test(env)) {
  key = PrivateKey.fromStringECDSA(env.match(new RegExp(`^${keyVar}=(.*)$`, "m"))![1]!.trim().replace(/^0x/, ""));
} else {
  if (state) throw new Error(`${file} exists but ${keyVar} is not in .env`);
  key = PrivateKey.generateECDSA();
  await appendFile(".env", `\n# fixture account "${label}" (paidcheck's own test traffic)\n${keyVar}=0x${key.toStringRaw()}\n`);
}
const evm = `0x${key.publicKey.toEvmAddress()}`;
state ??= { label, evm, hcs: {} };
if (state.evm.toLowerCase() !== evm.toLowerCase()) throw new Error(`${file} belongs to another key`);
await save();

const ctx = await loadMinterContext();
try {
  if (!state.accountId) {
    // A rerun first looks for an account already created with this alias.
    const existing = await fetch(`${ctx.mirrorUrl.replace(/\/$/, "")}/api/v1/accounts/${evm}`).then((r) => (r.ok ? r.json() : null)) as { account?: string } | null;
    if (existing?.account) {
      state.accountId = existing.account;
    } else {
      const resp = await new AccountCreateTransaction()
        .setECDSAKeyWithAlias(key)
        .setInitialBalance(new Hbar(Number(hbarArg)))
        .setMaxAutomaticTokenAssociations(10)
        .setAccountMemo(`paidcheck fixture: ${label}`)
        .execute(ctx.hcs.client);
      state.txId = resp.transactionId.toString();
      await save();
      const record: TransactionRecord = await resp.getRecord(ctx.hcs.client);
      state.accountId = record.receipt.accountId!.toString();
      state.feeTinybar = record.transactionFee.toTinybars().toString();
    }
    await save();
  }
  console.log(`account ${state.accountId} (${evm}); key in .env as ${keyVar}`);
  if (!new RegExp(`^${prefix}_ACCOUNT_ID=`, "m").test(await readFile(".env", "utf8"))) {
    await appendFile(".env", `${prefix}_ACCOUNT_ID=${state.accountId}\n`);
  }

  if (state.txId) {
    const px = await hbarUsd(ctx.mirrorUrl);
    const tinybar = BigInt(Math.round(Number(hbarArg) * 1e8));
    const lines: LedgerEntry[] = [
      {
        v: 1, k: `fixture-account:${label}:funding`, t: "funding", tag: "fixture", item: `fixture-account:${label}`,
        amt: formatUnits(tinybar, 8), unit: "HBAR", usd: toUsd(tinybar, 8, px.usd), px, ref: state.txId, from: state.accountId,
      },
    ];
    if (state.feeTinybar) {
      const fee = BigInt(state.feeTinybar);
      lines.push({
        v: 1, k: `fixture-account:${label}:fee`, t: "cost", tag: "operational", item: "hedera.fee:account-create",
        amt: formatUnits(fee, 8), unit: "HBAR", usd: toUsd(fee, 8, px.usd), px, ref: state.txId,
      });
    }
    for (const line of lines) {
      const done = await submitOnce(ctx.hcs, ctx.topics.ledger, line, state.hcs[line.k], async (i) => {
        state!.hcs[line.k] = i;
        await save();
      });
      console.log(`ledger ${line.t}/${line.tag} ${line.amt} HBAR: ${ctx.topics.ledger}#${done.sequence}`);
    }
  }
} finally {
  ctx.hcs.close();
}
