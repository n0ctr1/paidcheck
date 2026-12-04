import type { Address } from "viem";
import type { Hcs } from "@paidcheck/ledger";
import type { ChainIO } from "./txlog.js";
import type { JobStore } from "./store.js";

export interface MinterContext {
  sepolia: ChainIO;
  hedera: ChainIO;
  hcs: Hcs;
  topics: { ledger: string; verdicts: string };
  store: JobStore;
  mirrorUrl: string;
  /** paidcheck's Hedera account: payTo of /mint. */
  operatorAccountId: string;
  parentName: string;
  parentLabel: string;
  /** UserRegistry holding the children of parentName (read from ETHRegistry at startup). */
  userRegistry: Address;
  marginUsd: string;
  /** Payer accounts whose payments are tagged `fixture` (paidcheck's own test sellers). */
  fixturePayers: Set<string>;
  usdcTokenId: string;
}
