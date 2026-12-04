/**
 * The 18 test vectors published with ERC-8478 (pinned copy in vectors/erc-8478.json), run
 * through the pure checker with the reads the vector file describes.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAddress, type Hex } from "viem";
import { checkPayee, type Identity, type PayeeDelegation, type Reads } from "../src/index.js";

const file = JSON.parse(readFileSync(new URL("./vectors/erc-8478.json", import.meta.url), "utf8"));

interface Vector {
  name: string;
  t: number;
  requirement: { network: string; payTo: string; asset: string; resource: string };
  delegation: PayeeDelegation | null;
  registration: Reads["registration"];
  agentWalletCode: Hex;
  agentWallet?: string;
  walletEvent?: { block: number; value: Hex };
  expect: { outcome: string; delegationRule: string | null; notes: string[]; notRead?: string };
}

const identity: Identity = {
  chainId: BigInt(file.identity.chainId),
  registry: getAddress(file.identity.registry),
  agentId: BigInt(file.identity.agentId),
  caip10: `eip155:${file.identity.chainId}:${file.identity.registry}`,
};

describe("ERC-8478 test vectors", () => {
  expect(file.vectors).toHaveLength(18);
  for (const v of file.vectors as Vector[]) {
    it(v.name, async () => {
      const wallet = getAddress(v.agentWallet ?? file.agentWallet);
      const reads: Reads = {
        block: BigInt(file.block),
        owner: getAddress(file.owner),
        agentWallet: wallet,
        registration: v.registration,
        agentWalletCode: v.agentWalletCode,
        walletEvent: v.walletEvent
          ? { block: BigInt(v.walletEvent.block), value: v.walletEvent.value }
          : { block: BigInt(file.walletSetAt), value: wallet },
      };
      const answer = await checkPayee({
        requirement: {
          scheme: "exact", ...v.requirement,
          extra: { erc8004: { registry: identity.caip10, agentId: file.identity.agentId, delegation: v.delegation } },
        },
        resourceUrl: v.requirement.resource,
        identity,
        now: BigInt(v.t),
      }, reads);
      expect({ outcome: answer.outcome, delegationRule: answer.delegationRule, notes: answer.notes, notRead: answer.notRead ?? undefined })
        .toEqual({ ...v.expect, notRead: v.expect.notRead });
    });
  }
});
