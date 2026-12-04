import "dotenv/config";
import type { Hash, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  hederaPublicClient,
  hederaWallet,
  type HederaPublicClient,
  type HederaWallet,
} from "@paidcheck/hedera";

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v || v === "0x") throw new Error(`Missing ${name} in .env (see .env.example)`);
  return v;
}

/** DER prefixes of a secp256k1 private key as exported by the Hedera portal / SDK. */
const DER_PREFIXES = ["3030020100300706052b8104000a04220420", "302e0201010420"];

/** Accepts a raw 32-byte ECDSA key as hex (with or without 0x) or its DER encoding. */
export function parseEcdsaKey(raw: string): Hex {
  const h = raw.replace(/^0x/i, "").toLowerCase();
  if (/^[0-9a-f]{64}$/.test(h)) return `0x${h}`;
  for (const prefix of DER_PREFIXES) {
    const body = h.startsWith(prefix) ? h.slice(prefix.length, prefix.length + 64) : "";
    if (/^[0-9a-f]{64}$/.test(body)) return `0x${body}`;
  }
  throw new Error("Unrecognized ECDSA private key format");
}

export interface HederaContext {
  pc: HederaPublicClient;
  operator: HederaWallet;
  /** Seller in the spike: the same key as SECOND on Sepolia. */
  seller: HederaWallet;
  operatorAccountId: string;
  mirrorUrl: string;
}

export function loadHedera(): HederaContext {
  if ((process.env.HEDERA_NETWORK ?? "testnet") !== "testnet") throw new Error("Only HEDERA_NETWORK=testnet is supported");
  const rpc = required("HEDERA_RPC_URL");
  return {
    pc: hederaPublicClient(rpc),
    operator: hederaWallet(rpc, privateKeyToAccount(parseEcdsaKey(required("HEDERA_PRIVATE_KEY")))),
    seller: hederaWallet(rpc, privateKeyToAccount(required("SECOND_PRIVATE_KEY") as Hex)),
    operatorAccountId: required("HEDERA_ACCOUNT_ID"),
    mirrorUrl: required("HEDERA_MIRROR_URL"),
  };
}

export async function confirmHedera(pc: HederaPublicClient, hash: Hash, what: string) {
  const r = await pc.waitForTransactionReceipt({ hash, pollingInterval: 2_000, retryCount: 10, timeout: 120_000 });
  if (r.status !== "success") throw new Error(`${what} reverted: ${hash}`);
  console.log(`  ok ${what}: https://hashscan.io/testnet/transaction/${hash}`);
  return r;
}
