/**
 * ERC-8478 "x402 Payee Verification for ERC-8004 Agents" (Draft, 2026-10-30), as a pure
 * function over facts already read at one block B of the registry's chain. No network access:
 * the readers package does the reads; this file only applies the rules, in the order the
 * standard fixes ("Fixing the order makes two checkers return the same outcome for the same
 * input"). Section numbers below refer to the standard.
 */
import { getAddress, isAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";

export type Outcome =
  | "verified-wallet"
  | "verified-delegation"
  | "mismatch"
  | "invalid-delegation"
  | "endpoint-unlisted"
  | "owner-only"
  | "no-agent-wallet"
  | "no-identity"
  | "not-read";

/** Section 3, in evaluation order. */
export const DELEGATION_RULES = [
  "identity",
  "agent-wallet",
  "wallet-set-at",
  "window",
  "network",
  "pay-to",
  "asset",
  "origin",
  "not-declared",
  "signature",
] as const;
export type DelegationRule = (typeof DELEGATION_RULES)[number];
export type NotRead = "registry" | "registration-file" | "code" | "wallet-event" | "signature";
export type Note = "payee-not-declared" | "payment-differs";

/** "validUntil - validAfter is at most 7,776,000 seconds (90 days)" */
export const MAX_WINDOW_SECONDS = 7_776_000n;

/** One entry of the 402 answer's accepts list; only the members the standard relies on. */
export interface PaymentRequirement {
  scheme?: string;
  network: string;
  asset: string;
  amount?: string;
  payTo: string;
  extra?: { erc8004?: Erc8004Extra | null; [k: string]: unknown } | null;
}

export interface PayeeDelegationMessage {
  chainId: string;
  registry: string;
  agentId: string;
  agentWallet: string;
  walletSetAt: string;
  network: string;
  payTo: string;
  asset: string;
  origin: string;
  validAfter: string;
  validUntil: string;
  nonce: string;
}

export interface PayeeDelegation {
  message: PayeeDelegationMessage;
  signature: Hex;
}

/** Section 1: extra.erc8004. */
export interface Erc8004Extra {
  /** CAIP-10, e.g. "eip155:4663:0x8004...". */
  registry: string;
  agentId: string;
  delegation: PayeeDelegation | null;
}

export interface Identity {
  chainId: bigint;
  registry: Address;
  agentId: bigint;
  /** As named, for the answer. */
  caip10: string;
}

export interface Payee {
  network: string;
  payTo: string;
  delegation?: PayeeDelegation;
}

/** What the readers found at B. `undefined` for a member means the read failed. */
export interface Reads {
  /** Block number of B. */
  block: bigint;
  /** ownerOf(agentId) at B; null when the token does not exist. */
  owner: Address | null | undefined;
  agentWallet: Address | undefined;
  /** The registration file agentURI resolved to, fetched at check time. */
  registration: { services?: { name?: string; endpoint?: string; payees?: Payee[] }[] } | undefined;
  /** eth_getCode(agentWallet) at B on the registry's chain. */
  agentWalletCode: Hex | undefined;
  /**
   * Latest MetadataSet(agentId, "agentWallet") at or before B: null when there is none,
   * undefined when the logs could not be read.
   */
  walletEvent: { block: bigint; value: Hex } | null | undefined;
  /** ERC-1271 isValidSignature at B, for an agent wallet with contract code. */
  isValidSignature?: (digestOf: PayeeDelegation) => Promise<boolean | undefined>;
}

export interface CheckInput {
  requirement: PaymentRequirement;
  /** resource.url of the 402 answer, or the URL the payer requested when it has none. */
  resourceUrl: string;
  /** The identity named in extra.erc8004 or known to the payer; null when none. */
  identity: Identity | null;
  /** Checker time, unix seconds. */
  now: bigint;
}

/** Section 4: the minimum answer members. */
export interface Erc8478Answer {
  outcome: Outcome;
  registry: string | null;
  agentId: string | null;
  block: string | null;
  agentWallet: string | null;
  network: string;
  payTo: string;
  delegationRule: DelegationRule | null;
  notRead: NotRead | null;
  notes: Note[];
}

const ZERO = "0x0000000000000000000000000000000000000000";
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** "Addresses in 0x hex are compared case-insensitively. Other values are compared as exact strings." */
export function sameValue(a: string, b: string): boolean {
  return HEX_ADDRESS.test(a) && HEX_ADDRESS.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * "Contract code: ... unless it is empty or exactly the 23-byte EIP-7702 delegation indicator
 * (0xef0100 followed by a 20-byte address). Any other code ... is contract code."
 */
export function hasContractCode(code: Hex): boolean {
  const c = code.toLowerCase();
  if (c === "0x") return false;
  return !(c.length === 2 + 46 && c.startsWith("0xef0100"));
}

/** "scheme, host and port"; host case-insensitive on the ASCII (punycode) form, which URL gives. */
export function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (!u.host) return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/** Section 1: the identity named in extra.erc8004, or null when none (or malformed). */
export function identityFromRequirement(req: PaymentRequirement): Identity | null {
  const e = req.extra?.erc8004;
  if (!e || typeof e.registry !== "string" || typeof e.agentId !== "string") return null;
  const m = /^eip155:(\d+):(0x[0-9a-fA-F]{40})$/.exec(e.registry);
  if (!m || !/^\d+$/.test(e.agentId)) return null;
  return { chainId: BigInt(m[1]!), registry: getAddress(m[2]!), agentId: BigInt(e.agentId), caip10: e.registry };
}

export function delegationFromRequirement(req: PaymentRequirement): PayeeDelegation | null {
  const d = req.extra?.erc8004?.delegation;
  return d && typeof d === "object" && d.message && typeof d.signature === "string" ? d : null;
}

/**
 * metadataValue "as an address when it is 20 bytes (the address itself) or 32 bytes (the
 * address left-padded with zeros ...); empty bytes and the zero address mean no agent wallet."
 * Returns undefined when it cannot be decoded.
 */
export function decodeWalletValue(value: Hex): Address | undefined {
  const h = value.toLowerCase().slice(2);
  if (h.length === 0) return ZERO;
  if (h.length === 40) return getAddress(`0x${h}`);
  if (h.length === 64 && /^0{24}/.test(h)) return getAddress(`0x${h.slice(24)}`);
  return undefined;
}

export const delegationDomain = (identity: Identity) => ({
  name: "x402 Payee Delegation",
  version: "2",
  chainId: identity.chainId,
  verifyingContract: identity.registry,
}) as const;

export const delegationTypes = {
  PayeeDelegation: [
    { name: "chainId", type: "uint256" },
    { name: "registry", type: "address" },
    { name: "agentId", type: "uint256" },
    { name: "agentWallet", type: "address" },
    { name: "walletSetAt", type: "uint64" },
    { name: "network", type: "string" },
    { name: "payTo", type: "string" },
    { name: "asset", type: "string" },
    { name: "origin", type: "string" },
    { name: "validAfter", type: "uint64" },
    { name: "validUntil", type: "uint64" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** The typed message as viem expects it (integers as bigint). */
export function typedDelegation(m: PayeeDelegationMessage) {
  return {
    chainId: BigInt(m.chainId),
    registry: getAddress(m.registry),
    agentId: BigInt(m.agentId),
    agentWallet: getAddress(m.agentWallet),
    walletSetAt: BigInt(m.walletSetAt),
    network: m.network,
    payTo: m.payTo,
    asset: m.asset,
    origin: m.origin,
    validAfter: BigInt(m.validAfter),
    validUntil: BigInt(m.validUntil),
    nonce: m.nonce as Hex,
  };
}

function payeesOf(reads: Reads): { lists: Payee[][] } {
  const lists = (reads.registration?.services ?? []).flatMap((s) => (Array.isArray(s.payees) ? [s.payees] : []));
  return { lists };
}

/** Section 6: "appear together in one entry of payees". */
function declared(reads: Reads, network: string, payTo: string): boolean {
  return payeesOf(reads).lists.some((l) => l.some((p) => p.network === network && sameValue(p.payTo, payTo)));
}

/** Section 2, condition 1. */
function endpointListed(reads: Reads, origin: string): boolean {
  return (reads.registration?.services ?? []).some((s) => typeof s.endpoint === "string" && originOf(s.endpoint) === origin);
}

type RuleResult = { ok: true } | { ok: false; rule: DelegationRule } | { notRead: NotRead };

/** Section 3: the first rule that fails, or a read that could not be made. */
export async function evaluateDelegation(
  d: PayeeDelegation, input: CheckInput, identity: Identity, reads: Reads, agentWallet: Address,
): Promise<RuleResult> {
  const m = d.message;
  const req = input.requirement;
  const isUint = (s: string) => typeof s === "string" && /^\d+$/.test(s);
  if (![m.chainId, m.agentId, m.walletSetAt, m.validAfter, m.validUntil].every(isUint)) return { ok: false, rule: "identity" };

  // identity
  if (BigInt(m.chainId) !== identity.chainId || !isAddress(m.registry, { strict: false })
    || !sameValue(m.registry, identity.registry) || BigInt(m.agentId) !== identity.agentId) {
    return { ok: false, rule: "identity" };
  }
  // agent-wallet
  if (!sameValue(m.agentWallet, agentWallet)) return { ok: false, rule: "agent-wallet" };
  // wallet-set-at
  if (!reads.walletEvent) return { notRead: "wallet-event" };
  const evWallet = decodeWalletValue(reads.walletEvent.value);
  if (!evWallet || !sameValue(evWallet, agentWallet)) return { notRead: "wallet-event" };
  if (reads.walletEvent.block !== BigInt(m.walletSetAt)) return { ok: false, rule: "wallet-set-at" };
  // window
  const after = BigInt(m.validAfter);
  const until = BigInt(m.validUntil);
  if (!(after < until) || until - after > MAX_WINDOW_SECONDS || !(after <= input.now && input.now < until)) {
    return { ok: false, rule: "window" };
  }
  // network
  if (m.network !== req.network) return { ok: false, rule: "network" };
  // pay-to
  if (!sameValue(m.payTo, req.payTo)) return { ok: false, rule: "pay-to" };
  // asset: "*" waives only this rule
  if (m.asset !== "*" && !sameValue(m.asset, req.asset)) return { ok: false, rule: "asset" };
  // origin
  if (m.origin !== "*" && originOf(m.origin) !== originOf(input.resourceUrl)) return { ok: false, rule: "origin" };
  // not-declared
  if (!declared(reads, req.network, req.payTo)) return { ok: false, rule: "not-declared" };
  // signature
  if (reads.agentWalletCode === undefined) return { notRead: "code" };
  if (hasContractCode(reads.agentWalletCode)) {
    const valid = reads.isValidSignature ? await reads.isValidSignature(d).catch(() => undefined) : undefined;
    if (valid === undefined) return { notRead: "signature" };
    return valid ? { ok: true } : { ok: false, rule: "signature" };
  }
  try {
    const signer = await recoverTypedDataAddress({
      domain: delegationDomain(identity), types: delegationTypes, primaryType: "PayeeDelegation",
      message: typedDelegation(m), signature: d.signature,
    });
    return sameValue(signer, agentWallet) ? { ok: true } : { ok: false, rule: "signature" };
  } catch {
    return { ok: false, rule: "signature" };
  }
}

/** Section 4: one payment requirement against one identity at block B. */
export async function checkPayee(input: CheckInput, reads: Reads | null): Promise<Erc8478Answer> {
  const { requirement: req, identity } = input;
  const answer = (outcome: Outcome, more: Partial<Erc8478Answer> = {}): Erc8478Answer => ({
    outcome,
    registry: identity?.caip10 ?? null,
    agentId: identity ? identity.agentId.toString() : null,
    block: reads ? reads.block.toString() : null,
    agentWallet: reads?.agentWallet ?? null,
    network: req.network,
    payTo: req.payTo,
    delegationRule: null,
    notRead: null,
    notes: notes(),
    ...more,
  });
  // "a checker that reads a payees list, including an empty one, and finds the requirement's
  // network and payTo absent from it SHOULD add payee-not-declared"
  const notes = (): Note[] =>
    reads?.registration && payeesOf(reads).lists.length > 0 && !declared(reads, req.network, req.payTo) ? ["payee-not-declared"] : [];

  // 1. no identity named or known, or agentId does not exist at B
  if (!identity) return answer("no-identity", { block: null, agentWallet: null });
  if (!reads || reads.owner === undefined) return answer("not-read", { notRead: "registry", agentWallet: null });
  if (reads.owner === null) return answer("no-identity");
  if (reads.agentWallet === undefined) return answer("not-read", { notRead: "registry" });

  // 2. endpoint condition
  if (!reads.registration) return answer("not-read", { notRead: "registration-file" });
  const origin = originOf(input.resourceUrl);
  if (!origin || !endpointListed(reads, origin)) return answer("endpoint-unlisted");

  const wallet = reads.agentWallet;
  const registryChain = `eip155:${identity.chainId}`;

  // 3. rule 2(a)
  if (!sameValue(wallet, ZERO) && sameValue(req.payTo, wallet)) {
    if (req.network === registryChain) return answer("verified-wallet");
    if (req.network.startsWith("eip155:")) {
      if (reads.agentWalletCode === undefined) return answer("not-read", { notRead: "code" });
      if (!hasContractCode(reads.agentWalletCode)) return answer("verified-wallet");
    }
  }

  // 4. no agent wallet: a delegation, if present, is not evaluated
  if (sameValue(wallet, ZERO)) {
    return answer(sameValue(req.payTo, reads.owner) && req.network === registryChain ? "owner-only" : "no-agent-wallet");
  }

  // 5. delegation
  const d = delegationFromRequirement(req);
  if (d) {
    const r = await evaluateDelegation(d, input, identity, reads, wallet);
    if ("notRead" in r) return answer("not-read", { notRead: r.notRead });
    return r.ok ? answer("verified-delegation") : answer("invalid-delegation", { delegationRule: r.rule });
  }

  // 6.
  return answer("mismatch");
}

/** Section 5: compare an already signed payment with the requirement. */
export function signedPaymentDiffers(req: PaymentRequirement, signed: { to: string; value: bigint }): boolean {
  return !sameValue(signed.to, req.payTo) || (req.amount !== undefined && signed.value > BigInt(req.amount));
}
