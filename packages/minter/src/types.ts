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
  /**
   * Hedera assets the seller is paid in (ENSIP-31 payment-preference): "0.0.0" = HBAR, or HTS
   * token ids. Absent = USDC only (mints before this field).
   */
  assets?: string[];
  /** Optional MCP server URL: agent-endpoint[mcp] (ENSIP-26) and services[MCP] of the registration file. */
  mcp?: string;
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

/**
 * quote -> pay -> settle -> mint -> (refund on terminal failure)
 * - quoted: free quote, nothing on chain, nothing paid
 * - paid: payment settled and on the ledger; the mint job has not started
 * - minting: on-chain steps (agent, resolver + records, subname, funding, agent transfer)
 * - awaiting_wallet: the agent is the seller's; waiting for the seller's own setAgentWallet
 * - finalizing: binding check, HCS verdict, seller roles + paidcheck:bound
 * - done: bound
 * - refunding / refunded: terminal failure on paidcheck's side; full refund to the payer
 * - expired: the seller never sent setAgentWallet (their step); no refund
 * - abandoned: unpaid job of the pre-payment flow, kept as a test artifact
 */
export type JobStatus =
  | "quoted"
  | "paid"
  | "minting"
  | "awaiting_wallet"
  | "finalizing"
  | "done"
  | "refunding"
  | "refunded"
  | "expired"
  | "abandoned";

/** Statuses of the old prepare-before-payment flow, found in older job files. */
export type LegacyJobStatus = "preparing" | "prepared" | "finalized" | "settled" | "failed";

export interface PaymentState {
  state: "settling" | "settled" | "failed";
  /** Hedera transaction id of the payment, decoded from the signed payload before settle. */
  txId: string;
  /**
   * Account the USDC is debited from. First read from the signed transfer in the payment
   * payload; `payerConfirmed` once the mirror node shows the settled transfer, and only a
   * confirmed payer is written to the ledger or refunded.
   */
  payer: string;
  payerConfirmed?: boolean;
  amountAtomic: string;
  settledTx?: string;
  at: string;
}

export interface RefundState {
  state: "sent" | "done";
  /** Hedera transaction id; the signed bytes are kept so a resend is the same transaction. */
  txId: string;
  bytes: string;
  amountAtomic: string;
  to: string;
  at: string;
}

export interface JobFailure {
  step: string;
  error: string;
  terminal: boolean;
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
  /** Failed attempts of the mint job after payment (transient errors). */
  attempts?: number;
  failures?: JobFailure[];
  awaitingSince?: string;
  refund?: RefundState;
  /**
   * ERC-8478 payee delegation signed by the seller's agent wallet after setAgentWallet and
   * checked by paidcheck (strict outcome verified-delegation) before it is kept. The seller
   * serves it in extra.erc8004.delegation of its 402 answers.
   */
  delegation?: KeptDelegation;
  /** Every kept delegation by asset ("0.0.0" = HBAR): ERC-8478 binds one asset per delegation. */
  delegations?: Record<string, KeptDelegation>;
}

export interface KeptDelegation {
  value: { message: Record<string, string>; signature: `0x${string}` };
  validUntil: string;
  checkedAt: string;
  /** "<caip2>@<block>" reads the check was made at. */
  readAt: string[];
}
