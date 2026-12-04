import type { Address, TypedDataDomain } from "viem";

/**
 * setAgentWallet authorization, as verified by IdentityRegistryUpgradeable (v2.0.0):
 *   AGENT_WALLET_SET_TYPEHASH =
 *     keccak256("AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)")
 *   domain: EIP712("ERC8004IdentityRegistry", "1"), chainId, verifyingContract = registry proxy
 *   deadline <= block.timestamp + 5 minutes; owner = ownerOf(agentId) at call time.
 * The domain is read from the chain with eip712Domain() (ERC-5267), never assumed.
 */
export const agentWalletSetTypes = {
  AgentWalletSet: [
    { name: "agentId", type: "uint256" },
    { name: "newWallet", type: "address" },
    { name: "owner", type: "address" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export interface AgentWalletSet {
  agentId: bigint;
  newWallet: Address;
  owner: Address;
  deadline: bigint;
}

export const MAX_AGENT_WALLET_DEADLINE_SECONDS = 300n;

export type Eip712Domain = Required<Pick<TypedDataDomain, "name" | "version" | "chainId" | "verifyingContract">>;
