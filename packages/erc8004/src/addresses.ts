import type { Address } from "viem";

/**
 * ERC-8004 registries. Source: github.com/erc-8004/erc-8004-contracts README
 * ("Hedera Testnet", "Ethereum Sepolia"), checked 2026-12-03. No Hedera Mainnet deployment.
 */
export const ERC8004_TESTNET = {
  identityRegistry: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  reputationRegistry: "0x8004B663056A597Dffe9eCcC1965A193B7388713",
} as const satisfies Record<string, Address>;

/**
 * agentRegistry string: "{namespace}:{chainId}:{identityRegistry}" (ERC-8004, "Identity Registry").
 */
export const agentRegistryId = (chainId: number | bigint, registry: Address) =>
  `eip155:${chainId}:${registry}`;
