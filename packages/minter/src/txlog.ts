import { keccak256, type Account, type Chain, type Hex, type PublicClient, type TransactionReceipt, type Transport, type WalletClient } from "viem";
import type { JobStore } from "./store.js";
import type { MintJob, TxRecord } from "./types.js";

export interface ChainIO {
  name: "sepolia" | "hedera";
  pc: PublicClient<Transport, Chain>;
  wallet: WalletClient<Transport, Chain, Account>;
  pollingInterval: number;
}

export interface TxRequest {
  to: `0x${string}`;
  data?: Hex;
  value?: bigint;
}

/** Test hook: exit the process right after broadcasting the transaction with this key. */
function crashPoint(key: string) {
  if (process.env.MINT_CRASH_AFTER_BROADCAST === key) {
    console.error(`[crash-test] exiting after broadcasting ${key}`);
    process.exit(137);
  }
}

/**
 * Write-ahead transaction: sign locally, persist the raw transaction and its hash, then
 * broadcast. After a crash the same raw transaction (same nonce) is rebroadcast or its
 * receipt is picked up, so a step can never execute twice. Requires one writer per wallet.
 */
export async function sendOnce(
  io: ChainIO,
  store: JobStore,
  job: MintJob,
  key: string,
  req: TxRequest,
): Promise<{ record: TxRecord; receipt: TransactionReceipt }> {
  let rec = job.txs[key];
  if (!rec) {
    const prepared = await io.wallet.prepareTransactionRequest({
      account: io.wallet.account,
      chain: io.wallet.chain,
      to: req.to,
      data: req.data,
      value: req.value,
    });
    const raw = await io.wallet.signTransaction(prepared as never);
    rec = { chain: io.name, hash: keccak256(raw), raw, status: "sent", value: req.value?.toString() };
    job.txs[key] = rec;
    await store.save(job);
    await io.pc.sendRawTransaction({ serializedTransaction: raw });
    crashPoint(key);
  } else if (rec.status === "sent") {
    const existing = await io.pc.getTransactionReceipt({ hash: rec.hash }).catch(() => null);
    if (!existing) {
      try {
        await io.pc.sendRawTransaction({ serializedTransaction: rec.raw });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!/known|already|nonce too low|duplicate/i.test(msg)) throw e;
      }
    }
  }
  const receipt = await io.pc.waitForTransactionReceipt({
    hash: rec.hash,
    pollingInterval: io.pollingInterval,
    timeout: 300_000,
    retryCount: 10,
  });
  if (receipt.status !== "success") throw new Error(`${key} reverted: ${rec.hash}`);
  if (rec.status !== "mined") {
    rec.status = "mined";
    rec.gasUsed = receipt.gasUsed.toString();
    rec.effectiveGasPrice = receipt.effectiveGasPrice.toString();
    rec.block = receipt.blockNumber.toString();
    await store.save(job);
  }
  return { record: rec, receipt };
}
