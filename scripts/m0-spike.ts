/**
 * M0 spike: ENSv2 on Sepolia.
 *
 * 1. Deploy a PermissionedResolver for <parent>.eth and a UserRegistry for its children.
 * 2. Register <parent>.eth through the ETHRegistrar (commit/reveal, paid in MockUSDC).
 * 3. Deploy a separate PermissionedResolver for <spike>.<parent>.eth and register the subname.
 * 4. Write one text record and grant SECOND a per-key ROLE_SET_TEXT for "agent-context".
 * 5. Read everything back through UniversalResolverV2.
 *
 * Idempotent: every step checks chain state first, so the script can be re-run.
 * Proxy addresses are deterministic (see packages/ens-v2/src/salts.ts).
 */
import { encodeFunctionData, keccak256, toHex, zeroAddress, zeroHash, type Address } from "viem";
import { writeFile, mkdir } from "node:fs/promises";
import {
  SEPOLIA_ENS_V2 as A,
  ResolverRoles,
  RESOLVER_OPERATOR_ROLES,
  REGISTRY_OPERATOR_ROLES,
  NAME_OWNER_ROLES,
  dnsEncode,
  keyResource,
  labelId,
  resolverSalt,
  userRegistrySalt,
  ethRegistrarAbi,
  ethRegistryAbi,
  permissionedResolverAbi,
  userRegistryAbi,
  mockUsdcAbi,
} from "@paidcheck/ens-v2";
import { loadSepolia, confirm } from "./lib/sepolia.js";
import { ensureProxy, findResolver, resolveText } from "./lib/ens.js";
import { BOUND_KEY, DELEGATED_KEY } from "./lib/m0.js";

const ONE_YEAR = 365n * 24n * 3600n;

const ctx = loadSepolia();
const { publicClient: pc, owner, second, parentLabel, parentName, spikeLabel, spikeName } = ctx;
const me = owner.account.address;

console.log(`network: sepolia (chain ${await pc.getChainId()})`);
console.log(`owner:   ${me}`);
console.log(`second:  ${second.account.address}`);
console.log(`names:   ${parentName}, ${spikeName}\n`);

const resolverInit = (records: `0x${string}`[] = []) =>
  encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: "initialize",
    args: [[{ account: me, roleBitmap: RESOLVER_OPERATOR_ROLES }], records],
  });

// --- 1. parent resolver + children registry -------------------------------
console.log("1. proxies for the parent");
const parentResolver = await ensureProxy(
  pc, owner, A.permissionedResolverImpl, resolverSalt(parentName), resolverInit(), `resolver(${parentName})`,
);
const userRegistry = await ensureProxy(
  pc, owner, A.userRegistryImpl, userRegistrySalt(parentName),
  encodeFunctionData({
    abi: userRegistryAbi,
    functionName: "initialize",
    args: [[{ account: me, roleBitmap: REGISTRY_OPERATOR_ROLES }]],
  }),
  `userRegistry(${parentName})`,
);

// --- 2. register <parent>.eth ----------------------------------------------
console.log(`2. register ${parentName}`);
const parentId = labelId(parentLabel);
const available = await pc.readContract({
  address: A.ethRegistrar, abi: ethRegistrarAbi, functionName: "isAvailable", args: [parentLabel],
});
if (available) {
  const minDuration = await pc.readContract({
    address: A.ethRegistrar, abi: ethRegistrarAbi, functionName: "MIN_REGISTER_DURATION",
  });
  const duration = minDuration > ONE_YEAR ? minDuration : ONE_YEAR;
  const [base, premium] = await pc.readContract({
    address: A.ethRegistrar, abi: ethRegistrarAbi, functionName: "getRegisterPrice",
    args: [parentLabel, duration, A.mockUsdc],
  });
  const total = base + premium;
  const bal = await pc.readContract({ address: A.mockUsdc, abi: mockUsdcAbi, functionName: "balanceOf", args: [me] });
  if (bal < total) {
    await confirm(pc, await owner.writeContract({
      address: A.mockUsdc, abi: mockUsdcAbi, functionName: "mint", args: [me, total - bal],
    }), `MockUSDC.mint ${total - bal}`);
  }
  const allowance = await pc.readContract({
    address: A.mockUsdc, abi: mockUsdcAbi, functionName: "allowance", args: [me, A.ethRegistrar],
  });
  if (allowance < total) {
    await confirm(pc, await owner.writeContract({
      address: A.mockUsdc, abi: mockUsdcAbi, functionName: "approve", args: [A.ethRegistrar, total],
    }), "MockUSDC.approve");
  }
  const secret = keccak256(toHex(`${me}:${parentLabel}:${Date.now()}`));
  const args = [parentLabel, me, secret, userRegistry, parentResolver, duration, zeroHash] as const;
  const commitment = await pc.readContract({
    address: A.ethRegistrar, abi: ethRegistrarAbi, functionName: "makeCommitment", args,
  });
  await confirm(pc, await owner.writeContract({
    address: A.ethRegistrar, abi: ethRegistrarAbi, functionName: "commit", args: [commitment],
  }), "ETHRegistrar.commit");
  const minAge = await pc.readContract({ address: A.ethRegistrar, abi: ethRegistrarAbi, functionName: "MIN_COMMITMENT_AGE" });
  const waitMs = Number(minAge + 15n) * 1000;
  console.log(`  waiting ${waitMs / 1000}s for the commitment to mature`);
  await new Promise((r) => setTimeout(r, waitMs));
  await confirm(pc, await owner.writeContract({
    address: A.ethRegistrar, abi: ethRegistrarAbi, functionName: "register",
    args: [parentLabel, me, secret, userRegistry, parentResolver, duration, A.mockUsdc, zeroHash],
  }), `ETHRegistrar.register(${parentLabel})`);
} else {
  const holder = await pc.readContract({
    address: A.ethRegistry, abi: ethRegistryAbi, functionName: "getOwner", args: [parentId],
  });
  if (holder.toLowerCase() !== me.toLowerCase()) {
    throw new Error(`${parentName} is registered to ${holder}, not to the owner key. Pick another PARENT_LABEL.`);
  }
  console.log(`  skip: already owned by ${me}`);
  // Converge pointers in case an earlier run registered with different ones.
  const sub = await pc.readContract({ address: A.ethRegistry, abi: ethRegistryAbi, functionName: "getSubregistry", args: [parentLabel] });
  if (sub.toLowerCase() !== userRegistry.toLowerCase()) {
    await confirm(pc, await owner.writeContract({
      address: A.ethRegistry, abi: ethRegistryAbi, functionName: "setSubregistry", args: [parentId, userRegistry],
    }), "ETHRegistry.setSubregistry");
  }
  const res = await pc.readContract({ address: A.ethRegistry, abi: ethRegistryAbi, functionName: "getResolver", args: [parentLabel] });
  if (res.toLowerCase() !== parentResolver.toLowerCase()) {
    await confirm(pc, await owner.writeContract({
      address: A.ethRegistry, abi: ethRegistryAbi, functionName: "setResolver", args: [parentId, parentResolver],
    }), "ETHRegistry.setResolver");
  }
}
const parentExpiry = await pc.readContract({ address: A.ethRegistry, abi: ethRegistryAbi, functionName: "getExpiry", args: [parentId] });

// Record the canonical parent of the children registry (used for name reconstruction).
const [regParent, regLabel] = await pc.readContract({ address: userRegistry, abi: userRegistryAbi, functionName: "getParent" });
if (regParent.toLowerCase() !== A.ethRegistry.toLowerCase() || regLabel !== parentLabel) {
  await confirm(pc, await owner.writeContract({
    address: userRegistry, abi: userRegistryAbi, functionName: "setParent", args: [A.ethRegistry, parentLabel],
  }), "UserRegistry.setParent");
}

// --- 3. subname with its own resolver --------------------------------------
console.log(`3. subname ${spikeName} with its own resolver`);
const spikeResolver = await ensureProxy(
  pc, owner, A.permissionedResolverImpl, resolverSalt(spikeName), resolverInit(), `resolver(${spikeName})`,
);
const spikeId = labelId(spikeLabel);
// getOwner(anyId) accepts a labelId; ownerOf(tokenId) needs the exact versioned tokenId.
const spikeOwner = await pc.readContract({ address: userRegistry, abi: userRegistryAbi, functionName: "getOwner", args: [spikeId] });
if (spikeOwner === zeroAddress) {
  await confirm(pc, await owner.writeContract({
    address: userRegistry, abi: userRegistryAbi, functionName: "register",
    args: [spikeLabel, me, zeroAddress, spikeResolver, NAME_OWNER_ROLES, parentExpiry],
  }), `UserRegistry.register(${spikeLabel})`);
} else if (spikeOwner.toLowerCase() !== me.toLowerCase()) {
  throw new Error(`${spikeName} is owned by ${spikeOwner}`);
} else {
  console.log(`  skip register: already owned`);
  const res = await pc.readContract({ address: userRegistry, abi: userRegistryAbi, functionName: "getResolver", args: [spikeLabel] });
  if (res.toLowerCase() !== spikeResolver.toLowerCase()) {
    await confirm(pc, await owner.writeContract({
      address: userRegistry, abi: userRegistryAbi, functionName: "setResolver", args: [spikeId, spikeResolver],
    }), "UserRegistry.setResolver");
  }
}

// --- 4. one text record + per-key role for SECOND --------------------------
console.log("4. text record and per-key role");
const spikeDns = dnsEncode(spikeName);
if ((await resolveText(pc, spikeName, BOUND_KEY)) !== "1") {
  await confirm(pc, await owner.writeContract({
    address: spikeResolver, abi: permissionedResolverAbi, functionName: "setText", args: [spikeDns, BOUND_KEY, "1"],
  }), `setText(${spikeName}, ${BOUND_KEY})`);
} else console.log(`  skip setText: ${BOUND_KEY} already "1"`);

const hasKeyRole = await pc.readContract({
  address: spikeResolver, abi: permissionedResolverAbi, functionName: "hasRoles",
  args: [keyResource(DELEGATED_KEY), ResolverRoles.SET_TEXT, second.account.address],
});
if (!hasKeyRole) {
  // grantSetterRoles(setter, account): the setter's calldata selects the role and
  // the key-scoped resource; the name argument plays no part (docs ensv2/permissioned-resolver).
  const setter = encodeFunctionData({
    abi: permissionedResolverAbi, functionName: "setText", args: [spikeDns, DELEGATED_KEY, ""],
  });
  await confirm(pc, await owner.writeContract({
    address: spikeResolver, abi: permissionedResolverAbi, functionName: "grantSetterRoles",
    args: [setter, second.account.address],
  }), `grantSetterRoles(setText "${DELEGATED_KEY}") -> second`);
} else console.log(`  skip grant: second already holds ROLE_SET_TEXT on "${DELEGATED_KEY}"`);

// --- 5. read back -------------------------------------------------------------
console.log("5. read back through UniversalResolverV2");
const found = { parent: await findResolver(pc, parentName), spike: await findResolver(pc, spikeName) };
console.log(`  ${parentName} -> resolver ${found.parent}`);
console.log(`  ${spikeName} -> resolver ${found.spike}`);
console.log(`  text(${spikeName}, ${BOUND_KEY}) = ${JSON.stringify(await resolveText(pc, spikeName, BOUND_KEY))}`);
if (found.parent.toLowerCase() !== parentResolver.toLowerCase()) throw new Error("parent resolver mismatch");
if (found.spike.toLowerCase() !== spikeResolver.toLowerCase()) throw new Error("spike resolver mismatch");

const out: Record<string, Address | string> = {
  chainId: "11155111",
  owner: me,
  second: second.account.address,
  parentName,
  parentResolver,
  userRegistry,
  spikeName,
  spikeResolver,
};
await mkdir("deployments", { recursive: true });
await writeFile("deployments/sepolia.json", JSON.stringify(out, null, 2) + "\n");
console.log("\nwrote deployments/sepolia.json");
