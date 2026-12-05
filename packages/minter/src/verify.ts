import { decodeAbiParameters, isAddressEqual, recoverTypedDataAddress, type Address } from "viem";
import {
  SEPOLIA_ENS_V2 as A,
  ROOT_RESOURCE,
  accountProofKey,
  consentDomain,
  consentTypes,
  labelId,
  namehash,
  resolverSalt,
  userRegistryAbi,
  verifiableFactoryAbi,
} from "@paidcheck/ens-v2";
import { ERC8004_TESTNET, decodeDataUri, ensNameOf, identityRegistryAbi } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID, getMirrorAccount } from "@paidcheck/hedera";
import type { MinterContext } from "./context.js";
import { findResolver, resolveAddr, resolveData, resolveText } from "@paidcheck/ens-v2";
import { expectedRecords } from "./records.js";
import type { MintJob } from "./types.js";

export interface BindingCheck {
  ok: boolean;
  checks: Record<string, boolean>;
  blocks: { sepolia: bigint; hedera: bigint };
  resolver: Address;
  wallet: Address;
}

/**
 * Re-reads the whole binding from chain, pinned to one block per chain, before a verdict:
 * the name resolves through the resolver paidcheck deployed for it, every record matches,
 * the ENSIP-25 link holds both ways, the agent belongs to the seller, its agent wallet is
 * the EVM alias of the seller's payTo account, and the ENSIP-28 consent is valid.
 */
export async function checkBinding(ctx: MinterContext, job: MintJob): Promise<BindingCheck> {
  const { input, name } = job;
  const agentId = BigInt(job.agentId!);
  const [sepoliaBlock, hederaBlock] = await Promise.all([ctx.sepolia.pc.getBlockNumber(), ctx.hedera.pc.getBlockNumber()]);
  const s = { blockNumber: sepoliaBlock };
  const registry = ERC8004_TESTNET.identityRegistry;
  const expected = expectedRecords(input, agentId, ctx.usdcTokenId);

  const [resolver, ours, nameOwner, sellerRoles, agentOwner, wallet, uri, payTo] = await Promise.all([
    findResolver(ctx.sepolia.pc, name, sepoliaBlock),
    ctx.sepolia.pc.readContract({
      address: A.verifiableFactory, abi: verifiableFactoryAbi, functionName: "predictProxyAddress",
      args: [ctx.sepolia.wallet.account.address, resolverSalt(name)], ...s,
    }),
    ctx.sepolia.pc.readContract({ address: ctx.userRegistry, abi: userRegistryAbi, functionName: "getOwner", args: [labelId(input.label)], ...s }),
    Promise.all([
      ctx.sepolia.pc.readContract({ address: ctx.userRegistry, abi: userRegistryAbi, functionName: "roles", args: [labelId(input.label), input.seller.evm], ...s }),
      ctx.sepolia.pc.readContract({ address: ctx.userRegistry, abi: userRegistryAbi, functionName: "roles", args: [ROOT_RESOURCE, input.seller.evm], ...s }),
    ]),
    ctx.hedera.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] }),
    ctx.hedera.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [agentId] }),
    ctx.hedera.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [agentId] }),
    getMirrorAccount(ctx.mirrorUrl, input.seller.accountId),
  ]);

  const texts = await Promise.all(Object.entries(expected.texts).map(async ([k, v]) => (await resolveText(ctx.sepolia.pc, name, k, sepoliaBlock)) === v));
  const data = await Promise.all(Object.entries(expected.data).map(async ([k, v]) => (await resolveData(ctx.sepolia.pc, name, k, sepoliaBlock)).toLowerCase() === v.toLowerCase()));

  const addrs = await Promise.all(Object.entries(expected.addrs).map(async ([c, v]) => (await resolveAddr(ctx.sepolia.pc, name, BigInt(c), sepoliaBlock)).toLowerCase() === v.toLowerCase()));

  let consentValid = false;
  try {
    const proof = await resolveData(ctx.sepolia.pc, name, accountProofKey(HEDERA_TESTNET_CHAIN_ID, input.seller.evm), sepoliaBlock);
    const [expiresAt, signature] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], proof);
    const signer = await recoverTypedDataAddress({
      domain: consentDomain(ctx.sepolia.wallet.chain.id), types: consentTypes, primaryType: "Consent",
      message: { node: namehash(name), accountChainId: BigInt(HEDERA_TESTNET_CHAIN_ID), account: input.seller.evm, expiresAt },
      signature,
    });
    consentValid = isAddressEqual(signer, input.seller.evm) && expiresAt > BigInt(Math.floor(Date.now() / 1000));
  } catch {
    consentValid = false;
  }

  let fileClaimsName = false;
  try {
    const file = decodeDataUri(uri);
    fileClaimsName = ensNameOf(file) === name
      && file.registrations.some((r) => BigInt(r.agentId) === agentId)
      && file.services.some((x) => x.name === "web" && x.endpoint === input.endpoint);
  } catch {
    fileClaimsName = false;
  }

  const checks: Record<string, boolean> = {
    resolverIsPaidchecks: isAddressEqual(resolver, ours),
    nameOwnedBySeller: isAddressEqual(nameOwner, input.seller.evm),
    sellerHasNoRegistryRoles: sellerRoles[0] === 0n && sellerRoles[1] === 0n,
    textRecords: texts.every(Boolean),
    dataRecords: data.every(Boolean),
    addrRecords: addrs.every(Boolean),
    ensip25RegistryToName: fileClaimsName,
    ensip28Consent: consentValid,
    agentOwnedBySeller: isAddressEqual(agentOwner, input.seller.evm),
    agentWalletIsSeller: isAddressEqual(wallet, input.seller.evm),
    payToIsAgentWallet: !!payTo?.evmAddress && isAddressEqual(payTo.evmAddress, wallet),
  };
  return { ok: Object.values(checks).every(Boolean), checks, blocks: { sepolia: sepoliaBlock, hedera: hederaBlock }, resolver, wallet };
}
