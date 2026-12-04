/**
 * USDC readiness of paidcheck's operator (receives /mint payments, sends refunds) and the
 * fixture seller (pays): HBAR and USDC balances and the token association. HTS needs the
 * association to hold the token, i.e. to receive it and then send it.
 *   npx tsx scripts/usdc-accounts.ts              (report)
 *   npx tsx scripts/usdc-accounts.ts --associate  (associate whichever is missing; testnet fee)
 */
import "dotenv/config";
import { AccountId, Client, PrivateKey, TokenAssociateTransaction } from "@hiero-ledger/sdk";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { HEDERA_TESTNET_USDC, getMirrorAccount, withRetry } from "@paidcheck/hedera";
import { parseEcdsaKey } from "@paidcheck/api";

const mirror = (process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com").replace(/\/$/, "");
const token = process.env.HEDERA_USDC_TOKEN_ID?.trim() || HEDERA_TESTNET_USDC;

async function usdc(account: string): Promise<{ associated: boolean; balance: bigint }> {
  const res = await withRetry(() => fetch(`${mirror}/api/v1/accounts/${account}/tokens?token.id=${token}`), { what: "token balance" });
  const { tokens } = (await res.json()) as { tokens: { token_id: string; balance: number }[] };
  const t = tokens.find((x) => x.token_id === token);
  return { associated: !!t, balance: BigInt(t?.balance ?? 0) };
}

const operatorKey = parseEcdsaKey(process.env.HEDERA_PRIVATE_KEY!);
const sellerKey = process.env.SECOND_PRIVATE_KEY as Hex;
const sellerAcct = await getMirrorAccount(mirror, privateKeyToAccount(sellerKey).address);
const accounts = [
  { role: "operator", id: process.env.HEDERA_ACCOUNT_ID!, key: operatorKey },
  { role: "fixture seller", id: sellerAcct!.account, key: sellerKey },
];

for (const a of accounts) {
  const [acct, u] = await Promise.all([getMirrorAccount(mirror, a.id), usdc(a.id)]);
  console.log(
    `${a.role.padEnd(15)} ${a.id.padEnd(14)} HBAR ${(Number(acct!.balanceTinybar) / 1e8).toFixed(4).padStart(10)}  ` +
      `USDC ${(Number(u.balance) / 1e6).toFixed(6).padStart(10)}  associated ${u.associated}`,
  );
  if (!u.associated && process.argv.includes("--associate")) {
    const key = PrivateKey.fromStringECDSA(a.key.slice(2));
    const client = Client.forTestnet().setOperator(AccountId.fromString(a.id), key);
    try {
      const tx = await new TokenAssociateTransaction().setAccountId(a.id).setTokenIds([token]).freezeWith(client).sign(key);
      const resp = await tx.execute(client);
      const receipt = await resp.getReceipt(client);
      console.log(`  associated ${token}: ${receipt.status} https://hashscan.io/testnet/transaction/${resp.transactionId}`);
    } finally {
      client.close();
    }
  }
}
