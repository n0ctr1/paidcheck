import { concat, type Address, type Hex } from "viem";
import { encodeEvmInteropAddress } from "./erc7930.js";

/**
 * ENSIP-31: Payment Preferences (https://docs.ens.domains/ensip/31, draft).
 * ENSIP-24 data record "payment-preference" = E1 || E2 || ... (ERC-7930 interoperable
 * addresses, version 1, concatenated with no delimiter). A token is an interoperable address
 * whose target is the token contract; a native asset has an empty target. Clients MUST
 * ignore the whole record if any entry is malformed.
 */
export const PAYMENT_PREFERENCE_KEY = "payment-preference";

export interface PaymentPreference {
  chainId: number | bigint;
  /** Token contract; omit for the chain's native asset. */
  token?: Address;
}

export const encodePaymentPreference = (prefs: PaymentPreference[]): Hex =>
  prefs.length === 0 ? "0x" : concat(prefs.map((p) => encodeEvmInteropAddress(p.chainId, p.token)));
