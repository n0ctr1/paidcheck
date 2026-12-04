import type { Address } from "viem";
import type { Hcs } from "@paidcheck/ledger";
import type { ChainIO } from "./txlog.js";
import type { JobStore } from "./store.js";
import type { Payout } from "./refund.js";

export interface MinterContext {
  sepolia: ChainIO;
  hedera: ChainIO;
  hcs: Hcs;
  topics: { ledger: string; verdicts: string };
  store: JobStore;
  mirrorUrl: string;
  /** paidcheck's Hedera account: payTo of /mint and source of refunds. */
  operatorAccountId: string;
  parentName: string;
  parentLabel: string;
  /** UserRegistry holding the children of parentName (read from ETHRegistry at startup). */
  userRegistry: Address;
  marginUsd: string;
  /** Payer accounts whose payments are tagged `fixture` (paidcheck's own test sellers). */
  fixturePayers: Set<string>;
  usdcTokenId: string;
  /** USDC transfers from the operator (refunds). */
  payout: Payout;
  /** Seconds the seller has to send setAgentWallet once the agent is theirs. */
  walletDeadlineSeconds: number;
  /** Base delay between attempts of a mint job after a transient error. */
  retryBaseMs: number;
  /** Test hook (MINT_FORCE_FAIL=mint|finalize): fail that stage terminally to exercise refunds. */
  forceFail?: string;
}
