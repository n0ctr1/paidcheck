import type { Address, Hex } from "viem";
import type { Quote } from "@paidcheck/economy";
import type { SubmitIntent } from "@paidcheck/ledger";

/** What the seller sends to /mint/prepare. Produced by bindkit on the seller's machine. */
export interface MintInput {
  label: string;
  seller: {
    /** Hedera account id, 0.0.x: the payTo of the seller's x402 endpoint. */
    accountId: string;
    /** EVM alias of that account (ECDSA): owner of the name and the agent, agent wallet. */
    evm: Address;
  };
  /** ENSIP-26 agent-context. */
  agentContext: string;
  /** Seller's x402 endpoint: agent-endpoint[web] and services[web] of the registration file. */
  endpoint: string;
  /** ENSIP-28 consent by the seller wallet for accounts[296] on <label>.<parent>. */
  consent: { expiresAt: string; signature: Hex };
}

export type TxStatus = "sent" | "mined";

export interface TxRecord {
  chain: "sepolia" | "hedera";
  hash: Hex;
  raw: Hex;
  status: TxStatus;
  gasUsed?: string;
  effectiveGasPrice?: string;
  block?: string;
  /** Value transferred (wei / weibar), for funding lines. */
  value?: string;
}

export type JobStatus = "preparing" | "prepared" | "finalizing" | "finalized" | "settled" | "failed";

export interface PaymentState {
  state: "settling" | "settled" | "failed";
  /** Hedera transaction id of the payment, decoded from the signed payload before settle. */
  txId: string;
  payer: string;
  amountAtomic: string;
  settledTx?: string;
  at: string;
}

export interface MintJob {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: JobStatus;
  error?: string;
  input: MintInput;
  name: string;
  agentId?: string;
  resolver?: Address;
  txs: Record<string, TxRecord>;
  hcs: Record<string, SubmitIntent>;
  quote?: Quote;
  verdict?: { topicId: string; sequence: string; checks: Record<string, boolean> };
  payment?: PaymentState;
}
