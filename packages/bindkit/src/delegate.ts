/**
 * Seller side of the ERC-8478 payee delegation for a finished mint:
 *
 * 1. the payee (hedera:testnet + the seller's 0.0.x) must be listed under the x402 service of
 *    the registration file (section 6); for names minted before paidcheck listed it, the
 *    seller, who owns the agent, updates its own agentURI (gas in HBAR, paid by the seller)
 * 2. walletSetAt = block of the latest MetadataSet(agentWallet) event, which must have set
 *    this wallet (section 3: "the block number of the event that set the signing wallet")
 * 3. sign the PayeeDelegation locally with the agent wallet
 * 4. POST /mint/:id/delegation: paidcheck keeps it only if the strict check reads
 *    verified-delegation
 *
 * One delegation per asset the name was minted with (ERC-8478 binds one asset). The seller then
 * serves, in each Hedera entry of its 402 answers, extra = { erc8004: { registry, agentId,
 * delegation } } for that entry's asset; bindkit writes them all to delegations/<name>.json.
 */
import { writeFile, mkdir } from "node:fs/promises";
import { getAddress, isAddressEqual, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ERC8004_TESTNET, decodeDataUri, encodeDataUri, identityRegistryAbi } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID, hederaPublicClient, hederaWallet } from "@paidcheck/hedera";
import { delegationMessage, signDelegation, type Identity, type PayeeDelegation } from "@paidcheck/binding";
import { latestWalletEvent } from "@paidcheck/readers";

export const PAYEE_NETWORK = "hedera:testnet";

export interface DelegateOptions {
  api: string;
  name: string;
  sellerKey: Hex;
  sellerAccountId: string;
  mirrorUrl: string;
  hederaRpc: string;
  usdcTokenId?: string;
  days?: number;
  /** Where to write <name>.json for the seller's server. */
  outDir?: string;
  log?: (s: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function json(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
}

export async function delegate(o: DelegateOptions): Promise<{ delegation: PayeeDelegation; file: string }> {
  const log = o.log ?? console.log;
  const wallet = privateKeyToAccount(o.sellerKey);
  const registry = ERC8004_TESTNET.identityRegistry;
  const hpc = hederaPublicClient(o.hederaRpc);

  const found = await json(`${o.api}/agents/${encodeURIComponent(o.name)}`);
  if (found.status !== 200) throw new Error(`${o.name}: ${found.body.error ?? `HTTP ${found.status}`}`);
  const job = found.body;
  if (job.seller.accountId !== o.sellerAccountId || !isAddressEqual(job.seller.evm, wallet.address)) {
    throw new Error(`${o.name} was minted for ${job.seller.accountId} (${job.seller.evm}), not this key/account`);
  }
  const agentId = BigInt(job.agentId);
  const identity: Identity = { chainId: BigInt(HEDERA_TESTNET_CHAIN_ID), registry, agentId, caip10: `eip155:${HEDERA_TESTNET_CHAIN_ID}:${registry}` };

  const [owner, agentWallet] = await Promise.all([
    hpc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] }),
    hpc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [agentId] }),
  ]);
  if (!isAddressEqual(agentWallet, wallet.address)) throw new Error(`agent ${agentId}'s wallet is ${agentWallet}; only it can sign the delegation`);

  // 1. payee listed under the x402 service
  const uri = await hpc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [agentId] });
  const file = decodeDataUri(uri);
  const listed = file.services.some((s) => s.payees?.some((p) => p.network === PAYEE_NETWORK && p.payTo === o.sellerAccountId));
  if (!listed) {
    if (!isAddressEqual(owner, wallet.address)) throw new Error(`the payee is not listed and agent ${agentId} is owned by ${owner}, not this key`);
    const web = file.services.find((s) => s.name === "web");
    if (!web) throw new Error("registration file has no web service to take the x402 endpoint from");
    file.services = [
      ...file.services.filter((s) => s.name !== "x402"),
      { name: "x402", endpoint: web.endpoint, payees: [{ network: PAYEE_NETWORK, payTo: o.sellerAccountId }] },
    ];
    const hash = await hederaWallet(o.hederaRpc, wallet).writeContract({
      address: registry, abi: identityRegistryAbi, functionName: "setAgentURI", args: [agentId, encodeDataUri(file)],
    });
    const r = await hpc.waitForTransactionReceipt({ hash, pollingInterval: 2_000, retryCount: 10 });
    if (r.status !== "success") throw new Error(`setAgentURI reverted: ${hash}`);
    log(`   payee ${o.sellerAccountId} listed in the registration file: https://hashscan.io/testnet/transaction/${hash}`);
  } else log(`   payee ${o.sellerAccountId} already listed in the registration file`);

  // 2. walletSetAt from the mirror node (it may lag a freshly mined setAgentWallet)
  let ev: Awaited<ReturnType<typeof latestWalletEvent>> = null;
  for (let i = 0; i < 12; i++) {
    const block = await hpc.getBlock();
    ev = await latestWalletEvent(o.mirrorUrl.replace(/\/$/, ""), registry, agentId, block.timestamp, block.number);
    if (ev && ev.value.length >= 42 && isAddressEqual(getAddress(`0x${ev.value.slice(-40)}`), wallet.address)) break;
    ev = null;
    await sleep(5_000);
  }
  if (!ev) throw new Error("the mirror node shows no MetadataSet event that set this agent wallet");

  // 3-4. one delegation per asset (ERC-8478 binds a single asset), signed here, checked there
  const assets: string[] = Array.isArray(job.assets) && job.assets.length ? job.assets : [o.usdcTokenId ?? "0.0.429274"];
  const now = BigInt(Math.floor(Date.now() / 1000));
  const extra: Record<string, { erc8004: { registry: string; agentId: string; delegation: PayeeDelegation } }> = {};
  let last: PayeeDelegation | undefined;
  for (const asset of assets) {
    const message = delegationMessage({
      identity, agentWallet: wallet.address, walletSetAt: ev.block, network: PAYEE_NETWORK, payTo: o.sellerAccountId,
      asset, endpoint: file.services.find((s) => s.name === "x402")?.endpoint ?? job.endpoint,
      now, seconds: BigInt(Math.round((o.days ?? 30) * 86_400)),
    });
    const delegation = await signDelegation(wallet, identity, message);
    log(`   delegation for ${assetName(asset)} signed: ${message.payTo} on ${message.network}, origin ${message.origin}, until ${new Date(Number(message.validUntil) * 1000).toISOString()}`);
    let kept: { status: number; body: Record<string, any> } = { status: 0, body: {} };
    for (let i = 0; i < 6; i++) {
      kept = await json(`${o.api}/mint/${job.id}/delegation`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ delegation }),
      });
      if (kept.status !== 503) break;
      await sleep(5_000);
    }
    if (kept.status !== 200) throw new Error(`paidcheck refused the ${assetName(asset)} delegation: ${kept.body.error ?? `HTTP ${kept.status}`}`);
    extra[asset] = { erc8004: { registry: identity.caip10, agentId: agentId.toString(), delegation } };
    last = delegation;
  }

  // What the seller adds to its 402 answers: per accepts entry, by asset.
  const dir = o.outDir ?? "delegations";
  await mkdir(dir, { recursive: true });
  const out = `${dir}/${o.name}.json`;
  await writeFile(out, JSON.stringify(extra, null, 2));
  log(`   checked by paidcheck (verified-delegation); saved to ${out}`);
  log("");
  log("Last step, on your server: add `extra` to each Hedera entry of your 402 answer, by asset.");
  for (const asset of assets) log(`  accepts entry with asset ${asset} (${assetName(asset)}): extra = ${out} ["${asset}"]`);
  log("With @x402/hono, for example:");
  log(`  import extras from "./${out}" with { type: "json" };`);
  log(`  accepts: { scheme: "exact", network: "hedera:testnet", payTo: "${o.sellerAccountId}", price: ..., extra: extras["${assets[0]}"] }`);
  log(`Then check yourself: curl -s -X POST ${o.api}/board -H 'content-type: application/json' -d '{"url":"<your paid URL>"}'`);
  log(`Renew before ${new Date(Number(last!.message.validUntil) * 1000).toISOString().slice(0, 10)}: bindkit delegate --label <label> --account ${o.sellerAccountId}`);
  return { delegation: last!, file: out };
}

const assetName = (a: string) => (a === "0.0.0" ? "HBAR" : a === "0.0.429274" ? "USDC" : a);
