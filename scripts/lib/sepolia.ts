import "dotenv/config";
import {
  createPublicClient,
  createWalletClient,
  http,
  type Account,
  type Address,
  type Hash,
  type PublicClient,
  type WalletClient,
  type Transport,
  type Chain,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v || v === "0x") throw new Error(`Missing ${name} in .env (see .env.example)`);
  return v;
}

export type Wallet = WalletClient<Transport, Chain, Account>;

export interface SepoliaContext {
  publicClient: PublicClient<Transport, Chain>;
  owner: Wallet;
  second: Wallet;
  parentLabel: string;
  parentName: string;
  spikeLabel: string;
  spikeName: string;
}

/** Builds clients from .env. Private keys are never printed. */
export function loadSepolia(): SepoliaContext {
  const transport = http(required("SEPOLIA_RPC_URL"));
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const wallet = (key: string) =>
    createWalletClient({ chain: sepolia, transport, account: privateKeyToAccount(required(key) as `0x${string}`) });
  const parentLabel = process.env.PARENT_LABEL?.trim() || "paidcheck";
  const spikeLabel = process.env.SPIKE_LABEL?.trim() || "spike";
  return {
    publicClient,
    owner: wallet("OWNER_PRIVATE_KEY"),
    second: wallet("SECOND_PRIVATE_KEY"),
    parentLabel,
    parentName: `${parentLabel}.eth`,
    spikeLabel,
    spikeName: `${spikeLabel}.${parentLabel}.eth`,
  };
}

/** Waits for a receipt and throws if the transaction reverted. */
export async function confirm(publicClient: PublicClient<Transport, Chain>, hash: Hash, what: string) {
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${what} reverted: ${hash}`);
  console.log(`  ok ${what}: https://sepolia.etherscan.io/tx/${hash}`);
  return r;
}

export async function hasCode(publicClient: PublicClient<Transport, Chain>, address: Address) {
  const code = await publicClient.getCode({ address });
  return !!code && code !== "0x";
}
