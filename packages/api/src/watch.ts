/**
 * Watch: paidcheck re-checks every identity it issued and keeps paidcheck:bound honest.
 *
 * For each finished mint, the seller's endpoint is asked for its 402 answer and the payee is
 * checked exactly as POST /check does (ERC-8478 + Hedera profile + ENSIP-25/26/28/31). If the
 * answer is read and the payee is no longer bound (e.g. the seller moved payTo to another
 * account without a new delegation), paidcheck writes an `unbound` verdict to HCS and clears
 * paidcheck:bound in the name's ENS records; when it is bound again, a new `bound` verdict is
 * written and the record points at it. An endpoint that cannot be read changes nothing: no
 * fresh data is no evidence either way. A change is confirmed by a second read first.
 *
 * Fleet status (paidcheck:status): a name whose payee stays unbound, or whose endpoint stays
 * unreadable, for RETIRE_AFTER_HOURS is retired (verdict on HCS, status "retired"); the next
 * time it is read bound it becomes active again. Retirement does not touch the seller's name
 * or records: it is paidcheck's public statement that the agent dropped out of the fleet.
 *
 * Watch state lives in its own store (data/watch, one record per name), so it never races the
 * mint jobs; its Sepolia transactions and HCS messages are persisted before they are sent.
 */
import { encodeFunctionData } from "viem";
import { dnsEncode, permissionedResolverAbi } from "@paidcheck/ens-v2";
import { ERC8004_TESTNET } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID } from "@paidcheck/hedera";
import { submitOnce, type VerdictEntry } from "@paidcheck/ledger";
import { BOUND_KEY, STATUS_KEY, JobStore, currentPrices, errorMessage, gasLine, sendOnce, type MintJob, type MinterContext } from "@paidcheck/minter";
import { checkRequirement, fetchPaymentRequired, type CheckContext, type CheckReport } from "@paidcheck/readers";

export interface WatchState {
  /** What paidcheck:bound says now: the mint left it bound. */
  state: "bound" | "revoked";
  /** Changes decided so far; history lags it while a change is being written. */
  changes: number;
  /** The confirmed report of the change being written. */
  pending?: { report: CheckReport };
  last?: { at: string; ok: boolean; tier?: string; outcomes?: CheckReport["outcomes"]; payTo?: string; ensBound?: string | null; error?: string };
  history: { at: string; state: "bound" | "revoked"; verdict: string; tx: string; reason: string }[];
  /** paidcheck:status; absent = active. */
  status?: "active" | "retired";
  /** Since when the name has been continuously revoked or unreadable. */
  badSince?: string;
  statusChanges?: number;
  statusPending?: { next: "active" | "retired"; reason: string };
}

export const RETIRE_AFTER_MS = Number(process.env.RETIRE_AFTER_HOURS ?? 6) * 3_600_000;

export type WatchRecord = MintJob & { watch: WatchState; jobId: string };

/** The payee check of a seller's live 402 answer, for its own agent; null when not read. */
export async function checkLive(cctx: CheckContext, job: MintJob): Promise<CheckReport | { error: string }> {
  try {
    const pr = await fetchPaymentRequired(job.input.endpoint);
    const ours = pr.accepts.find((a) => a.extra?.erc8004?.agentId === job.agentId) ?? pr.accepts[0];
    if (!ours) return { error: "402 answer has no accepts entry" };
    return await checkRequirement(cctx, ours, pr.resourceUrl);
  } catch (e) {
    return { error: errorMessage(e) };
  }
}

const block = (r: CheckReport, chain: string) => r.readAt.find((x) => x.chain === chain)?.block ?? "";

export class Watch {
  readonly store: JobStore;
  private running = false;

  constructor(
    readonly ctx: MinterContext,
    readonly getCheckCtx: () => CheckContext,
    dir: string,
    readonly check: (job: MintJob) => Promise<CheckReport | { error: string }> = (job) => checkLive(getCheckCtx(), job),
  ) {
    this.store = new JobStore(dir);
  }

  async record(job: MintJob): Promise<WatchRecord> {
    // Same id as the mint job (JobStore ids), in its own directory; ledger keys stay distinct
    // (":verdict:<n>", ":cost:sepolia.watch:<n>").
    const id = job.id;
    const found = (await this.store.get(id)) as WatchRecord | null;
    if (found) return found;
    const now = new Date().toISOString();
    return {
      id, jobId: job.id, createdAt: now, updatedAt: now, status: "done", input: job.input, name: job.name,
      agentId: job.agentId, resolver: job.resolver, txs: {}, hcs: {},
      watch: { state: "bound", changes: 0, history: [] },
    };
  }

  /** One pass over every finished mint; one at a time (one Sepolia writer). */
  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const job of await this.ctx.store.list()) {
        if (job.status !== "done" || !job.agentId || !job.resolver) continue;
        await this.one(job).catch((e) => console.error(`watch ${job.name}: ${errorMessage(e)}`));
      }
    } finally {
      this.running = false;
    }
  }

  async one(job: MintJob): Promise<WatchRecord> {
    const w = await this.record(job);
    const pending = !!w.watch.pending;
    let r = await this.check(job);
    const read = (x: typeof r): x is CheckReport => !("error" in x) && x.tier !== "not-read";
    w.watch.last = read(r)
      ? { at: new Date().toISOString(), ok: true, tier: r.tier, outcomes: r.outcomes, payTo: r.payTo, ensBound: r.ens?.bound ?? null }
      : { at: new Date().toISOString(), ok: false, error: "error" in r ? r.error : "not-read" };
    // Fleet status: how long the name has been continuously bad (revoked or unreadable).
    const goodNow = read(r) && (r as CheckReport).tier === "bound";
    if (goodNow) delete w.watch.badSince;
    else w.watch.badSince ??= w.watch.last.at;
    await this.fleet(job, w, goodNow);
    if (!read(r) && !pending) return this.save(w);

    const want = (x: CheckReport) => (x.tier === "bound" ? "bound" : "revoked") as WatchState["state"];
    if (!pending) {
      if (want(r as CheckReport) === w.watch.state) return this.save(w);
      // Confirm with a second, independent read before touching the record.
      const again = await this.check(job);
      if (!read(again) || want(again) !== want(r as CheckReport)) return this.save(w);
      r = again;
      w.watch.changes += 1;
      w.watch.pending = { report: r };
      await this.save(w);
    }
    return this.apply(job, w);
  }

  /** Verdict on HCS, then paidcheck:bound on Sepolia, then the gas line; each step resumable. */
  private async apply(job: MintJob, w: WatchRecord): Promise<WatchRecord> {
    const r = w.watch.pending!.report;
    const n = w.watch.changes;
    const next = r.tier === "bound" ? "bound" : "revoked";
    const reason = `watch: ${r.tier} (erc8478 ${r.outcomes.erc8478}, hedera ${r.outcomes.hedera}, ens ${r.outcomes.ens}) at ${r.resource}`;
    const verdictKey = `${w.id}:verdict:${n}`;
    const checks: Record<string, boolean> = {
      erc8478: r.outcomes.erc8478 === "verified-wallet" || r.outcomes.erc8478 === "verified-delegation",
      hederaProfile: r.outcomes.hedera === "verified-alias",
      ...Object.fromEntries(Object.entries(r.ens?.checks ?? {}).map(([k, v]) => [k, v === "pass"])),
    };
    const verdict: VerdictEntry = {
      v: 1, k: verdictKey, t: "verdict", verdict: next === "bound" ? "bound" : "unbound", reason: reason.slice(0, 300),
      name: job.name, resolver: job.resolver!, agent: `eip155:${HEDERA_TESTNET_CHAIN_ID}:${ERC8004_TESTNET.identityRegistry}#${job.agentId}`,
      wallet: r.identity.agentWallet ?? "", payTo: r.payTo, checks,
      blocks: { sepolia: block(r, "eip155:11155111"), hedera: block(r, `eip155:${HEDERA_TESTNET_CHAIN_ID}`) }, job: job.id,
    };
    const done = await submitOnce(this.ctx.hcs, this.ctx.topics.verdicts, verdict, w.hcs[verdictKey], async (i) => {
      w.hcs[verdictKey] = i;
      await this.store.save(w);
    });
    const ref = `${this.ctx.topics.verdicts}@${done.sequence}`;

    // paidcheck keeps only the role to write paidcheck:bound; an empty text record removes the mark.
    const txKey = `sepolia.watch:${n}`;
    const { record } = await sendOnce(this.ctx.sepolia, this.store, w, txKey, {
      to: job.resolver!,
      data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(job.name), BOUND_KEY, next === "bound" ? ref : ""] }),
    });

    const line = gasLine(w, txKey, await currentPrices(this.ctx));
    await submitOnce(this.ctx.hcs, this.ctx.topics.ledger, line, w.hcs[line.k], async (i) => {
      w.hcs[line.k] = i;
      await this.store.save(w);
    });

    w.watch.state = next;
    w.watch.history.push({ at: new Date().toISOString(), state: next, verdict: ref, tx: record.hash, reason });
    delete w.watch.pending;
    console.log(`watch ${job.name}: ${next} (${ref}, ${record.hash})`);
    return this.save(w);
  }

  /** Retire after RETIRE_AFTER_MS of bad reads; reactivate on the first good one. */
  private async fleet(job: MintJob, w: WatchRecord, goodNow: boolean) {
    const status = w.watch.status ?? "active";
    if (!w.watch.statusPending) {
      if (status === "active" && w.watch.badSince && Date.now() - Date.parse(w.watch.badSince) >= RETIRE_AFTER_MS) {
        const hours = Math.round((Date.now() - Date.parse(w.watch.badSince)) / 3_600_000);
        const why = w.watch.last?.ok ? `payee ${w.watch.last.tier}` : `endpoint unreadable (${w.watch.last?.error ?? "not read"})`;
        w.watch.statusPending = { next: "retired", reason: `watch: ${why} for ${hours} h` };
      } else if (status === "retired" && goodNow) {
        w.watch.statusPending = { next: "active", reason: "watch: payee bound again" };
      } else return;
      w.watch.statusChanges = (w.watch.statusChanges ?? 0) + 1;
      await this.save(w);
    }
    const { next, reason } = w.watch.statusPending!;
    const n = w.watch.statusChanges!;
    const key = `${w.id}:status:${n}`;
    const r = w.watch.last;
    const entry: VerdictEntry = {
      v: 1, k: key, t: "verdict", verdict: next, reason: reason.slice(0, 300), name: job.name, resolver: job.resolver!,
      agent: `eip155:${HEDERA_TESTNET_CHAIN_ID}:${ERC8004_TESTNET.identityRegistry}#${job.agentId}`,
      wallet: job.input.seller.evm, payTo: r?.payTo ?? job.input.seller.accountId, checks: {},
      blocks: { sepolia: "", hedera: "" }, job: job.id,
    };
    const done = await submitOnce(this.ctx.hcs, this.ctx.topics.verdicts, entry, w.hcs[key], async (i) => {
      w.hcs[key] = i;
      await this.store.save(w);
    });
    const txKey = `sepolia.status:${n}`;
    const { record } = await sendOnce(this.ctx.sepolia, this.store, w, txKey, {
      to: job.resolver!,
      data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(job.name), STATUS_KEY, next] }),
    });
    const line = gasLine(w, txKey, await currentPrices(this.ctx));
    await submitOnce(this.ctx.hcs, this.ctx.topics.ledger, line, w.hcs[line.k], async (i) => {
      w.hcs[line.k] = i;
      await this.store.save(w);
    });
    w.watch.status = next;
    delete w.watch.statusPending;
    console.log(`watch ${job.name}: ${next} (${this.ctx.topics.verdicts}@${done.sequence}, ${record.hash})`);
    await this.save(w);
  }

  private async save(w: WatchRecord) {
    await this.store.save(w);
    return w;
  }

  async all(): Promise<WatchRecord[]> {
    return (await this.store.list()) as WatchRecord[];
  }
}
