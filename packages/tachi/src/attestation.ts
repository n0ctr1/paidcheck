/**
 * PayeeAttestation: what paidcheck signs for a payee that reads `bound`, so a contract on
 * another EVM chain (Tachi on Bitcoin signet) can refuse to pay anyone else.
 * Verified by contracts/PayeeGuard.sol; the domain has no verifyingContract, so any guard
 * on the chain accepts the same attestation.
 */
import { keccak256, recoverTypedDataAddress, stringToHex, type Hex, type LocalAccount } from "viem";

/** Tachi's EVM chain id ("TCHI"), as CHAINID returns it and EIP-712 domains use it. */
export const TACHI_CHAIN_ID = 1413695561n;

export const attestationTypes = {
  PayeeAttestation: [
    { name: "payee", type: "address" },
    { name: "resource", type: "bytes32" },
    { name: "evidence", type: "bytes32" },
    { name: "validUntil", type: "uint64" },
  ],
} as const;

export const attestationDomain = (chainId = TACHI_CHAIN_ID) => ({ name: "paidcheck", version: "1", chainId });

export interface PayeeAttestation {
  chainId: string;
  payee: Hex;
  resource: Hex;
  /** keccak256 of `evidenceJson`: the outcomes and blocks the verdict was read at. */
  evidence: Hex;
  evidenceJson: string;
  validUntil: string;
  attester: Hex;
  signature: Hex;
}

export interface AttestedReport {
  resource: string;
  payTo: string;
  network: string;
  tier: string;
  outcomes: unknown;
  identity: { ens: string | null; registry: string | null; agentId: string | null; agentWallet: string | null };
  readAt: { chain: string; block: string }[];
  checkedAt: string;
}

/** The attestation for a bound report, or null (anything but bound gets none). */
export async function attest(signer: LocalAccount, r: AttestedReport, o: { ttlSeconds?: number; chainId?: bigint; now?: number } = {}): Promise<PayeeAttestation | null> {
  const payee = r.identity.agentWallet as Hex | null;
  if (r.tier !== "bound" || !payee || !signer.signTypedData) return null;
  const evidenceJson = JSON.stringify({
    resource: r.resource, payTo: r.payTo, network: r.network, tier: r.tier, outcomes: r.outcomes,
    identity: r.identity, readAt: r.readAt, checkedAt: r.checkedAt,
  });
  const message = {
    payee,
    resource: keccak256(stringToHex(r.resource)),
    evidence: keccak256(stringToHex(evidenceJson)),
    validUntil: BigInt(Math.floor((o.now ?? Date.now()) / 1000) + (o.ttlSeconds ?? 600)),
  };
  const chainId = o.chainId ?? TACHI_CHAIN_ID;
  const signature = await signer.signTypedData({ domain: attestationDomain(chainId), types: attestationTypes, primaryType: "PayeeAttestation", message });
  return {
    chainId: chainId.toString(), payee, resource: message.resource, evidence: message.evidence, evidenceJson,
    validUntil: message.validUntil.toString(), attester: signer.address, signature,
  };
}

/** Who signed an attestation (for tests and for buyers who check before sending). */
export function attesterOf(a: PayeeAttestation): Promise<Hex> {
  return recoverTypedDataAddress({
    domain: attestationDomain(BigInt(a.chainId)), types: attestationTypes, primaryType: "PayeeAttestation",
    message: { payee: a.payee, resource: a.resource, evidence: a.evidence, validUntil: BigInt(a.validUntil) },
    signature: a.signature,
  });
}
