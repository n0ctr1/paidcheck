/** Compiles the two contracts with solc for Tachi: Cancun, because "Solidity 0.8.30 and later
 * target Prague by default, and Tachi doesn't run Prague yet" (docs.tachibtc.com/evm). */
import solc from "solc";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Abi, Hex } from "viem";

const dir = fileURLToPath(new URL("../contracts/", import.meta.url));

export function compile(): Record<"PayeeGuard" | "TestUSD", { abi: Abi; bytecode: Hex }> {
  const sources = Object.fromEntries(["PayeeGuard.sol", "TestUSD.sol"].map((f) => [f, { content: readFileSync(dir + f, "utf8") }]));
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity", sources,
    settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  })));
  const errors = (out.errors ?? []).filter((e: { severity: string }) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e: { formattedMessage: string }) => e.formattedMessage).join("\n"));
  const pick = (f: string, n: string) => ({ abi: out.contracts[f][n].abi as Abi, bytecode: `0x${out.contracts[f][n].evm.bytecode.object}` as Hex });
  return { PayeeGuard: pick("PayeeGuard.sol", "PayeeGuard"), TestUSD: pick("TestUSD.sol", "TestUSD") };
}
