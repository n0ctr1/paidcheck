/**
 * ENS checks I2-I5 over records already read at one Sepolia block. They add to the ERC-8478
 * outcome and never change it:
 * - I2 ENSIP-25: the name links back to the registry entry the registration file names
 * - I3 ENSIP-26: the resource's origin is one of the name's agent endpoints
 * - I4 ENSIP-28: the payee is one of the name's accounts, with a valid signed consent
 * - I5 ENSIP-31: the requirement's network and asset are in the name's payment preference
 * A record that is absent means the name does not vouch (ens-unlinked); a record that is
 * present and names something else contradicts the payee (ens-mismatch).
 * A name that is not registered at the block (unregistered, expired, or a parent gone) vouches
 * for nothing, whatever its resolver still answers: ens-unlinked with every check absent.
 */
import { decodeAbiParameters, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { consentDomain, consentTypes, decodeEvmInteropAddress, ensip25Key, namehash } from "@paidcheck/ens-v2";
import { originOf, sameValue, type Identity, type PaymentRequirement } from "./erc8478.js";
import { payeeChain } from "./hedera.js";

export type EnsOutcome = "ens-verified" | "ens-unlinked" | "ens-mismatch";
export type CheckState = "pass" | "absent" | "fail";
export const AGENT_ENDPOINT_KEYS = ["agent-endpoint[web]", "agent-endpoint[mcp]", "agent-endpoint[a2a]"] as const;

/** Records of the name, read at one block. Empty string / "0x" = not set. */
export interface EnsReads {
  name: string;
  /** Chain id the name's records live on (EIP-712 domain of ENSIP-28 consents). */
  recordsChainId: number;
  block: bigint;
  texts: Record<string, string>;
  /** accounts[<chain>] for the payee's chain, raw. */
  accounts: Hex;
  /** accounts[<chain>][<payee evm>] for the payee, raw. */
  accountProof: Hex;
  paymentPreference: Hex;
  /** Registry state of the name at the block; absent = not read (treated as registered). */
  registration?: { active: boolean; owner: Address; expiry: bigint };
}

export interface EnsAnswer {
  outcome: EnsOutcome;
  name: string | null;
  /** false when the name is unregistered or expired at the block. */
  registered?: boolean;
  checks: { I2: CheckState; I3: CheckState; I4: CheckState; I5: CheckState };
}

export interface EnsInput {
  requirement: PaymentRequirement;
  resourceUrl: string;
  identity: Identity;
  /** The ENS name the registration file claims (services[name=ENS]), if any. */
  claimedName: string | undefined;
  /** The payee as an EVM address on its chain: payTo itself, or a Hedera account's EVM alias. */
  payeeEvm: Address | undefined;
  /** EVM address of a Hedera asset id ("0.0.x" -> long-zero), or the asset itself. */
  assetEvm: Address | undefined;
  now: bigint;
}

export const ensKeysFor = (identity: Identity) => [ensip25Key(identity.chainId, identity.registry, identity.agentId), ...AGENT_ENDPOINT_KEYS];

export async function checkEns(input: EnsInput, reads: EnsReads | null): Promise<EnsAnswer> {
  const absentAll = { I2: "absent", I3: "absent", I4: "absent", I5: "absent" } as const;
  if (!input.claimedName || !reads || reads.name !== input.claimedName) {
    return { outcome: "ens-unlinked", name: input.claimedName ?? null, checks: { ...absentAll } };
  }
  if (reads.registration && !reads.registration.active) {
    return { outcome: "ens-unlinked", name: reads.name, registered: false, checks: { ...absentAll } };
  }
  const key = ensip25Key(input.identity.chainId, input.identity.registry, input.identity.agentId);
  // ENSIP-25: "Any non-empty value" verifies.
  const I2: CheckState = reads.texts[key] ? "pass" : "absent";

  const origin = originOf(input.resourceUrl);
  const endpoints = AGENT_ENDPOINT_KEYS.map((k) => reads.texts[k] ?? "").filter(Boolean);
  const I3: CheckState = endpoints.length === 0 ? "absent" : endpoints.some((e) => originOf(e) === origin) ? "pass" : "fail";

  const I4 = await checkAccounts(input, reads);
  const I5 = checkPreference(input, reads);

  const checks = { I2, I3, I4, I5 };
  const states = Object.values(checks);
  const outcome: EnsOutcome = I2 !== "pass" ? "ens-unlinked"
    : states.includes("fail") ? "ens-mismatch"
    : states.every((s) => s === "pass") ? "ens-verified"
    : "ens-unlinked";
  return { outcome, name: reads.name, ...(reads.registration ? { registered: true } : {}), checks };
}

/** Hedera's native asset in x402: asset id "0.0.0" (HBAR, tinybar). */
export const isNativeAsset = (r: PaymentRequirement) => r.network.startsWith("hedera:") && r.asset === "0.0.0";

async function checkAccounts(input: EnsInput, reads: EnsReads): Promise<CheckState> {
  if (!reads.accounts || reads.accounts === "0x") return "absent";
  let accounts: Address[];
  try {
    const n = (reads.accounts.length - 2) / 64;
    accounts = decodeAbiParameters(Array.from({ length: n }, () => ({ type: "address" as const })), reads.accounts) as Address[];
  } catch {
    return "fail";
  }
  const payee = input.payeeEvm;
  if (!payee || !accounts.some((a) => sameValue(a, payee))) return "fail";
  const chain = payeeChain(input.requirement.network);
  if (chain === undefined || !reads.accountProof || reads.accountProof === "0x") return "fail";
  try {
    const [expiresAt, signature] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], reads.accountProof);
    if (expiresAt <= input.now) return "fail";
    const signer = await recoverTypedDataAddress({
      domain: consentDomain(reads.recordsChainId), types: consentTypes, primaryType: "Consent",
      message: { node: namehash(reads.name), accountChainId: chain, account: payee, expiresAt },
      signature,
    });
    return sameValue(signer, payee) ? "pass" : "fail";
  } catch {
    return "fail";
  }
}

/** ENSIP-31: concatenated ERC-7930 addresses; "Clients MUST ignore the whole record if any entry is malformed." */
export function decodePaymentPreference(hex: Hex): { chainId: bigint; token?: Address }[] | null {
  const out: { chainId: bigint; token?: Address }[] = [];
  let rest = hex.slice(2);
  try {
    while (rest.length > 0) {
      const refLen = parseInt(rest.slice(8, 10), 16);
      const addrLen = parseInt(rest.slice(10 + refLen * 2, 12 + refLen * 2), 16);
      const len = (6 + refLen + addrLen) * 2;
      const one = decodeEvmInteropAddress(`0x${rest.slice(0, len)}`);
      out.push({ chainId: one.chainId, token: one.address });
      rest = rest.slice(len);
    }
  } catch {
    return null;
  }
  return out;
}

function checkPreference(input: EnsInput, reads: EnsReads): CheckState {
  if (!reads.paymentPreference || reads.paymentPreference === "0x") return "absent";
  const prefs = decodePaymentPreference(reads.paymentPreference);
  if (!prefs) return "absent";
  const chain = payeeChain(input.requirement.network);
  if (chain === undefined) return "fail";
  // ENSIP-31: "a native asset has an empty target". On Hedera x402 the native asset (HBAR) is
  // the asset id 0.0.0.
  if (isNativeAsset(input.requirement)) return prefs.some((p) => p.chainId === chain && p.token === undefined) ? "pass" : "fail";
  const asset = input.assetEvm;
  if (!asset) return "fail";
  return prefs.some((p) => p.chainId === chain && p.token !== undefined && sameValue(p.token, asset)) ? "pass" : "fail";
}
