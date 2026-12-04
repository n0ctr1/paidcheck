/**
 * Outcomes -> tier, the one word a buying agent's SDK acts on. paidcheck's /check report
 * (ERC-8481 style) carries the outcomes; the tier is a convenience that the SDK recomputes
 * with this same function. "No fresh data, no green light."
 *
 *   bound     the payee is the agent's (verified-wallet, verified-delegation, or the Hedera
 *             profile's verified-alias) and ENS does not contradict it -> sign
 *   mismatch  the payee contradicts the identity -> never sign
 *   unbound   no identity to check against, or it does not vouch for this payee -> buyer policy
 *   not-read  a read failed or the verdict is stale -> never counts as checked
 */
import type { Outcome } from "./erc8478.js";
import type { EnsOutcome } from "./ens.js";
import type { HederaOutcome } from "./hedera.js";

export type Tier = "bound" | "unbound" | "mismatch" | "not-read";

export interface Outcomes {
  erc8478: Outcome;
  hedera: HederaOutcome;
  ens: EnsOutcome | "not-read";
}

export function tierOf(o: Outcomes, fresh = true): Tier {
  if (!fresh || o.erc8478 === "not-read" || o.ens === "not-read") return "not-read";
  if (o.erc8478 === "mismatch" && o.hedera === "not-read") return "not-read";
  const payeeVerified = o.erc8478 === "verified-wallet" || o.erc8478 === "verified-delegation"
    || (o.erc8478 === "mismatch" && o.hedera === "verified-alias");
  if (o.erc8478 === "invalid-delegation" || o.ens === "ens-mismatch") return "mismatch";
  if (o.erc8478 === "mismatch" && !payeeVerified) return "mismatch";
  return payeeVerified ? "bound" : "unbound";
}
