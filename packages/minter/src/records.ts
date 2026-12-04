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
/** ENSIP-26 keys the seller may edit itself after the mint. */
export const SELLER_TEXT_KEYS = ["agent-context", "agent-endpoint[web]"] as const;

export interface ExpectedRecords {
  texts: Record<string, string>;
  data: Record<string, Hex>;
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
      "agent-context": input.agentContext,
      "agent-endpoint[web]": input.endpoint,
      [ensip25Key(HEDERA_TESTNET_CHAIN_ID, ERC8004_TESTNET.identityRegistry, agentId)]: "1",
    },
    data: {
      [accountsKey(HEDERA_TESTNET_CHAIN_ID)]: encodeAccounts([input.seller.evm]),
      [accountProofKey(HEDERA_TESTNET_CHAIN_ID, input.seller.evm)]: encodeAccountProof(BigInt(input.consent.expiresAt), input.consent.signature),
      [ACCOUNTS_CHAINS_KEY]: encodeAccountsChains([BigInt(HEDERA_TESTNET_CHAIN_ID)]),
      [PAYMENT_PREFERENCE_KEY]: encodePaymentPreference([{ chainId: HEDERA_TESTNET_CHAIN_ID, token: entityEvmAddress(usdcTokenId) }]),
    },
  };
}

export function recordCalls(name: string, r: ExpectedRecords): Hex[] {
  const dns = dnsEncode(name);
  return [
    ...Object.entries(r.texts).map(([k, v]) =>
      encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, k, v] })),
    ...Object.entries(r.data).map(([k, v]) =>
      encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setData", args: [dns, k, v] })),
  ];
}

/** Finalize: seller's per-key text roles plus paidcheck:bound, in one multicall. */
export function finalizeCalls(name: string, seller: `0x${string}`, bound: string): Hex[] {
  const dns = dnsEncode(name);
  return [
    ...SELLER_TEXT_KEYS.map((key) =>
      encodeFunctionData({
        abi: permissionedResolverAbi, functionName: "grantSetterRoles",
        args: [encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, key, ""] }), seller],
      })),
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, BOUND_KEY, bound] }),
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
    ],
    registrations: [{ agentId: Number(agentId), agentRegistry: agentRegistryId(HEDERA_TESTNET_CHAIN_ID, ERC8004_TESTNET.identityRegistry) }],
  };
  return encodeDataUri(file);
}
