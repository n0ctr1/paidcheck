import {
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
} from "viem";
import {
  SEPOLIA_ENS_V2 as A,
  dnsEncode,
  namehash,
  universalResolverV2Abi,
  verifiableFactoryAbi,
} from "@paidcheck/ens-v2";
import { confirm, hasCode, type Wallet } from "./sepolia.js";

const textAbi = parseAbi(["function text(bytes32 node, string key) view returns (string)"]);

/**
 * Deploys a proxy through VerifiableFactory unless one already exists at the
 * predicted address for (deployer, salt). Returns the proxy address.
 * Docs: https://docs.ens.domains/ensv2/verifiable-factory
 */
export async function ensureProxy(
  pc: PublicClient<Transport, Chain>,
  wallet: Wallet,
  implementation: Address,
  salt: bigint,
  initData: Hex,
  what: string,
): Promise<Address> {
  const predicted = await pc.readContract({
    address: A.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: "predictProxyAddress",
    args: [wallet.account.address, salt],
  });
  if (await hasCode(pc, predicted)) {
    console.log(`  skip ${what}: already at ${predicted}`);
    return predicted;
  }
  const hash = await wallet.writeContract({
    address: A.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: "deployProxy",
    args: [implementation, salt, initData],
  });
  await confirm(pc, hash, `${what} -> ${predicted}`);
  return predicted;
}

/** The resolver the UniversalResolverV2 finds for `name` (walks the v2 registry tree). */
export async function findResolver(pc: PublicClient<Transport, Chain>, name: string): Promise<Address> {
  const [resolver] = await pc.readContract({
    address: A.universalResolverV2,
    abi: universalResolverV2Abi,
    functionName: "findResolver",
    args: [dnsEncode(name)],
  });
  return resolver;
}

/** Reads a text record the way a client does: UniversalResolverV2.resolve(name, text(node,key)). */
export async function resolveText(pc: PublicClient<Transport, Chain>, name: string, key: string): Promise<string> {
  const call = encodeFunctionData({ abi: textAbi, functionName: "text", args: [namehash(name), key] });
  const [data] = await pc.readContract({
    address: A.universalResolverV2,
    abi: universalResolverV2Abi,
    functionName: "resolve",
    args: [dnsEncode(name), call],
  });
  return decodeFunctionResult({ abi: textAbi, functionName: "text", data });
}
