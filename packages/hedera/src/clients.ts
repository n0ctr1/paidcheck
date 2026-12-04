import {
  createPublicClient,
  createWalletClient,
  http,
  type Account,
  type Chain,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { hederaTestnet } from "./chain.js";

export type HederaPublicClient = PublicClient<Transport, Chain>;
export type HederaWallet = WalletClient<Transport, Chain, Account>;

/**
 * Hashio is "for development and testing purposes only" with "significantly restrictive
 * rate limits" (docs.hedera.com/evm/tutorials/intermediate/json-rpc-connections/hashio).
 * - transport retries with exponential backoff (viem: delay = (1 << n) * retryDelay);
 * - JSON-RPC batching (Hashio accepts batch arrays, checked 2026-12-03);
 * - readContract calls in the same tick are merged into one Multicall3 call.
 */
export function hederaTransport(url: string) {
  return http(url, {
    retryCount: 6,
    retryDelay: 400,
    timeout: 30_000,
    batch: { batchSize: 20, wait: 16 },
  });
}

export function hederaPublicClient(url: string): HederaPublicClient {
  return createPublicClient({
    chain: hederaTestnet,
    transport: hederaTransport(url),
    batch: { multicall: { wait: 16 } },
  });
}

export function hederaWallet(url: string, account: Account): HederaWallet {
  return createWalletClient({ chain: hederaTestnet, transport: hederaTransport(url), account });
}
