/**
 * M1: ERC-8004 agent on Hedera Testnet linked to an ENS name with ENSIP-25.
 *
 * Actors: paidcheck operator (HEDERA_PRIVATE_KEY on Hedera, OWNER_PRIVATE_KEY on Sepolia)
 * and a seller (SECOND_PRIVATE_KEY on both chains).
 *
 * 1. Sepolia: <SELLER_LABEL>.<parent>.eth owned by the seller with no registry roles,
 *    its own resolver, per-key text roles for the seller.
 * 2. Hedera: make sure the seller has an ECDSA account (auto-created from its EVM address).
 * 3. Hedera: operator registers the agent; agentURI = data: URI of the registration file
 *    (services: web endpoint + ENS name; registrations: this agentId).
 * 4. Sepolia: operator writes the ENSIP-25 record on the seller's name.
 * 5. Hedera: operator transfers the agent NFT to the seller.
 * 6. Hedera: the seller signs AgentWalletSet (bindkit) and submits setAgentWallet itself.
 *    It must run after the transfer: the registry clears agentWallet on every transfer and
 *    only the owner (or an approved operator) may call setAgentWallet.
 * 7. Read the link back both ways. Writes deployments/hedera-testnet.json.
 * Idempotent: every step checks chain state first.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { formatEther, parseEther, parseEventLogs } from "viem";
import { ENSIP25_VALUE, SEPOLIA_ENS_V2, ensip25Key, ethRegistryAbi } from "@paidcheck/ens-v2";
import {
  ERC8004_TESTNET,
  REGISTRATION_TYPE,
  agentRegistryId,
  encodeDataUri,
  identityRegistryAbi,
  type Eip712Domain,
  type RegistrationFile,
} from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID, canBeAgentWallet, getMirrorAccount, withRetry } from "@paidcheck/hedera";
import { agentWalletDeadline, signAgentWallet } from "@paidcheck/bindkit";
import { loadSepolia } from "./lib/sepolia.js";
import { loadHedera, confirmHedera } from "./lib/hedera.js";
import { ensureSellerName, ensureText, findResolver } from "./lib/ens.js";
import { readAgentLink } from "./lib/agent.js";
import { DELEGATED_KEY } from "./lib/m0.js";

const DEPLOYMENTS = "deployments/hedera-testnet.json";
const SELLER_KEYS = [DELEGATED_KEY, "agent-endpoint[web]"];
const SELLER_MIN_HBAR = parseEther("1");
const SELLER_TOPUP_HBAR = parseEther("3");

const sep = loadSepolia();
const hed = loadHedera();
const registry = ERC8004_TESTNET.identityRegistry;
const operator = hed.operator.account.address;
const seller = hed.seller.account.address;
const sellerLabel = process.env.SELLER_LABEL?.trim() || "seller";
const sellerEndpoint = process.env.SELLER_ENDPOINT?.trim() || "https://seller.example.com/api";
if (!process.env.SELLER_ENDPOINT) console.warn(`SELLER_ENDPOINT not set, using ${sellerEndpoint}`);

console.log(`hedera chain ${await hed.pc.getChainId()}, operator ${hed.operatorAccountId} (${operator})`);
console.log(`seller ${seller}\n`);

// --- 0. operator account sanity ------------------------------------------------
const opAcct = await getMirrorAccount(hed.mirrorUrl, hed.operatorAccountId);
if (!opAcct || !canBeAgentWallet(opAcct) || opAcct.evmAddress?.toLowerCase() !== operator.toLowerCase()) {
  throw new Error(`${hed.operatorAccountId} must be an ECDSA account whose EVM alias is ${operator}`);
}

// --- 1. seller's ENS name --------------------------------------------------------
console.log("1. seller name on Sepolia");
const parentResolver = await findResolver(sep.publicClient, sep.parentName);
if (/^0x0+$/.test(parentResolver)) throw new Error("run npm run m0:spike first");
const childRegistry = await sep.publicClient.readContract({
  address: SEPOLIA_ENS_V2.ethRegistry, abi: ethRegistryAbi, functionName: "getSubregistry", args: [sep.parentLabel],
});
const sellerName = await ensureSellerName(sep.publicClient, sep.owner, {
  userRegistry: childRegistry,
  parentName: sep.parentName,
  label: sellerLabel,
  seller,
  sellerKeys: SELLER_KEYS,
  initialTexts: {},
});

// --- 2. seller account on Hedera ---------------------------------------------------
console.log("2. seller account on Hedera");
let sellerAcct = await getMirrorAccount(hed.mirrorUrl, seller);
if (!sellerAcct || sellerAcct.balanceTinybar * 10n ** 10n < SELLER_MIN_HBAR) {
  // Sending HBAR to an unused EVM address auto-creates a (hollow) account with that alias.
  await confirmHedera(hed.pc, await hed.operator.sendTransaction({ to: seller, value: SELLER_TOPUP_HBAR }),
    `fund seller with ${formatEther(SELLER_TOPUP_HBAR)} HBAR (gas for its own setAgentWallet)`);
  sellerAcct = await withRetry(async () => {
    const a = await getMirrorAccount(hed.mirrorUrl, seller);
    if (!a) throw new Error("mirror node: account not indexed yet (timeout)");
    return a;
  }, { what: "seller account" });
}
if (!canBeAgentWallet(sellerAcct)) throw new Error(`seller ${sellerAcct.account} cannot be an agent wallet (ECDSA only)`);
console.log(`  seller account ${sellerAcct.account}, key ${sellerAcct.keyType ?? "hollow"}`);

// --- 3. register the agent -----------------------------------------------------------
console.log("3. ERC-8004 registration on Hedera");
const domainRaw = await hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "eip712Domain" });
const domain: Eip712Domain = {
  name: domainRaw[1], version: domainRaw[2], chainId: Number(domainRaw[3]), verifyingContract: domainRaw[4],
};
if (domain.chainId !== HEDERA_TESTNET_CHAIN_ID) throw new Error(`unexpected EIP-712 chainId ${domain.chainId}`);

const saved = await readFile(DEPLOYMENTS, "utf8").then(JSON.parse).catch(() => ({}));
let agentId: bigint | undefined = saved.agentId !== undefined ? BigInt(saved.agentId) : undefined;
if (agentId !== undefined) {
  const exists = await hed.pc
    .readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] })
    .then((o) => [operator, seller].map((x) => x.toLowerCase()).includes(o.toLowerCase()))
    .catch(() => false);
  if (!exists) agentId = undefined;
}
if (agentId === undefined) {
  const r = await confirmHedera(hed.pc, await hed.operator.writeContract({
    address: registry, abi: identityRegistryAbi, functionName: "register", args: [],
  }), "IdentityRegistry.register()");
  const [ev] = parseEventLogs({ abi: identityRegistryAbi, eventName: "Registered", logs: r.logs });
  if (!ev) throw new Error("Registered event not found");
  agentId = ev.args.agentId;
  await mkdir("deployments", { recursive: true });
  await writeFile(DEPLOYMENTS, JSON.stringify({ ...saved, agentId: agentId.toString() }, null, 2) + "\n");
} else console.log(`  skip register: agent ${agentId}`);

const file: RegistrationFile = {
  type: REGISTRATION_TYPE,
  name: sellerName.name,
  description: `Seller agent bound to ${sellerName.name} by paidcheck`,
  services: [
    { name: "web", endpoint: sellerEndpoint },
    { name: "ENS", endpoint: sellerName.name },
  ],
  registrations: [{ agentId: Number(agentId), agentRegistry: agentRegistryId(HEDERA_TESTNET_CHAIN_ID, registry) }],
};
const agentURI = encodeDataUri(file);
const [currentOwner, currentURI] = await Promise.all([
  hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] }),
  hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [agentId] }),
]);
if (currentURI !== agentURI) {
  const by = currentOwner.toLowerCase() === operator.toLowerCase() ? hed.operator : hed.seller;
  await confirmHedera(hed.pc, await by.writeContract({
    address: registry, abi: identityRegistryAbi, functionName: "setAgentURI", args: [agentId, agentURI],
  }), `setAgentURI(${agentId}) by ${by === hed.operator ? "operator" : "seller"}`);
} else console.log("  skip setAgentURI: up to date");

// --- 4. ENSIP-25 on the seller's name --------------------------------------------------
console.log("4. ENSIP-25 record on Sepolia");
const key = ensip25Key(HEDERA_TESTNET_CHAIN_ID, registry, agentId);
await ensureText(sep.publicClient, sep.owner, sellerName.resolver, sellerName.name, key, ENSIP25_VALUE);

// --- 5. transfer to the seller -----------------------------------------------------------
console.log("5. transfer the agent to the seller");
const ownerNow = await hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] });
if (ownerNow.toLowerCase() === operator.toLowerCase()) {
  await confirmHedera(hed.pc, await hed.operator.writeContract({
    address: registry, abi: identityRegistryAbi, functionName: "transferFrom", args: [operator, seller, agentId],
  }), `transferFrom(operator -> seller, ${agentId})`);
} else console.log("  skip: seller already owns it");

// --- 6. agent wallet, signed and sent by the seller --------------------------------------
console.log("6. setAgentWallet by the seller");
const wallet = await hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [agentId] });
if (wallet.toLowerCase() !== seller.toLowerCase()) {
  const block = await hed.pc.getBlock();
  const deadline = agentWalletDeadline(block.timestamp);
  const signature = await signAgentWallet(hed.seller.account, domain, { agentId, owner: seller, deadline });
  await confirmHedera(hed.pc, await hed.seller.writeContract({
    address: registry, abi: identityRegistryAbi, functionName: "setAgentWallet",
    args: [agentId, seller, deadline, signature],
  }), `setAgentWallet(${agentId}, seller)`);
} else console.log("  skip: agent wallet already the seller");

// --- 7. read back both ways --------------------------------------------------------------
console.log("7. read back");
const link = await readAgentLink(hed.pc, sep.publicClient, agentId);
console.log(`  agent ${agentId}: owner ${link.owner}, wallet ${link.agentWallet}`);
console.log(`  registry -> name: file claims ${link.claimedName}, lists agent: ${link.fileListsAgent}`);
console.log(`  name -> registry: ${link.ensip25Key} = ${JSON.stringify(link.ensip25Value)}`);
if (!link.linked) throw new Error("agent and name are not linked both ways");
if (link.owner.toLowerCase() !== seller.toLowerCase() || link.agentWallet.toLowerCase() !== seller.toLowerCase()) {
  throw new Error("owner / wallet are not the seller");
}

const out: Record<string, string> = {
  chainId: String(HEDERA_TESTNET_CHAIN_ID),
  identityRegistry: registry,
  agentId: agentId.toString(),
  operatorAccount: hed.operatorAccountId,
  operator,
  sellerAccount: sellerAcct.account,
  seller,
  ensName: sellerName.name,
  ensResolver: sellerName.resolver,
  ensip25Key: key,
};
await writeFile(DEPLOYMENTS, JSON.stringify(out, null, 2) + "\n");
console.log(`\nwrote ${DEPLOYMENTS}`);
