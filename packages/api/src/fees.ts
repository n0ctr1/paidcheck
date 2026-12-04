/**
 * HCS fee book: every message paidcheck writes to HCS costs a network fee, and every fee is
 * booked exactly once as a `cost` line, at its measured value.
 *
 * Fees are not known at submit time (Hcs.submit reads the receipt only), so the sweep collects
 * the messages of mint jobs and paid checks whose fee is not booked yet, reads each fee from
 * the mirror node and writes one cost line for all of them. That line is itself an HCS message;
 * its fee is booked by the next line. A line is written only when a job or a check has added
 * messages, so fee lines never chase each other.
 *
 * State (data/hcs-fees.json): booked transaction ids, the fee lines written, and the line in
 * flight, persisted before it is submitted (reconcile-before-retry via submitOnce).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { formatUnits, hbarUsd, submitOnce, toUsd, type LedgerEntry, type SubmitIntent } from "@paidcheck/ledger";
import type { MinterContext } from "@paidcheck/minter";

export interface FeeState {
  /** Transaction ids (or "ts:<consensus timestamp>") whose fee is booked. */
  booked: string[];
  /** Fee lines written so far, by idempotency key. */
  lines: Record<string, SubmitIntent>;
  /** The line being written: its key and the ids it books. */
  pending?: { k: string; ids: string[]; line: LedgerEntry };
}

export interface FeeSources {
  /** Messages of mint jobs and paid checks: intents as persisted by submitOnce. */
  messages: () => Promise<SubmitIntent[]>;
  /** Messages already booked by the per-job lines paidcheck wrote before this book existed. */
  bookedBefore: () => Promise<SubmitIntent[]>;
}

export const intentId = (i: SubmitIntent): string | null => i.txId ?? (i.consensusTimestamp ? `ts:${i.consensusTimestamp}` : null);

export class FeeBook {
  private running = false;
  constructor(readonly file: string, readonly ctx: Pick<MinterContext, "hcs" | "topics" | "mirrorUrl">, readonly sources: FeeSources) {}

  async load(): Promise<FeeState> {
    const raw = await readFile(this.file, "utf8").catch(() => null);
    if (raw) return JSON.parse(raw) as FeeState;
    // First run: mint jobs written before this book booked their HCS fees in their own lines.
    const before = (await this.sources.bookedBefore()).map(intentId).filter((x): x is string => !!x);
    const state: FeeState = { booked: [...new Set(before)], lines: {} };
    await this.save(state);
    return state;
  }

  private async save(s: FeeState) {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(s, null, 2));
    await rename(tmp, this.file);
  }

  /** Books whatever is due; returns the line written, if any. */
  async run(): Promise<LedgerEntry | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const state = await this.load();
      if (state.pending) await this.write(state);

      const booked = new Set(state.booked);
      const work = (await this.sources.messages()).filter((i) => { const id = intentId(i); return id && !booked.has(id); });
      if (work.length === 0) return null;
      const fees = Object.values(state.lines).filter((i) => { const id = intentId(i); return id && !booked.has(id); });

      const ids: string[] = [];
      let tinybar = 0n;
      for (const i of [...work, ...fees]) {
        const fee = i.feeTinybar ? BigInt(i.feeTinybar) : await this.ctx.hcs.feeOf(i).catch(() => null);
        if (fee === null) continue; // not on the mirror node yet: next sweep
        ids.push(intentId(i)!);
        tinybar += fee;
      }
      if (!ids.some((id) => work.some((i) => intentId(i) === id))) return null;

      const px = await hbarUsd(this.ctx.mirrorUrl);
      const n = Object.keys(state.lines).length + 1;
      const line: LedgerEntry = {
        v: 1, k: `hcs-fees:${n}`, t: "cost", tag: "operational", item: `hcs.fees:${ids.length} messages`,
        amt: formatUnits(tinybar, 8), unit: "HBAR", usd: toUsd(tinybar, 8, px.usd), px,
      };
      state.pending = { k: line.k, ids, line };
      await this.save(state);
      await this.write(state);
      return line;
    } finally {
      this.running = false;
    }
  }

  private async write(state: FeeState) {
    const p = state.pending!;
    const done = await submitOnce(this.ctx.hcs, this.ctx.topics.ledger, p.line, state.lines[p.k], async (i) => {
      state.lines[p.k] = i;
      await this.save(state);
    });
    state.lines[p.k] = done;
    state.booked = [...new Set([...state.booked, ...p.ids])];
    delete state.pending;
    await this.save(state);
  }
}
