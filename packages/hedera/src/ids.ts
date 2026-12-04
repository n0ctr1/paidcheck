import { getAddress, type Address } from "viem";

/**
 * EVM address of a Hedera entity (account, token, contract) without an alias: the entity
 * number left-padded to 20 bytes ("long-zero", docs.hedera.com/evm/development/accounts).
 * HTS tokens are always addressed this way, e.g. 0.0.429274 -> 0x...068cda.
 */
export function entityEvmAddress(id: string): Address {
  const m = id.match(/^0\.0\.(\d+)$/);
  if (!m) throw new Error(`expected 0.0.<num>, got ${id}`);
  return getAddress(`0x${BigInt(m[1]!).toString(16).padStart(40, "0")}`);
}

/** USDC on Hedera Testnet: 0.0.429274 (Circle; also @x402/hedera HEDERA_TESTNET_USDC). */
export const HEDERA_TESTNET_USDC = "0.0.429274";
export const USDC_DECIMALS = 6;
