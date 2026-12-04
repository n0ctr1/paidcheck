/**
 * The seller owns its subname but cannot move it away from the resolver paidcheck deployed
 * for it. Resolver roles are per key, not per name (docs ensv2/permissioned-resolver), so a
 * seller able to repoint its name could serve records paidcheck never wrote.
 *
 * Preconditions: `npm run m0:spike` and `npm run m1:agent` have run with the same .env.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { encodeFunctionData, zeroAddress, type Address } from "viem";
import {
  SEPOLIA_ENS_V2 as A,
  ROOT_RESOURCE,
  RegistryRoles,
  ResolverRoles,
  dnsEncode,
  ensip25Key,
  ethRegistryAbi,
  keyResource,
  labelId,
  permissionedResolverAbi,
  userRegistryAbi,
} from "@paidcheck/ens-v2";
import { ERC8004_TESTNET } from "@paidcheck/erc8004";
import { loadSepolia } from "../../scripts/lib/sepolia.js";
import { expectedResolver, findResolver } from "../../scripts/lib/ens.js";
import { BOUND_KEY, DELEGATED_KEY } from "../../scripts/lib/m0.js";
import { revertOf } from "./helpers.js";

const { publicClient: pc, owner, second, parentLabel, parentName } = loadSepolia();
const SELLER = second.account.address;
const OPERATOR = owner.account.address;
const sellerLabel = process.env.SELLER_LABEL?.trim() || "seller";
const sellerName = `${sellerLabel}.${parentName}`;
const id = labelId(sellerLabel);
let registry: Address;
let resolver: Address;

const asSeller = (fn: string, args: readonly unknown[]) => revertOf(pc, second.account, registry, userRegistryAbi, fn, args);

beforeAll(async () => {
  registry = await pc.readContract({ address: A.ethRegistry, abi: ethRegistryAbi, functionName: "getSubregistry", args: [parentLabel] });
  resolver = await findResolver(pc, sellerName);
  if (registry === zeroAddress || /^0x0+$/.test(resolver)) throw new Error("run m0:spike and m1:agent first");
});

describe("ownership and roles in the registry", () => {
  it("the seller owns the subname token", async () => {
    expect(await pc.readContract({ address: registry, abi: userRegistryAbi, functionName: "getOwner", args: [id] })).toBe(SELLER);
  });

  it("the seller holds no registry roles, on the token or at root", async () => {
    expect(await pc.readContract({ address: registry, abi: userRegistryAbi, functionName: "roles", args: [id, SELLER] })).toBe(0n);
    expect(await pc.readContract({ address: registry, abi: userRegistryAbi, functionName: "roles", args: [ROOT_RESOURCE, SELLER] })).toBe(0n);
  });
});

describe("the seller cannot move or take its name (simulated, no gas)", () => {
  it("setResolver reverts", async () => {
    const r = await asSeller("setResolver", [id, SELLER]);
    expect(r?.name).toBe("EACUnauthorizedAccountRoles");
    expect(r?.args[1]).toBe(RegistryRoles.SET_RESOLVER);
  });
  it("setSubregistry reverts", async () => {
    const r = await asSeller("setSubregistry", [id, SELLER]);
    expect(r?.name).toBe("EACUnauthorizedAccountRoles");
    expect(r?.args[1]).toBe(RegistryRoles.SET_SUBREGISTRY);
  });
  it("granting itself SET_RESOLVER reverts", async () => {
    expect((await asSeller("grantRoles", [id, RegistryRoles.SET_RESOLVER, SELLER]))?.name).toBe("EACCannotGrantRoles");
  });
  it("renew and unregister revert", async () => {
    expect((await asSeller("renew", [id, 2n ** 63n]))?.name).toBe("EACUnauthorizedAccountRoles");
    expect((await asSeller("unregister", [id]))?.name).toBe("EACUnauthorizedAccountRoles");
  });
  it("transfers revert (no ROLE_CAN_TRANSFER_ADMIN on the token)", async () => {
    const tokenId = await pc.readContract({ address: registry, abi: userRegistryAbi, functionName: "getTokenId", args: [id] });
    const unsafe = await asSeller("unsafeTransfer", [OPERATOR, tokenId, "0x"]);
    expect(unsafe?.name).toBe("TransferDisallowed");
    const safe = await asSeller("safeTransferFrom", [SELLER, OPERATOR, tokenId, 1n, "0x"]);
    expect(safe).not.toBeNull();
  });
  it("the operator, by contrast, can repoint it (root roles)", async () => {
    expect(await revertOf(pc, owner.account, registry, userRegistryAbi, "setResolver", [id, resolver])).toBeNull();
  });
});

describe("the name resolves through paidcheck's resolver", () => {
  it("findResolver equals the deterministic address for (operator, name)", async () => {
    expect(resolver).toBe(await expectedResolver(pc, OPERATOR, sellerName));
  });

  it("the seller can edit exactly its own keys on that resolver", async () => {
    for (const key of [DELEGATED_KEY, "agent-endpoint[web]"]) {
      expect(await pc.readContract({
        address: resolver, abi: permissionedResolverAbi, functionName: "roles", args: [keyResource(key), SELLER],
      })).toBe(ResolverRoles.SET_TEXT);
    }
    expect(await pc.readContract({
      address: resolver, abi: permissionedResolverAbi, functionName: "roles", args: [ROOT_RESOURCE, SELLER],
    })).toBe(0n);
  });

  it("the seller cannot write paidcheck's keys (bound, ENSIP-25)", async () => {
    const dns = dnsEncode(sellerName);
    for (const key of [BOUND_KEY, ensip25Key(296, ERC8004_TESTNET.identityRegistry, 0n)]) {
      const r = await revertOf(pc, second.account, resolver, permissionedResolverAbi, "setText", [dns, key, ""]);
      expect(r?.name).toBe("EACUnauthorizedAccountRoles");
    }
    const grant = encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, BOUND_KEY, ""] });
    expect((await revertOf(pc, second.account, resolver, permissionedResolverAbi, "grantSetterRoles", [grant, SELLER]))?.name)
      .toBe("EACCannotGrantRoles");
  });
});
