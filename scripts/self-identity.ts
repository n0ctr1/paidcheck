/**
 * paidcheck's own identity, the same one /mint gives a seller, so paidcheck passes its own check:
 * 1. Hedera: an ERC-8004 agent owned by the operator, whose registration file lists the API
 *    (services[web]) and the ENS name (services[ENS]); agent wallet = the operator, which is
 *    also the payTo (0.0.x) of every paidcheck x402 endpoint.
 * 2. Sepolia, on paidcheck.eth (records written by the name's owner):
 *    - ENSIP-26 agent-context, agent-endpoint[web], agent-endpoint[mcp] (the hosted MCP server)
 *    - ENSIP-5 description, url, avatar; ENSIP-9/11 address on Hedera testnet EVM = operator
 *    - ENSIP-25 agent-registration[<registry>][<agentId>] = "1"
 *    - ENSIP-28 accounts[296] = operator EVM alias, with the operator's signed consent
 *    - ENSIP-31 payment-preference = USDC and HBAR (native) on Hedera testnet
 * 3. Read everything back, both ways.
 *   npx tsx scripts/self-identity.ts
 * Idempotent: each write is skipped when the chain already holds the value. The agent id is
 * kept in deployments/hedera-testnet.json under "self".
 */
import { readFile, writeFile } from "node:fs/promises";
import { decodeAbiParameters, parseEventLogs, recoverTypedDataAddress, type Hex } from "viem";
import { ENSIP25_VALUE, consentDomain, consentTypes, namehash, permissionedResolverAbi } from "@paidcheck/ens-v2";
import { ERC8004_TESTNET, decodeDataUri, identityRegistryAbi, type Eip712Domain } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID, HEDERA_TESTNET_USDC, canBeAgentWallet, getMirrorAccount } from "@paidcheck/hedera";
import { agentWalletDeadline, signAgentWallet, signOwnedAccountConsent } from "@paidcheck/bindkit";
import { expectedRecords, recordCalls, registrationFile, type ExpectedRecords, type MintInput } from "@paidcheck/minter";
import { resolveAddr, resolveData, resolveText } from "@paidcheck/ens-v2";
import { loadSepolia, confirm } from "./lib/sepolia.js";
import { loadHedera, confirmHedera } from "./lib/hedera.js";
import { findResolver } from "./lib/ens.js";
import { readAgentLink } from "./lib/agent.js";

const DEPLOYMENTS = "deployments/hedera-testnet.json";
const API = process.env.PAIDCHECK_PUBLIC_API?.trim() || "https://api.paidcheck.dev";
const CONTEXT =
  "paidcheck: verifiable payee identity for x402 agents on Hedera. /mint gives an agent an ENS name, " +
  "an ERC-8004 registration and a bound payTo; /check verifies a payee before payment.";
const CONSENT_SECONDS = 365n * 86_400n;

const sep = loadSepolia();
const hed = loadHedera();
const registry = ERC8004_TESTNET.identityRegistry;
const operator = hed.operator.account.address;
const name = sep.parentName;
const usdc = process.env.HEDERA_USDC_TOKEN_ID?.trim() || HEDERA_TESTNET_USDC;

const health = await fetch(`${API}/health`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
if (!(health as { ok?: boolean } | null)?.ok) throw new Error(`${API}/health is not ok; publish the endpoint only once it serves`);

const acct = await getMirrorAccount(hed.mirrorUrl, hed.operatorAccountId);
if (!acct || !canBeAgentWallet(acct) || acct.evmAddress?.toLowerCase() !== operator.toLowerCase()) {
  throw new Error(`${hed.operatorAccountId} must be an ECDSA account whose EVM alias is ${operator}`);
}

// --- 1. ERC-8004 agent on Hedera ---------------------------------------------------------------
console.log(`1. ERC-8004 agent for ${name} on Hedera`);
const saved = await readFile(DEPLOYMENTS, "utf8").then(JSON.parse).catch(() => ({}));
let agentId: bigint | undefined = saved.self?.agentId !== undefined ? BigInt(saved.self.agentId) : undefined;
if (agentId === undefined) {
  const r = await confirmHedera(hed.pc, await hed.operator.writeContract({
    address: registry, abi: identityRegistryAbi, functionName: "register", args: [],
  }), "IdentityRegistry.register()");
  const [ev] = parseEventLogs({ abi: identityRegistryAbi, eventName: "Registered", logs: r.logs });
  if (!ev) throw new Error("Registered event not found");
  agentId = ev.args.agentId;
  await writeFile(DEPLOYMENTS, JSON.stringify({ ...saved, self: { agentId: agentId.toString(), name } }, null, 2) + "\n");
} else console.log(`  skip register: agent ${agentId}`);

// A fresh consent is signed every run but only written when the record on the name is
// missing, not the operator's, or expires within 30 days (see consentStillGood).
const expiresAt = BigInt(Math.floor(Date.now() / 1000)) + CONSENT_SECONDS;
const input: MintInput = {
  label: sep.parentLabel,
  seller: { accountId: hed.operatorAccountId, evm: operator },
  agentContext: CONTEXT,
  endpoint: API,
  mcp: `${API}/mcp`,
  // /check and /probe take both (their 402 lists USDC, then HBAR).
  assets: [usdc, "0.0.0"],
  consent: { expiresAt: expiresAt.toString(), signature: await signOwnedAccountConsent(hed.operator.account, name, expiresAt, sep.publicClient.chain.id) },
};

const uri = registrationFile(name, input, agentId);
const currentUri = await hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [agentId] });
if (currentUri !== uri) {
  await confirmHedera(hed.pc, await hed.operator.writeContract({
    address: registry, abi: identityRegistryAbi, functionName: "setAgentURI", args: [agentId, uri],
  }), `setAgentURI(${agentId})`);
} else console.log("  skip setAgentURI: up to date");

const wallet = await hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [agentId] });
if (wallet.toLowerCase() !== operator.toLowerCase()) {
  const d = await hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "eip712Domain" });
  const domain: Eip712Domain = { name: d[1], version: d[2], chainId: Number(d[3]), verifyingContract: d[4] };
  const deadline = agentWalletDeadline((await hed.pc.getBlock()).timestamp);
  const signature = await signAgentWallet(hed.operator.account, domain, { agentId, owner: operator, deadline });
  await confirmHedera(hed.pc, await hed.operator.writeContract({
    address: registry, abi: identityRegistryAbi, functionName: "setAgentWallet", args: [agentId, operator, deadline, signature],
  }), `setAgentWallet(${agentId}, operator)`);
} else console.log("  skip setAgentWallet: already the operator");

// --- 2. records on paidcheck.eth -----------------------------------------------------------------
console.log(`2. records on ${name}`);
const resolver = await findResolver(sep.publicClient, name);
if (/^0x0+$/.test(resolver)) throw new Error(`${name} has no resolver`);
const want = expectedRecords(input, agentId, usdc);
const proofKey = Object.keys(want.data).find((k) => k.startsWith(`accounts[${HEDERA_TESTNET_CHAIN_ID}][`))!;

const todo: ExpectedRecords = { texts: {}, data: {}, addrs: {} };
for (const [k, v] of Object.entries(want.texts)) {
  if ((await resolveText(sep.publicClient, name, k)) === v) console.log(`  skip ${k}`);
  else todo.texts[k] = v;
}
for (const [k, v] of Object.entries(want.data)) {
  const have = (await resolveData(sep.publicClient, name, k)).toLowerCase() as Hex;
  if (k === proofKey && have !== "0x" && (await consentStillGood(have))) console.log(`  skip ${k}: valid consent`);
  else if (have === v.toLowerCase()) console.log(`  skip ${k}`);
  else todo.data[k] = v;
}
for (const [c, a] of Object.entries(want.addrs)) {
  if ((await resolveAddr(sep.publicClient, name, BigInt(c))).toLowerCase() === a.toLowerCase()) console.log(`  skip addr ${c}`);
  else todo.addrs[c] = a;
}
const calls = recordCalls(name, todo);
if (calls.length) {
  await confirm(sep.publicClient, await sep.owner.writeContract({
    address: resolver, abi: permissionedResolverAbi, functionName: "multicall", args: [calls],
  }), `${calls.length} record(s) on ${name}`);
}

// --- 3. read back ---------------------------------------------------------------------------------
console.log("3. read back");
const link = await readAgentLink(hed.pc, sep.publicClient, agentId);
const file = decodeDataUri(await hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [agentId] }));
const endpointOnName = await resolveText(sep.publicClient, name, "agent-endpoint[web]");
console.log(`  agent ${agentId}: owner ${link.owner}, wallet ${link.agentWallet}`);
console.log(`  registry -> name: ${link.claimedName}; name -> registry: ${link.ensip25Key} = ${JSON.stringify(link.ensip25Value)}`);
console.log(`  endpoint: file ${file.services.find((s) => s.name === "web")?.endpoint}, name ${endpointOnName}`);
if (!link.linked || link.ensip25Value !== ENSIP25_VALUE) throw new Error("agent and name are not linked both ways");
if (link.agentWallet.toLowerCase() !== operator.toLowerCase()) throw new Error("agent wallet is not the operator");
if (endpointOnName !== API) throw new Error("agent-endpoint[web] on the name is not the API");

/** Existing consent is kept while it is signed by the operator and valid for 30 more days. */
async function consentStillGood(proof: Hex): Promise<boolean> {
  try {
    const [exp, sig] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], proof);
    const signer = await recoverTypedDataAddress({
      domain: consentDomain(sep.publicClient.chain.id), types: consentTypes, primaryType: "Consent",
      message: { node: namehash(name), accountChainId: BigInt(HEDERA_TESTNET_CHAIN_ID), account: operator, expiresAt: exp },
      signature: sig,
    });
    return signer.toLowerCase() === operator.toLowerCase() && exp > BigInt(Math.floor(Date.now() / 1000)) + 30n * 86_400n;
  } catch {
    return false;
  }
}
