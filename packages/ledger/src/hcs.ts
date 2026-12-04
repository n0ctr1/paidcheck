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
  consensusAt: string;
  txId: string;
  /** Network fee paid for the submission, in tinybar. */
  feeTinybar: bigint;
}

export interface FoundMessage {
  sequence: string;
  consensusAt: string;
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
    const receipt = await resp.getReceipt(this.client);
    const record = await resp.getRecord(this.client);
    return {
      topicId,
      sequence: receipt.topicSequenceNumber!.toString(),
      consensusAt: record.consensusTimestamp.toDate().toISOString(),
      txId: resp.transactionId.toString(),
      feeTinybar: BigInt(record.transactionFee.toTinybars().toString()),
    };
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
  txId?: string;
  feeTinybar?: string;
}

/**
 * Reconcile-before-retry: writes `m` at most once per idempotency key.
 * The mirror node is always checked for the key before writing. If an earlier attempt was
 * persisted (`intent`), polling continues for MIRROR_GRACE_MS after it, so mirror lag cannot
 * cause a second copy. The new intent is persisted (via `persist`) before submitting.
 */
export async function submitOnce(
  hcs: Hcs,
  topicId: string,
  m: HcsMessage,
  intent: SubmitIntent | undefined,
  persist: (i: SubmitIntent) => Promise<void>,
): Promise<SubmitIntent & { sequence: string }> {
  if (intent?.sequence) return intent as SubmitIntent & { sequence: string };
  for (;;) {
    const found = await hcs.findByKey(topicId, m.k);
    if (found) {
      const done = { ...(intent ?? { at: Date.now() }), sequence: found.sequence, consensusAt: found.consensusAt };
      await persist(done);
      return done;
    }
    if (!intent || Date.now() - intent.at > MIRROR_GRACE_MS) break;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  const next: SubmitIntent = { at: Date.now() };
  await persist(next);
  const s = await hcs.submit(topicId, m);
  const done = { ...next, sequence: s.sequence, consensusAt: s.consensusAt, txId: s.txId, feeTinybar: s.feeTinybar.toString() };
  await persist(done);
  return done;
}
