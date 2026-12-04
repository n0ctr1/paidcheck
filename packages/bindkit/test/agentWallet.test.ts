import { describe, expect, it } from "vitest";
import { recoverTypedDataAddress } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { agentWalletSetTypes } from "@paidcheck/erc8004";
import { agentWalletDeadline, signAgentWallet } from "../src/agentWallet.js";

describe("signAgentWallet", () => {
  it("produces a signature that recovers to the new wallet", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    const domain = {
      name: "ERC8004IdentityRegistry",
      version: "1",
      chainId: 296,
      verifyingContract: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
    } as const;
    const msg = { agentId: 5n, owner: wallet.address, deadline: 1_000n };
    const signature = await signAgentWallet(wallet, domain, msg);
    const recovered = await recoverTypedDataAddress({
      domain, types: agentWalletSetTypes, primaryType: "AgentWalletSet",
      message: { ...msg, newWallet: wallet.address }, signature,
    });
    expect(recovered).toBe(wallet.address);
  });
  it("keeps the deadline inside the 5-minute window", () => {
    expect(agentWalletDeadline(1000n)).toBe(1240n);
  });
});
