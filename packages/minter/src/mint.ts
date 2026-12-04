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
import type { MinterContext } from "./context.js";
import { MintInputError } from "./errors.js";
import { sendOnce } from "./txlog.js";
import { expectedRecords, recordCalls, registrationFile } from "./records.js";
import { currentPrices, fundingLine, gasLine, hcsFeeLine, writeLines } from "./ledgerLines.js";
import type { MintJob } from "./types.js";

const registry = ERC8004_TESTNET.identityRegistry;

/**
 * Upper bound for the seller's setAgentWallet gas limit. Measured in M1: limit 74,720
 * (used 67,516). Hedera charges at least 80% of the limit, so the limit is what to fund.
 */
export const SET_AGENT_WALLET_GAS = 100_000n;

export const MINT_TX_KEYS = [
  "hedera.register",
  "hedera.setAgentURI",
  "sepolia.deployResolver",
  "sepolia.registerName",
  "hedera.transferAgent",
] as const;

/** The name must be free, or already registered to this seller by this job. */
export async function assertNameAvailable(ctx: MinterContext, job: MintJob) {
  const holder = await ctx.sepolia.pc.readContract({
    address: ctx.userRegistry, abi: userRegistryAbi, functionName: "getOwner", args: [labelId(job.input.label)],
  });
  if (holder !== zeroAddress && !(isAddressEqual(holder, job.input.seller.evm) && job.txs["sepolia.registerName"])) {
    throw new MintInputError(`${job.name} is already registered`);
  }
}

/**
 * The paid on-chain work of a mint. Runs only after the payment settled.
 * Hedera: register agent -> setAgentURI -> fund seller (only if short).
 * Sepolia, in parallel once the agentId is known: deploy the name's resolver with every record
 * in initialize -> register the subname to the seller with no registry roles.
 * Last: transfer the agent to the seller (so an earlier failure leaves it with the operator).
 * Every step is a write-ahead transaction: re-running after a crash never repeats one.
 */
export async function mintSteps(ctx: MinterContext, job: MintJob): Promise<void> {
  const { input } = job;
  const operatorH = ctx.hedera.wallet.account.address;
  const operatorS = ctx.sepolia.wallet.account.address;
  await assertNameAvailable(ctx, job);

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
    if (job.txs["hedera.fundSeller"]) {
      await sendOnce(ctx.hedera, ctx.store, job, "hedera.fundSeller", { to: input.seller.evm });
    } else {
      const [acct, gasPrice] = await Promise.all([getMirrorAccount(ctx.mirrorUrl, input.seller.accountId), ctx.hedera.pc.getGasPrice()]);
      const need = SET_AGENT_WALLET_GAS * gasPrice;
      const have = (acct?.balanceTinybar ?? 0n) * 10n ** 10n;
      if (have < need) await sendOnce(ctx.hedera, ctx.store, job, "hedera.fundSeller", { to: input.seller.evm, value: 2n * need - have });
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

  const owner = await ctx.hedera.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] });
  if (job.txs["hedera.transferAgent"] || isAddressEqual(owner, operatorH)) {
    await sendOnce(ctx.hedera, ctx.store, job, "hedera.transferAgent", {
      to: registry, data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "transferFrom", args: [operatorH, input.seller.evm, agentId] }),
    });
  }

  const prices = await currentPrices(ctx);
  const lines = MINT_TX_KEYS.filter((k) => job.txs[k]).map((k) => gasLine(job, k, prices));
  if (job.txs["hedera.fundSeller"]) lines.push(gasLine(job, "hedera.fundSeller", prices), fundingLine(job, "hedera.fundSeller", prices));
  await writeLines(ctx, job, lines);
  const hcsLine = hcsFeeLine(job, "mint", prices);
  if (hcsLine) await writeLines(ctx, job, [hcsLine]);
}

/** "set" once the seller's setAgentWallet is on chain; "expired" past the deadline. */
export async function awaitWallet(ctx: MinterContext, job: MintJob): Promise<"set" | "waiting" | "expired"> {
  const wallet = await ctx.hedera.pc.readContract({
    address: registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [BigInt(job.agentId!)],
  });
  if (isAddressEqual(wallet, job.input.seller.evm)) return "set";
  const since = Date.parse(job.awaitingSince ?? job.updatedAt);
  return Date.now() - since > ctx.walletDeadlineSeconds * 1000 ? "expired" : "waiting";
}
