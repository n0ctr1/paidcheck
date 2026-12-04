import { parseAbi, type Address, type Chain, type PublicClient, type Transport } from "viem";
import { withRetry } from "@paidcheck/hedera";
import type { PriceRef } from "./entries.js";
import { formatUnits } from "./entries.js";

/**
 * ETH/USD from the Chainlink aggregator on Sepolia (data.chain.link, "ETH / USD", Sepolia).
 * The description is checked on every read, so a wrong address fails loudly.
 */
export const CHAINLINK_ETH_USD_SEPOLIA: Address = "0x694AA1769357215DE4FAC081bf1f309aDC325306";
const aggregatorAbi = parseAbi([
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

export async function ethUsd(sepolia: PublicClient<Transport, Chain>): Promise<PriceRef> {
  const [desc, dec, round] = await Promise.all([
    sepolia.readContract({ address: CHAINLINK_ETH_USD_SEPOLIA, abi: aggregatorAbi, functionName: "description" }),
    sepolia.readContract({ address: CHAINLINK_ETH_USD_SEPOLIA, abi: aggregatorAbi, functionName: "decimals" }),
    sepolia.readContract({ address: CHAINLINK_ETH_USD_SEPOLIA, abi: aggregatorAbi, functionName: "latestRoundData" }),
  ]);
  if (desc !== "ETH / USD") throw new Error(`unexpected price feed: ${desc}`);
  if (round[1] <= 0n) throw new Error("non-positive ETH/USD answer");
  return {
    src: `chainlink:sepolia:ETH/USD@${CHAINLINK_ETH_USD_SEPOLIA}`,
    usd: formatUnits(round[1], dec),
    at: new Date(Number(round[3]) * 1000).toISOString(),
  };
}

/**
 * HBAR/USD from the network's own exchange rate (mirror node GET /api/v1/network/exchangerate):
 * usd per HBAR = cent_equivalent / hbar_equivalent / 100.
 */
export async function hbarUsd(mirrorUrl: string): Promise<PriceRef> {
  const d = await withRetry(async () => {
    const res = await fetch(`${mirrorUrl.replace(/\/$/, "")}/api/v1/network/exchangerate`);
    if (!res.ok) throw new Error(`mirror exchangerate HTTP ${res.status}`);
    return (await res.json()) as { current_rate: { cent_equivalent: number; hbar_equivalent: number }; timestamp: string };
  }, { what: "exchangerate" });
  const microUsd = (BigInt(d.current_rate.cent_equivalent) * 10_000n) / BigInt(d.current_rate.hbar_equivalent);
  return {
    src: "hedera:mirror:network/exchangerate",
    usd: formatUnits(microUsd, 6),
    at: new Date(Number(d.timestamp.split(".")[0]) * 1000).toISOString(),
  };
}
