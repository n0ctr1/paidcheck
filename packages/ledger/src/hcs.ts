import {
  AccountId,
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from "@hiero-ledger/sdk";
import { withRetry } from "@paidcheck/hedera";
import { encodeMessage, type HcsMessage } from "./entries.js";

export interface Submitted {
  topicId: string;
  sequence: string;
  txId: string;
  consensusAt?: string;
  /** Network fee, when known. Not read at submit time: see Hcs.submit. */
  feeTinybar?: bigint;
}

export interface FoundMessage {
  sequence: string;
  consensusAt: string;
  /** Mirror node consensus timestamp, "<seconds>.<nanos>": identifies the transaction. */
  consensusTimestamp?: string;
  message: HcsMessage;
}

/**
 * HCS access for the operator. Writes go through the SDK; reads and reconciliation go
 * through the mirror node (GET /api/v1/topics/{id}/messages).
 */
export class Hcs {
  readonly client: Client;
  private readonly key: PrivateKey;

  constructor(readonly operatorId: string, operatorKeyHex: string, readonly mirrorUrl: string) {
    this.key = PrivateKey.fromStringECDSA(operatorKeyHex.replace(/^0x/, ""));
    this.client = Client.forTestnet().setOperator(AccountId.fromString(operatorId), this.key);
  }

  close() {
    this.client.close();
  }

  async createTopic(memo: string): Promise<string> {
    const tx = await new TopicCreateTransaction()
      .setTopicMemo(memo)
      .setSubmitKey(this.key.publicKey)
      .setAdminKey(this.key.publicKey)
      .execute(this.client);
    const receipt = await tx.getReceipt(this.client);
    if (!receipt.topicId) throw new Error("no topic id in receipt");
    return receipt.topicId.toString();
  }

  async submit(topicId: string, m: HcsMessage): Promise<Submitted> {
    const resp = await new TopicMessageSubmitTransaction()
      .setTopicId(topicId)
      .setMessage(encodeMessage(m))
      .execute(this.client);
    // Receipt only: a record query is itself paid (about 0.002 HBAR on testnet, measured on
    // the mirror node) and would be a cost no ledger line could see. The fee is read later,
    // free, from the mirror node (feeOf).
    const receipt = await resp.getReceipt(this.client);
    return { topicId, sequence: receipt.topicSequenceNumber!.toString(), txId: resp.transactionId.toString() };
  }

  /**
   * Fee charged for one transaction, from the mirror node: by transaction id ("0.0.x@s.n") or
   * consensus timestamp ("s.n"). null while the mirror node does not show it yet.
   */
  async feeOf(ref: { txId?: string; consensusTimestamp?: string }): Promise<bigint | null> {
    const base = this.mirrorUrl.replace(/\/$/, "");
    let url: string;
    if (ref.txId) {
      const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(ref.txId);
      if (!m) return null;
      url = `${base}/api/v1/transactions/${m[1]}-${m[2]}-${m[3]}`;
    } else if (ref.consensusTimestamp) {
      url = `${base}/api/v1/transactions?timestamp=${ref.consensusTimestamp}`;
    } else return null;
    const res = await fetch(url);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`mirror transaction HTTP ${res.status}`);
    const d = (await res.json()) as { transactions?: { charged_tx_fee: number; result: string; scheduled?: boolean }[] };
    const tx = d.transactions?.find((t) => !t.scheduled) ?? d.transactions?.[0];
    return tx ? BigInt(tx.charged_tx_fee) : null;
  }

  /** Scans the topic newest-first for a message with idempotency key `k`. */
  async findByKey(topicId: string, k: string, maxPages = 20): Promise<FoundMessage | null> {
    let url: string | null = `${this.mirrorUrl.replace(/\/$/, "")}/api/v1/topics/${topicId}/messages?order=desc&limit=100`;
    for (let page = 0; url && page < maxPages; page++) {
      const d = await withRetry(async () => {
        const res = await fetch(url!);
        if (res.status === 404) return { messages: [], links: { next: null } };
        if (!res.ok) throw new Error(`mirror topic messages HTTP ${res.status}`);
        return (await res.json()) as {
          messages: { sequence_number: number; consensus_timestamp: string; message: string }[];
          links: { next: string | null };
        };
      }, { what: `topic ${topicId} messages` });
      for (const m of d.messages) {
        let parsed: HcsMessage | null = null;
        try {
          parsed = JSON.parse(Buffer.from(m.message, "base64").toString("utf8"));
        } catch {
          continue;
        }
        if (parsed?.k === k) {
          return {
            sequence: String(m.sequence_number),
            consensusAt: new Date(Number(m.consensus_timestamp.split(".")[0]) * 1000).toISOString(),
            consensusTimestamp: m.consensus_timestamp,
            message: parsed,
          };
        }
      }
      url = d.links.next ? `${this.mirrorUrl.replace(/\/$/, "")}${d.links.next}` : null;
    }
    return null;
  }
}

/** How long a submission may take to appear on the mirror node before it counts as lost. */
export const MIRROR_GRACE_MS = 30_000;

export interface SubmitIntent {
  /** When the submission was attempted (ms since epoch); persisted before submitting. */
  at: number;
  sequence?: string;
  consensusAt?: string;
  /** Mirror consensus timestamp, when the message was found there instead of submitted. */
  consensusTimestamp?: string;
  txId?: string;
  feeTinybar?: string;
}

/**
 * Reconcile-before-retry: writes `m` at most once per idempotency key.
 * The mirror node is always checked for the key before writing. If an earlier attempt was
 * persisted (`intent`), polling continues for MIRROR_GRACE_MS after it, so mirror lag cannot
 * cause a second copy. The new intent is persisted (via `persist`) before submitting.
 */
type Done = SubmitIntent & { sequence: string };
const guards = new WeakMap<object, { inflight: Map<string, Promise<Done>>; recent: Map<string, { done: Done; at: number }> }>();
const RECENT_MS = 30 * 60_000;

/**
 * In-process guard on top of the mirror check: a second writer of the same key (another copy
 * of the record, e.g. the request path and the sweep) waits for the first and reuses its
 * result instead of submitting before the mirror node shows the first copy.
 */
export async function submitOnce(
  hcs: Hcs,
  topicId: string,
  m: HcsMessage,
  intent: SubmitIntent | undefined,
  persist: (i: SubmitIntent) => Promise<void>,
): Promise<Done> {
  if (intent?.sequence) return intent as Done;
  const key = `${topicId}:${m.k}`;
  let g = guards.get(hcs);
  if (!g) guards.set(hcs, (g = { inflight: new Map(), recent: new Map() }));
  const { inflight, recent } = g;
  const known = recent.get(key);
  if (known && Date.now() - known.at < RECENT_MS) {
    await persist(known.done);
    return known.done;
  }
  const running = inflight.get(key);
  if (running) {
    const done = await running;
    await persist(done);
    return done;
  }
  const p = lockedSubmit(topicId, m, () => submitOnceUnguarded(hcs, topicId, m, intent, persist)).then(async (done) => {
    await persist(done);
    return done;
  });
  inflight.set(key, p);
  try {
    const done = await p;
    recent.set(key, { done, at: Date.now() });
    for (const [k, v] of recent) if (Date.now() - v.at > RECENT_MS) recent.delete(k);
    return done;
  } finally {
    inflight.delete(key);
  }
}

/**
 * Cross-process guard: the API and the operator's scripts share one data directory, and both
 * may write the same line (a script's purchase, picked up by the API's sweep). Within the
 * mirror node's lag neither sees the other's message, so the first writer takes a lock file
 * per key (O_EXCL create) and records the result in it; the other waits and reuses it.
 * Off unless setHcsLockDir was called (tests run without it).
 */
let lockDir: string | undefined;
export function setHcsLockDir(dir: string | undefined) {
  lockDir = dir;
}
const LOCK_STALE_MS = 120_000;

async function lockedSubmit(topicId: string, m: HcsMessage, run: () => Promise<Done>): Promise<Done> {
  if (!lockDir) return run();
  const { mkdir, open, readFile, stat, unlink, writeFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  await mkdir(lockDir, { recursive: true });
  const file = `${lockDir}/${createHash("sha256").update(`${topicId}:${m.k}`).digest("hex").slice(0, 32)}.json`;
  for (;;) {
    try {
      const h = await open(file, "wx");
      await h.close();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const held = await readFile(file, "utf8").then((t) => (t ? (JSON.parse(t) as Done) : null)).catch(() => null);
      if (held?.sequence) return held;
      const age = await stat(file).then((st) => Date.now() - st.mtimeMs).catch(() => 0);
      if (age > LOCK_STALE_MS) await unlink(file).catch(() => {});
      else await new Promise((r) => setTimeout(r, 2_000));
      continue;
    }
    try {
      const done = await run();
      await writeFile(file, JSON.stringify(done));
      return done;
    } catch (e) {
      await unlink(file).catch(() => {});
      throw e;
    }
  }
}

async function submitOnceUnguarded(
  hcs: Hcs,
  topicId: string,
  m: HcsMessage,
  intent: SubmitIntent | undefined,
  persist: (i: SubmitIntent) => Promise<void>,
): Promise<Done> {
  for (;;) {
    const found = await hcs.findByKey(topicId, m.k);
    if (found) {
      const done = { ...(intent ?? { at: Date.now() }), sequence: found.sequence, consensusAt: found.consensusAt, consensusTimestamp: found.consensusTimestamp };
      await persist(done);
      return done;
    }
    if (!intent || Date.now() - intent.at > MIRROR_GRACE_MS) break;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  const next: SubmitIntent = { at: Date.now() };
  await persist(next);
  const s = await hcs.submit(topicId, m);
  const done = { ...next, sequence: s.sequence, consensusAt: s.consensusAt, txId: s.txId, feeTinybar: s.feeTinybar?.toString() };
  await persist(done);
  return done;
}
