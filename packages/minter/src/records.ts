import { encodeFunctionData, type Hex } from "viem";
import {
  ACCOUNTS_CHAINS_KEY,
  PAYMENT_PREFERENCE_KEY,
  accountProofKey,
  accountsKey,
  dnsEncode,
  encodeAccountProof,
  encodeAccounts,
  encodeAccountsChains,
  encodePaymentPreference,
  RESOLVER_OPERATOR_ROLES,
  ensip25Key,
  permissionedResolverAbi,
} from "@paidcheck/ens-v2";
import { ERC8004_TESTNET, REGISTRATION_TYPE, agentRegistryId, encodeDataUri, type RegistrationFile } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID, entityEvmAddress } from "@paidcheck/hedera";
import type { MintInput } from "./types.js";


/** CAIP-2 network of the payee bound at mint time (x402 on Hedera testnet). */
export const PAYEE_NETWORK = "hedera:testnet";

/** Text key paidcheck keeps for itself: "<topicId>@<sequence>" of the latest verdict. */
export const BOUND_KEY = "paidcheck:bound";
/** Text key paidcheck keeps for itself: "active", or "retired" once the binding stayed broken. */
export const STATUS_KEY = "paidcheck:status";
/** The only records paidcheck may write after the handover (setter roles, ENSv2 EAC). */
export const PAIDCHECK_KEYS = [BOUND_KEY, STATUS_KEY] as const;
/** ENSIP-11: coin type of an EVM chain is 0x80000000 | chainId; Hedera testnet EVM is 296. */
export const HEDERA_COIN_TYPE = (0x80000000 | HEDERA_TESTNET_CHAIN_ID) >>> 0;
/** Default ENSIP-5 avatar of an issued name; the seller can change it (it owns the resolver). */
export const DEFAULT_AVATAR = "https://paidcheck.dev/apple-touch-icon.png";

export interface ExpectedRecords {
  texts: Record<string, string>;
  data: Record<string, Hex>;
  /** ENSIP-9/11 addresses by coin type. */
  addrs: Record<string, Hex>;
}

/**
 * Records written at mint time (all inside the resolver's initialize call):
 * - ENSIP-26 text: agent-context, agent-endpoint[web] (x402 endpoint goes under "web")
 * - ENSIP-25 text: agent-registration[<ERC-7930 registry on 296>][<agentId>] = "1"
 * - ENSIP-28 data: accounts[296] = abi.encode(seller), accounts[296][<seller>] = abi.encode(expiresAt, sig),
 *   accounts-chains = abi.encode(296)
 * - ENSIP-31 data: payment-preference = ERC-7930(296, USDC token EVM address)
 */
export function expectedRecords(input: MintInput, agentId: bigint, usdcTokenId: string): ExpectedRecords {
  return {
    texts: {
      // ENSIP-5 profile, so the name reads as an agent in any ENS client.
      description: input.agentContext.slice(0, 280),
      url: new URL(input.endpoint).origin,
      avatar: DEFAULT_AVATAR,
      "agent-context": input.agentContext,
      "agent-endpoint[web]": input.endpoint,
      // ENSIP-26: agent-endpoint[mcp] "MUST be a valid URL".
      ...(input.mcp ? { "agent-endpoint[mcp]": new URL(input.mcp).href } : {}),
      [ensip25Key(HEDERA_TESTNET_CHAIN_ID, ERC8004_TESTNET.identityRegistry, agentId)]: "1",
    },
    data: {
      [accountsKey(HEDERA_TESTNET_CHAIN_ID)]: encodeAccounts([input.seller.evm]),
      [accountProofKey(HEDERA_TESTNET_CHAIN_ID, input.seller.evm)]: encodeAccountProof(BigInt(input.consent.expiresAt), input.consent.signature),
      [ACCOUNTS_CHAINS_KEY]: encodeAccountsChains([BigInt(HEDERA_TESTNET_CHAIN_ID)]),
      // ENSIP-31: one entry per asset the seller is paid in; HBAR is the native asset (no target).
      [PAYMENT_PREFERENCE_KEY]: encodePaymentPreference((input.assets ?? [usdcTokenId]).map((a) =>
        a === "0.0.0" ? { chainId: HEDERA_TESTNET_CHAIN_ID } : { chainId: HEDERA_TESTNET_CHAIN_ID, token: entityEvmAddress(a) })),
    },
    // "A name others can pay": the name resolves to the seller's account on Hedera's EVM.
    addrs: { [String(HEDERA_COIN_TYPE)]: input.seller.evm },
  };
}

export function recordCalls(name: string, r: ExpectedRecords): Hex[] {
  const dns = dnsEncode(name);
  return [
    ...Object.entries(r.texts).map(([k, v]) =>
      encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, k, v] })),
    ...Object.entries(r.data).map(([k, v]) =>
      encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setData", args: [dns, k, v] })),
    ...Object.entries(r.addrs).map(([coinType, a]) =>
      encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setAddress", args: [dns, BigInt(coinType), a] })),
  ];
}

/**
 * Handover (ENSv2 Enhanced Access Control): the seller gets every resolver role and its
 * admin; paidcheck keeps only the setter roles of its own two keys and gives up the rest.
 * Order matters: paidcheck grants itself the setter roles while it still holds the admin
 * roles, and revokes its root roles last. Simulated against a live resolver before use.
 */
export function handoverCalls(name: string, seller: Hex, operator: Hex): Hex[] {
  const dns = dnsEncode(name);
  return [
    ...PAIDCHECK_KEYS.map((key) => encodeFunctionData({
      abi: permissionedResolverAbi, functionName: "grantSetterRoles",
      args: [encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, key, ""] }), operator],
    })),
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantRootRoles", args: [RESOLVER_OPERATOR_ROLES, seller] }),
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "revokeRootRoles", args: [RESOLVER_OPERATOR_ROLES, operator] }),
  ];
}

/** Finalize: paidcheck:bound and paidcheck:status, then the handover, in one multicall. */
export function finalizeCalls(name: string, seller: Hex, operator: Hex, bound: string): Hex[] {
  const dns = dnsEncode(name);
  return [
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, BOUND_KEY, bound] }),
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, STATUS_KEY, "active"] }),
    ...handoverCalls(name, seller, operator),
  ];
}

export function registrationFile(name: string, input: MintInput, agentId: bigint): string {
  const file: RegistrationFile = {
    type: REGISTRATION_TYPE,
    name,
    description: `Agent bound to ${name} by paidcheck`,
    services: [
      { name: "web", endpoint: input.endpoint },
      // ERC-8478 section 6: "A seller that uses a delegation MUST list the delegated payee (its
      // network and payTo)" in its registration file, under its x402 service. The delegation
      // itself is signed after setAgentWallet and arrives in the 402 answer.
      { name: "x402", endpoint: input.endpoint, payees: [{ network: PAYEE_NETWORK, payTo: input.seller.accountId }] },
      { name: "ENS", endpoint: name },
      ...(input.mcp ? [{ name: "MCP", endpoint: input.mcp, version: "2025-06-18" }] : []),
    ],
    registrations: [{ agentId: Number(agentId), agentRegistry: agentRegistryId(HEDERA_TESTNET_CHAIN_ID, ERC8004_TESTNET.identityRegistry) }],
  };
  return encodeDataUri(file);
}
