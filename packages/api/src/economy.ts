/**
 * Adaptive behaviour from paidcheck's own balances. Every few minutes paidcheck reads what it
 * can spend: HBAR and USDC on its Hedera account (mirror node) and ETH on its Sepolia wallet
 * (mints are paid in Sepolia gas). The lowest of them sets the mode:
 *
 *   normal   everything runs at the base prices
 *   saving   a balance is under its saving line: the /mint margin doubles, the payee board is
 *            read every 2 h instead of 30 min, and paidcheck stops buying from sellers for the
 *            board (scripts/board-probe.ts asks economyMode first)
 *   closing  a balance is under its closing line, too low to finish a mint safely: /mint and
 *            /probe (which buys before it is paid back) refuse new work with 503; /check, which
 *            pays for itself, keeps running, and so does watch
 *
 * Each change of mode is a `note` line on the HCS ledger, with the balances behind it, so the
 * decision is public and can be checked against the mirror node and Sepolia.
 */
import { formatEther } from "viem";
import { formatUnits, submitOnce, type LedgerEntry, type SubmitIntent } from "@paidcheck/ledger";
import type { MinterContext } from "@paidcheck/minter";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type EconomyMode = "normal" | "saving" | "closing";

export interface Balances { hbar: number; usdc: number; eth: number }

export interface Thresholds {
  saving: Balances;
  closing: Balances;
}

const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

export function thresholdsFromEnv(env = process.env): Thresholds {
  return {
    saving: { hbar: num(env.ECONOMY_SAVING_HBAR, 100), usdc: num(env.ECONOMY_SAVING_USDC, 0), eth: num(env.ECONOMY_SAVING_ETH, 0.02) },
    closing: { hbar: num(env.ECONOMY_CLOSING_HBAR, 20), usdc: num(env.ECONOMY_CLOSING_USDC, 0), eth: num(env.ECONOMY_CLOSING_ETH, 0.003) },
  };
}

/** The mode for these balances, and which balances put it there. Pure. */
export function modeOf(b: Balances, t: Thresholds): { mode: EconomyMode; reason: string } {
  const under = (line: Balances) => (Object.keys(b) as (keyof Balances)[]).filter((k) => b[k] < line[k]).map((k) => `${k} ${b[k]} < ${line[k]}`);
  const closing = under(t.closing);
  if (closing.length) return { mode: "closing", reason: closing.join(", ") };
  const saving = under(t.saving);
  if (saving.length) return { mode: "saving", reason: saving.join(", ") };
  return { mode: "normal", reason: "every balance above its saving line" };
}

export async function readBalances(ctx: MinterContext): Promise<Balances> {
  const res = await fetch(`${ctx.mirrorUrl.replace(/\/$/, "")}/api/v1/accounts/${ctx.operatorAccountId}`);
  if (!res.ok) throw new Error(`mirror account HTTP ${res.status}`);
  const d = (await res.json()) as { balance: { balance: number; tokens: { token_id: string; balance: number }[] } };
  const usdc = d.balance.tokens.find((t) => t.token_id === ctx.usdcTokenId)?.balance ?? 0;
  const wei = await ctx.sepolia.pc.getBalance({ address: ctx.sepolia.wallet.account.address });
  return {
    hbar: Number(formatUnits(BigInt(d.balance.balance), 8)),
    usdc: Number(formatUnits(BigInt(usdc), 6)),
    eth: Number(formatEther(wei)),
  };
}

export interface EconomyState {
  mode: EconomyMode;
  reason: string;
  since: string;
  checkedAt?: string;
  balances?: Balances;
  /** Mode changes so far: the key of each change's ledger line. */
  changes: number;
  hcs: Record<string, SubmitIntent>;
}

export class Economy {
  state: EconomyState = { mode: "normal", reason: "not read yet", since: new Date().toISOString(), changes: 0, hcs: {} };
  private loaded = false;

  constructor(
    private readonly ctx: MinterContext,
    private readonly o: { file: string; baseMarginUsd: string; thresholds?: Thresholds; balances?: () => Promise<Balances> },
  ) {}

  get thresholds() {
    return this.o.thresholds ?? thresholdsFromEnv();
  }

  /** The /mint margin for the current mode. */
  marginUsd(mode = this.state.mode): string {
    return mode === "saving" ? (Number(this.o.baseMarginUsd) * 2).toFixed(2) : this.o.baseMarginUsd;
  }

  boardEveryMs(): number {
    return this.state.mode === "normal" ? 30 * 60_000 : 2 * 60 * 60_000;
  }

  /** Reads the balances, applies the mode, and books a change of mode once. */
  async tick(): Promise<EconomyState> {
    if (!this.loaded) {
      this.state = await readFile(this.o.file, "utf8").then((t) => JSON.parse(t) as EconomyState).catch(() => this.state);
      this.loaded = true;
    }
    const balances = await (this.o.balances ?? (() => readBalances(this.ctx)))();
    const { mode, reason } = modeOf(balances, this.thresholds);
    const now = new Date().toISOString();
    const changed = mode !== this.state.mode;
    this.state = {
      ...this.state, balances, checkedAt: now, reason,
      ...(changed ? { mode, since: now, changes: this.state.changes + 1 } : {}),
    };
    this.ctx.marginUsd = this.marginUsd();
    await this.save();
    if (this.state.changes > 0) await this.book().catch((e) => console.error(`economy: ${e instanceof Error ? e.message : String(e)}`));
    return this.state;
  }

  /** The ledger line of the latest change (retried on the next tick if HCS failed). */
  async book() {
    const k = `economy:${this.state.changes}:${this.state.mode}`;
    if (this.state.hcs[k]?.sequence) return;
    const b = this.state.balances!;
    const line: LedgerEntry = {
      v: 1, k, t: "note", tag: "operational",
      item: `economy: ${this.state.mode} (${this.state.reason}; HBAR ${b.hbar}, USDC ${b.usdc}, ETH ${b.eth}; mint margin $${this.marginUsd()})`.slice(0, 240),
      amt: "0", unit: "USD", usd: "0",
    };
    await submitOnce(this.ctx.hcs, this.ctx.topics.ledger, line, this.state.hcs[k], async (i) => {
      this.state.hcs[k] = i;
      await this.save();
    });
  }

  private async save() {
    await mkdir(dirname(this.o.file), { recursive: true });
    const tmp = `${this.o.file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2));
    await rename(tmp, this.o.file);
  }

  /** Public view for /public/state. */
  view() {
    return {
      mode: this.state.mode, reason: this.state.reason, since: this.state.since, checkedAt: this.state.checkedAt ?? null,
      balances: this.state.balances ?? null, thresholds: this.thresholds, mintMarginUsd: this.marginUsd(),
    };
  }
}

/** For scripts: the mode now, read fresh (same rule as the API). */
export async function economyMode(ctx: MinterContext, t = thresholdsFromEnv()) {
  return modeOf(await readBalances(ctx), t);
}
