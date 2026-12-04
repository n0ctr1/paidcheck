import { encodeFunctionData, isAddressEqual, parseEventLogs, zeroAddress } from "viem";
import {
  SEPOLIA_ENS_V2 as A,
  RESOLVER_OPERATOR_ROLES,
  SELLER_NAME_ROLES,
  ethRegistryAbi,
  labelId,
  permissionedResolverAbi,
  resolverSalt,
  userRegistryAbi,
  verifiableFactoryAbi,
} from "@paidcheck/ens-v2";
import { ERC8004_TESTNET, identityRegistryAbi } from "@paidcheck/erc8004";
import { getMirrorAccount } from "@paidcheck/hedera";
import { buildQuote, type CostItem } from "@paidcheck/economy";
import type { MinterContext } from "./context.js";
import { sendOnce } from "./txlog.js";
import { expectedRecords, finalizeCalls, recordCalls, registrationFile } from "./records.js";
import { currentPrices, fundingLine, gasLine, hcsFeeLine, writeLines } from "./ledgerLines.js";
import { validateInput } from "./validate.js";
import type { MintJob } from "./types.js";
import { toUsd } from "@paidcheck/ledger";

const registry = ERC8004_TESTNET.identityRegistry;

/**
 * Upper bound for the seller's setAgentWallet gas limit. Measured in M1: limit 74,720
 * (used 67,516). Hedera charges at least 80% of the limit, so the limit is what to fund.
 */
export const SET_AGENT_WALLET_GAS = 100_000n;
/** Expected HCS submissions during finalize: verdict, finalize gas, HCS fee line, revenue. */
const FINALIZE_HCS_MESSAGES = 4n;
/** Bootstrap HCS submit fee (fee schedule: ConsensusSubmitMessage ~$0.0001) until measured. */
const HCS_FEE_TINYBAR_BOOTSTRAP = 200_000n;

const PREPARE_TX_KEYS = ["hedera.register", "hedera.setAgentURI", "sepolia.deployResolver", "sepolia.registerName", "hedera.transferAgent"];

/**
 * Prepare (free, before payment): everything except the parts that make the binding live.
 * Hedera: register agent -> setAgentURI -> fund seller (if short) -> transfer agent to seller.
 * Sepolia (in parallel, after the agentId is known): deploy the name's resolver with every
 * record in initialize -> register the subname to the seller with no registry roles.
 * Ends with measured costs on the ledger and a fixed quote. Resumable at any point.
 */
export async function prepare(ctx: MinterContext, job: MintJob): Promise<MintJob> {
  if (job.status !== "preparing") return job;
  const { input } = job;
  const operatorH = ctx.hedera.wallet.account.address;
  const operatorS = ctx.sepolia.wallet.account.address;
  try {
    await validateInput(input, ctx.parentName, ctx.sepolia.wallet.chain.id, ctx.mirrorUrl);

    const holder = await ctx.sepolia.pc.readContract({
      address: ctx.userRegistry, abi: userRegistryAbi, functionName: "getOwner", args: [labelId(input.label)],
    });
    if (holder !== zeroAddress && !isAddressEqual(holder, input.seller.evm)) throw new Error(`${job.name} is taken`);

    // H1: register the agent (operator owns it until the transfer).
    const reg = await sendOnce(ctx.hedera, ctx.store, job, "hedera.register", {
      to: registry, data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "register", args: [] }),
    });
    if (!job.agentId) {
      const [ev] = parseEventLogs({ abi: identityRegistryAbi, eventName: "Registered", logs: reg.receipt.logs });
      if (!ev) throw new Error("Registered event missing");
      job.agentId = ev.args.agentId.toString();
      await ctx.store.save(job);
    }
    const agentId = BigInt(job.agentId);
    const records = expectedRecords(input, agentId, ctx.usdcTokenId);

    const hederaSide = async () => {
      const uri = registrationFile(job.name, input, agentId);
      if (job.txs["hedera.setAgentURI"] || (await ctx.hedera.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [agentId] })) !== uri) {
        await sendOnce(ctx.hedera, ctx.store, job, "hedera.setAgentURI", {
          to: registry, data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "setAgentURI", args: [agentId, uri] }),
        });
      }
      // Fund the seller only if its balance is below what setAgentWallet needs.
      if (!job.txs["hedera.fundSeller"]) {
        const [acct, gasPrice] = await Promise.all([getMirrorAccount(ctx.mirrorUrl, input.seller.accountId), ctx.hedera.pc.getGasPrice()]);
        const need = SET_AGENT_WALLET_GAS * gasPrice;
        const have = (acct?.balanceTinybar ?? 0n) * 10n ** 10n;
        if (have < need) {
          await sendOnce(ctx.hedera, ctx.store, job, "hedera.fundSeller", { to: input.seller.evm, value: 2n * need - have });
        }
      } else {
        await sendOnce(ctx.hedera, ctx.store, job, "hedera.fundSeller", { to: input.seller.evm });
      }
      const owner = await ctx.hedera.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] });
      if (job.txs["hedera.transferAgent"] || isAddressEqual(owner, operatorH)) {
        await sendOnce(ctx.hedera, ctx.store, job, "hedera.transferAgent", {
          to: registry, data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "transferFrom", args: [operatorH, input.seller.evm, agentId] }),
        });
      }
    };

    const sepoliaSide = async () => {
      const salt = resolverSalt(job.name);
      const predicted = await ctx.sepolia.pc.readContract({
        address: A.verifiableFactory, abi: verifiableFactoryAbi, functionName: "predictProxyAddress", args: [operatorS, salt],
      });
      const code = await ctx.sepolia.pc.getCode({ address: predicted });
      if (job.txs["sepolia.deployResolver"] || !code || code === "0x") {
        const init = encodeFunctionData({
          abi: permissionedResolverAbi, functionName: "initialize",
          args: [[{ account: operatorS, roleBitmap: RESOLVER_OPERATOR_ROLES }], recordCalls(job.name, records)],
        });
        await sendOnce(ctx.sepolia, ctx.store, job, "sepolia.deployResolver", {
          to: A.verifiableFactory,
          data: encodeFunctionData({ abi: verifiableFactoryAbi, functionName: "deployProxy", args: [A.permissionedResolverImpl, salt, init] }),
        });
      }
      job.resolver = predicted;
      await ctx.store.save(job);
      const owner = await ctx.sepolia.pc.readContract({
        address: ctx.userRegistry, abi: userRegistryAbi, functionName: "getOwner", args: [labelId(input.label)],
      });
      if (job.txs["sepolia.registerName"] || owner === zeroAddress) {
        const parentExpiry = await ctx.sepolia.pc.readContract({
          address: A.ethRegistry, abi: ethRegistryAbi, functionName: "getExpiry", args: [labelId(ctx.parentLabel)],
        });
        await sendOnce(ctx.sepolia, ctx.store, job, "sepolia.registerName", {
          to: ctx.userRegistry,
          data: encodeFunctionData({
            abi: userRegistryAbi, functionName: "register",
            args: [input.label, input.seller.evm, zeroAddress, predicted, SELLER_NAME_ROLES, parentExpiry],
          }),
        });
      }
    };

    await Promise.all([hederaSide(), sepoliaSide()]);

    // Measured costs on the ledger, then the quote.
    const prices = await currentPrices(ctx);
    const lines = PREPARE_TX_KEYS.filter((k) => job.txs[k]).map((k) => gasLine(job, k, prices));
    if (job.txs["hedera.fundSeller"]) lines.push(gasLine(job, "hedera.fundSeller", prices), fundingLine(job, "hedera.fundSeller", prices));
    await writeLines(ctx, job, lines);
    const hcsLine = hcsFeeLine(job, "prepare", prices);
    if (hcsLine) await writeLines(ctx, job, [hcsLine]);

    // Finalize estimate: the exact multicall, at the current gas price (+20%), plus HCS fees.
    const placeholderBound = `${ctx.topics.verdicts}@999999999`;
    const calls = finalizeCalls(job.name, input.seller.evm, placeholderBound);
    const [gas, gasPrice] = await Promise.all([
      ctx.sepolia.pc.estimateGas({
        account: ctx.sepolia.wallet.account, to: job.resolver!,
        data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [calls] }),
      }),
      ctx.sepolia.pc.getGasPrice(),
    ]);
    const measuredHcs = Object.values(job.hcs).map((i) => BigInt(i.feeTinybar ?? "0")).filter((x) => x > 0n);
    const hcsFee = measuredHcs.length ? measuredHcs.reduce((a, b) => (a > b ? a : b)) : HCS_FEE_TINYBAR_BOOTSTRAP;
    const items: CostItem[] = [
      ...lines.filter((l) => l.t === "cost" || l.t === "funding").map((l) => ({ item: l.item, usd: l.usd, measured: true })),
      ...(hcsLine ? [{ item: hcsLine.item, usd: hcsLine.usd, measured: true }] : []),
      { item: "sepolia.gas:finalize (estimate)", usd: toUsd((gas * gasPrice * 12n) / 10n, 18, prices.eth.usd), measured: false },
      { item: "hcs.fees:finalize (estimate)", usd: toUsd(hcsFee * FINALIZE_HCS_MESSAGES, 8, prices.hbar.usd), measured: false },
    ];
    job.quote = buildQuote(ctx.marginUsd, items);
    job.status = "prepared";
    job.error = undefined;
    await ctx.store.save(job);
    return job;
  } catch (e) {
    job.error = e instanceof Error ? e.message.split("\n")[0] : String(e);
    await ctx.store.save(job);
    throw e;
  }
}
