import {
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  zeroAddress,
} from "viem";
import {
  SEPOLIA_ENS_V2 as A,
  RESOLVER_OPERATOR_ROLES,
  ResolverRoles,
  SELLER_NAME_ROLES,
  dnsEncode,
  ethRegistryAbi,
  keyResource,
  labelId,
  namehash,
  permissionedResolverAbi,
  resolverSalt,
  universalResolverV2Abi,
  userRegistryAbi,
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

/**
 * The resolver paidcheck deploys for `name`: predictProxyAddress(operator, resolverSalt(name)).
 * /check compares this with findResolver(name): `paidcheck:bound` is only meaningful while
 * the name still points at this instance.
 */
export async function expectedResolver(pc: PublicClient<Transport, Chain>, operator: Address, name: string) {
  return pc.readContract({
    address: A.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: "predictProxyAddress",
    args: [operator, resolverSalt(name)],
  });
}

export interface SellerNameParams {
  /** UserRegistry holding the children of the parent name. */
  userRegistry: Address;
  parentName: string;
  label: string;
  seller: Address;
  /** Text keys the seller may edit itself (per-key ROLE_SET_TEXT). */
  sellerKeys: string[];
  /** Text records paidcheck writes at creation, e.g. paidcheck:bound. */
  initialTexts: Record<string, string>;
}

/**
 * Creates <label>.<parent> owned by the seller with no registry roles (SELLER_NAME_ROLES),
 * served by its own PermissionedResolver where paidcheck keeps root roles and the seller
 * gets ROLE_SET_TEXT only for `sellerKeys`. Idempotent.
 */
export async function ensureSellerName(
  pc: PublicClient<Transport, Chain>,
  operator: Wallet,
  p: SellerNameParams,
): Promise<{ name: string; resolver: Address }> {
  const name = `${p.label}.${p.parentName}`;
  const dns = dnsEncode(name);
  const me = operator.account.address;
  const initCalls = Object.entries(p.initialTexts).map(([k, v]) =>
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, k, v] }),
  );
  const resolver = await ensureProxy(
    pc, operator, A.permissionedResolverImpl, resolverSalt(name),
    encodeFunctionData({
      abi: permissionedResolverAbi,
      functionName: "initialize",
      args: [[{ account: me, roleBitmap: RESOLVER_OPERATOR_ROLES }], initCalls],
    }),
    `resolver(${name})`,
  );

  const id = labelId(p.label);
  const holder = await pc.readContract({ address: p.userRegistry, abi: userRegistryAbi, functionName: "getOwner", args: [id] });
  if (holder === zeroAddress) {
    const parentExpiry = await pc.readContract({
      address: A.ethRegistry, abi: ethRegistryAbi, functionName: "getExpiry",
      args: [labelId(p.parentName.split(".")[0]!)],
    });
    await confirm(pc, await operator.writeContract({
      address: p.userRegistry, abi: userRegistryAbi, functionName: "register",
      args: [p.label, p.seller, zeroAddress, resolver, SELLER_NAME_ROLES, parentExpiry],
    }), `UserRegistry.register(${p.label}) -> seller, no roles`);
  } else if (holder.toLowerCase() !== p.seller.toLowerCase()) {
    throw new Error(`${name} is owned by ${holder}, expected the seller ${p.seller}`);
  } else {
    console.log(`  skip register ${name}: owned by the seller`);
    const current = await pc.readContract({ address: p.userRegistry, abi: userRegistryAbi, functionName: "getResolver", args: [p.label] });
    if (current.toLowerCase() !== resolver.toLowerCase()) {
      await confirm(pc, await operator.writeContract({
        address: p.userRegistry, abi: userRegistryAbi, functionName: "setResolver", args: [id, resolver],
      }), `UserRegistry.setResolver(${p.label}) back to paidcheck's resolver`);
    }
  }

  for (const key of p.sellerKeys) {
    const has = await pc.readContract({
      address: resolver, abi: permissionedResolverAbi, functionName: "hasRoles",
      args: [keyResource(key), ResolverRoles.SET_TEXT, p.seller],
    });
    if (has) continue;
    const setter = encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, key, ""] });
    await confirm(pc, await operator.writeContract({
      address: resolver, abi: permissionedResolverAbi, functionName: "grantSetterRoles", args: [setter, p.seller],
    }), `grantSetterRoles(setText "${key}") -> seller`);
  }
  return { name, resolver };
}

/** Writes a text record as the operator unless it already has `value`. */
export async function ensureText(
  pc: PublicClient<Transport, Chain>, operator: Wallet, resolver: Address, name: string, key: string, value: string,
) {
  if ((await resolveText(pc, name, key)) === value) {
    console.log(`  skip setText ${key}: already set`);
    return;
  }
  await confirm(pc, await operator.writeContract({
    address: resolver, abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(name), key, value],
  }), `setText(${name}, ${key})`);
}
