/**
 * Issuing an ERC-8478 payee delegation (section 3): the agent wallet signs, with EIP-712,
 * that `payTo` on `network` may receive payments for the agent.
 *
 * "`walletSetAt` is the block number of the event that set the signing wallet as the agent
 * wallet": a delegation can only be signed after setAgentWallet is mined, and "Rotating the
 * agent wallet revokes every delegation it signed".
 * Window: "`validUntil - validAfter` is at most 7,776,000 seconds (90 days)"; "A seller
 * SHOULD keep delegations short-lived", so paidcheck issues 30 days by default.
 * "SHOULD NOT use `"*"` for `asset` or `origin` when it can name them": both are named.
 */
import { bytesToHex, getAddress, type LocalAccount } from "viem";
import { delegationDomain, delegationTypes, typedDelegation, type Identity, type PayeeDelegation, type PayeeDelegationMessage } from "./erc8478.js";

export const MAX_WINDOW_SECONDS_8478 = 7_776_000n;
export const DEFAULT_DELEGATION_SECONDS = 30n * 86_400n;
/** Tolerance for clocks behind ours: validAfter is set this far in the past. */
const SKEW_SECONDS = 300n;

export interface DelegationParams {
  identity: Identity;
  agentWallet: string;
  walletSetAt: bigint;
  network: string;
  payTo: string;
  asset: string;
  /** The endpoint the payee serves; reduced to https://host[:port]. */
  endpoint: string;
  now: bigint;
  seconds?: bigint;
  nonce?: `0x${string}`;
}

export function delegationMessage(p: DelegationParams): PayeeDelegationMessage {
  const seconds = p.seconds ?? DEFAULT_DELEGATION_SECONDS;
  if (seconds <= SKEW_SECONDS || seconds + SKEW_SECONDS > MAX_WINDOW_SECONDS_8478) throw new Error(`delegation window must be under 90 days`);
  const nonce = p.nonce ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  return {
    chainId: p.identity.chainId.toString(),
    registry: getAddress(p.identity.registry),
    agentId: p.identity.agentId.toString(),
    agentWallet: getAddress(p.agentWallet),
    walletSetAt: p.walletSetAt.toString(),
    network: p.network,
    payTo: p.payTo,
    asset: p.asset,
    origin: new URL(p.endpoint).origin,
    validAfter: (p.now - SKEW_SECONDS).toString(),
    validUntil: (p.now + seconds).toString(),
    nonce,
  };
}

/** Signs locally with the agent wallet; the key never leaves the caller. */
export async function signDelegation(wallet: LocalAccount, identity: Identity, message: PayeeDelegationMessage): Promise<PayeeDelegation> {
  if (getAddress(message.agentWallet) !== wallet.address) throw new Error("only the agent wallet can sign its delegation");
  const signature = await wallet.signTypedData({
    domain: delegationDomain(identity), types: delegationTypes, primaryType: "PayeeDelegation", message: typedDelegation(message),
  });
  return { message, signature };
}
