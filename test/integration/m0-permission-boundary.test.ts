/**
 * M0: proves the permission boundary of a per-key ROLE_SET_TEXT on ENSv2 Sepolia.
 *
 * Preconditions: `npm run m0:spike` has run with the same .env.
 * Nothing here is hard-coded: names come from .env and resolvers are found
 * on-chain through UniversalResolverV2.findResolver.
 *
 * Docs relied on (https://docs.ens.domains/ensv2/permissioned-resolver):
 * - "the resolver allows a write if the account holds the setter's role either at
 *   the argument's resource or at ROOT_RESOURCE"
 * - "There is no per-name scoping: a role holder can write the covered records on
 *   every name served by the resolver instance." Hence one resolver per name.
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import {
  BaseError,
  ContractFunctionRevertedError,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  type Address,
} from "viem";
import {
  ROOT_RESOURCE,
  ResolverRoles,
  admin,
  dnsEncode,
  keyResource,
  permissionedResolverAbi,
  verifiableFactoryAbi,
  SEPOLIA_ENS_V2 as A,
} from "@paidcheck/ens-v2";
import { confirm, loadSepolia } from "../../scripts/lib/sepolia.js";
import { findResolver, resolveText } from "../../scripts/lib/ens.js";
import { BOUND_KEY, DELEGATED_KEY } from "../../scripts/lib/m0.js";

const ctx = loadSepolia();
const { publicClient: pc, owner, second, parentName, spikeName } = ctx;
const SECOND = second.account.address;
const ownerRead = (address: Address, functionName: "hasRoles" | "roles", args: readonly unknown[]) =>
  pc.readContract({ address, abi: permissionedResolverAbi, functionName, args } as never) as Promise<unknown>;

let parentResolver: Address;
let spikeResolver: Address;

/** Simulates a call from SECOND and returns the decoded custom error, or null if it would succeed. */
async function revertOf(address: Address, functionName: string, args: readonly unknown[]) {
  try {
    await pc.simulateContract({
      address,
      abi: permissionedResolverAbi,
      functionName,
      args,
      account: second.account,
    } as never);
    return null;
  } catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    if (r instanceof ContractFunctionRevertedError && r.data) {
      return { name: r.data.errorName, args: r.data.args as readonly unknown[] };
    }
    throw e;
  }
}

async function ensureGranted() {
  const has = await ownerRead(spikeResolver, "hasRoles", [keyResource(DELEGATED_KEY), ResolverRoles.SET_TEXT, SECOND]);
  if (has) return;
  const setter = encodeFunctionData({
    abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(spikeName), DELEGATED_KEY, ""],
  });
  await confirm(pc, await owner.writeContract({
    address: spikeResolver, abi: permissionedResolverAbi, functionName: "grantSetterRoles", args: [setter, SECOND],
  }), "re-grant agent-context to second");
}

beforeAll(async () => {
  parentResolver = await findResolver(pc, parentName);
  spikeResolver = await findResolver(pc, spikeName);
  if (/^0x0+$/.test(parentResolver) || /^0x0+$/.test(spikeResolver)) {
    throw new Error("Names do not resolve yet: run `npm run m0:spike` first");
  }
  const bal = await pc.getBalance({ address: SECOND });
  if (bal === 0n) throw new Error(`SECOND (${SECOND}) needs Sepolia ETH for the allowed write`);
  await ensureGranted();
});

afterAll(async () => {
  // Leave the deployment in the state the spike script created, so re-runs work.
  if (spikeResolver) await ensureGranted();
});

describe("setup on chain", () => {
  it("parent and subname are served by two different resolver instances from the factory", async () => {
    expect(parentResolver.toLowerCase()).not.toBe(spikeResolver.toLowerCase());
    for (const proxy of [parentResolver, spikeResolver]) {
      const impl = await pc.readContract({
        address: A.verifiableFactory, abi: verifiableFactoryAbi, functionName: "verifyContract", args: [proxy],
      });
      expect(impl.toLowerCase()).toBe(A.permissionedResolverImpl.toLowerCase());
    }
  });

  it(`${BOUND_KEY} is set on the subname`, async () => {
    expect(await resolveText(pc, spikeName, BOUND_KEY)).toBe("1");
  });
});

describe("roles held by SECOND", () => {
  it("holds ROLE_SET_TEXT only at the agent-context resource of the subname's resolver", async () => {
    expect(await ownerRead(spikeResolver, "hasRoles", [keyResource(DELEGATED_KEY), ResolverRoles.SET_TEXT, SECOND])).toBe(true);
    expect(await ownerRead(spikeResolver, "roles", [keyResource(DELEGATED_KEY), SECOND])).toBe(ResolverRoles.SET_TEXT);
    expect(await ownerRead(spikeResolver, "roles", [ROOT_RESOURCE, SECOND])).toBe(0n);
    expect(await ownerRead(spikeResolver, "roles", [keyResource(BOUND_KEY), SECOND])).toBe(0n);
  });

  it("holds nothing on the parent's resolver", async () => {
    expect(await ownerRead(parentResolver, "roles", [ROOT_RESOURCE, SECOND])).toBe(0n);
    expect(await ownerRead(parentResolver, "roles", [keyResource(DELEGATED_KEY), SECOND])).toBe(0n);
    expect(await ownerRead(parentResolver, "roles", [keyResource(BOUND_KEY), SECOND])).toBe(0n);
  });
});

describe("allowed write", () => {
  it("SECOND sets agent-context on the subname and clients resolve it", async () => {
    const value = `m0 spike ${new Date().toISOString()}`;
    const hash = await second.writeContract({
      address: spikeResolver, abi: permissionedResolverAbi, functionName: "setText",
      args: [dnsEncode(spikeName), DELEGATED_KEY, value],
    });
    await confirm(pc, hash, "second: setText agent-context");
    expect(await resolveText(pc, spikeName, DELEGATED_KEY)).toBe(value);
  });
});

describe("denied writes (simulated from SECOND, no gas spent)", () => {
  it(`cannot write another key (${BOUND_KEY}) on the subname`, async () => {
    expect(await revertOf(spikeResolver, "setText", [dnsEncode(spikeName), BOUND_KEY, ""]))
      .toEqual(unauthorized(keyResource(BOUND_KEY), ResolverRoles.SET_TEXT));
  });

  it("cannot write another record type (address) on the subname", async () => {
    expect(await revertOf(spikeResolver, "setAddress", [dnsEncode(spikeName), 60n, SECOND]))
      .toEqual(unauthorized(coinTypeResource(60n), ResolverRoles.SET_ADDRESS));
  });

  it("cannot write a data record on the subname", async () => {
    const r = await revertOf(spikeResolver, "setData", [dnsEncode(spikeName), DELEGATED_KEY, "0x01"]);
    expect(r?.name).toBe("EACUnauthorizedAccountRoles");
  });

  it("cannot write any key on the parent name through the parent's resolver", async () => {
    for (const key of [DELEGATED_KEY, BOUND_KEY, "avatar"]) {
      expect(await revertOf(parentResolver, "setText", [dnsEncode(parentName), key, "x"]))
        .toEqual(unauthorized(keyResource(key), ResolverRoles.SET_TEXT));
    }
  });

  it("cannot grant itself more roles", async () => {
    const setter = encodeFunctionData({
      abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(spikeName), BOUND_KEY, ""],
    });
    const r = await revertOf(spikeResolver, "grantSetterRoles", [setter, SECOND]);
    expect(r?.name).toBe("EACCannotGrantRoles");
  });

  it("cannot re-grant even its own key (no admin role)", async () => {
    const setter = encodeFunctionData({
      abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(spikeName), DELEGATED_KEY, ""],
    });
    const r = await revertOf(spikeResolver, "grantSetterRoles", [setter, SECOND]);
    expect(r?.name).toBe("EACCannotGrantRoles");
    const held = (await ownerRead(spikeResolver, "roles", [keyResource(DELEGATED_KEY), SECOND])) as bigint;
    expect(held & admin(ResolverRoles.SET_TEXT)).toBe(0n);
  });
});

describe("why one resolver per name", () => {
  it("a key role on the subname's resolver cannot change what the parent resolves to", async () => {
    // The resolver accepts any name bytes: roles are per key, not per name. SECOND can
    // therefore create a record for the parent's node inside the subname's resolver,
    // but resolution of the parent goes through the parent's own resolver, so clients
    // never see it.
    const before = await resolveText(pc, parentName, DELEGATED_KEY);
    const injected = `injected ${Date.now()}`;
    expect(await revertOf(spikeResolver, "setText", [dnsEncode(parentName), DELEGATED_KEY, injected])).toBeNull();
    await confirm(pc, await second.writeContract({
      address: spikeResolver, abi: permissionedResolverAbi, functionName: "setText",
      args: [dnsEncode(parentName), DELEGATED_KEY, injected],
    }), "second: setText(parent name) on the subname's resolver");
    const after = await resolveText(pc, parentName, DELEGATED_KEY);
    expect(after).toBe(before);
    expect(after).not.toBe(injected);
  });
});

describe("revocation", () => {
  it("after revokeRoles(keccak(key), ROLE_SET_TEXT, SECOND) the allowed write is denied", async () => {
    await confirm(pc, await owner.writeContract({
      address: spikeResolver, abi: permissionedResolverAbi, functionName: "revokeRoles",
      args: [keyResource(DELEGATED_KEY), ResolverRoles.SET_TEXT, SECOND],
    }), "owner: revoke agent-context from second");
    expect(await revertOf(spikeResolver, "setText", [dnsEncode(spikeName), DELEGATED_KEY, "after revoke"]))
      .toEqual(unauthorized(keyResource(DELEGATED_KEY), ResolverRoles.SET_TEXT));
  });
});

/** Resolver resource for a coin type: keccak256(abi.encode(uint256)) (docs ensv2/permissioned-resolver). */
function coinTypeResource(coinType: bigint) {
  return BigInt(keccak256(encodeAbiParameters([{ type: "uint256" }], [coinType])));
}

function unauthorized(resource: bigint, role: bigint) {
  return { name: "EACUnauthorizedAccountRoles", args: [resource, role, SECOND] };
}
