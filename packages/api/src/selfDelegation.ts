/**
 * paidcheck's own ERC-8478 payee delegations, one per asset its 402 answers list, signed at
 * startup with the operator key (the agent wallet of paidcheck's agent), so a strict ERC-8478
 * checker reads verified-delegation for paidcheck's own payee, not only the Hedera profile.
 *
 * ERC-8478 section 3: walletSetAt is "the block number of the event that set the signing
 * wallet"; section 6: the payee must be listed under the x402 service of the registration file
 * (scripts/self-identity.ts writes it). The window is kept under the 90-day maximum and the
 * delegations are signed again on every start.
 */
import { getAddress, isAddressEqual, type Address } from "viem";
import type { LocalAccount } from "viem/accounts";
import { ERC8004_TESTNET } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID, hederaPublicClient } from "@paidcheck/hedera";
import { delegationMessage, signDelegation, type Identity, type PayeeDelegation } from "@paidcheck/binding";
import { latestWalletEvent } from "@paidcheck/readers";

export const SELF_DELEGATION_SECONDS = 80n * 86_400n;

export async function signSelfDelegations(o: {
  agentId: string; wallet: LocalAccount; payTo: string; endpoint: string; assets: string[];
  mirrorUrl: string; hederaRpc: string; network?: string;
}): Promise<Record<string, PayeeDelegation>> {
  const registry = ERC8004_TESTNET.identityRegistry as Address;
  const identity: Identity = {
    chainId: BigInt(HEDERA_TESTNET_CHAIN_ID), registry, agentId: BigInt(o.agentId),
    caip10: `eip155:${HEDERA_TESTNET_CHAIN_ID}:${registry}`,
  };
  const block = await hederaPublicClient(o.hederaRpc).getBlock();
  const ev = await latestWalletEvent(o.mirrorUrl.replace(/\/$/, ""), registry, identity.agentId, block.timestamp, block.number);
  if (!ev || ev.value.length < 42 || !isAddressEqual(getAddress(`0x${ev.value.slice(-40)}`), o.wallet.address)) {
    throw new Error(`agent ${o.agentId}: the latest agentWallet event did not set ${o.wallet.address}`);
  }
  const now = BigInt(Math.floor(Date.now() / 1000));
  const out: Record<string, PayeeDelegation> = {};
  for (const asset of o.assets) {
    const message = delegationMessage({
      identity, agentWallet: o.wallet.address, walletSetAt: ev.block, network: o.network ?? "hedera:testnet",
      payTo: o.payTo, asset, endpoint: o.endpoint, now, seconds: SELF_DELEGATION_SECONDS,
    });
    out[asset] = await signDelegation(o.wallet, identity, message);
  }
  return out;
}
