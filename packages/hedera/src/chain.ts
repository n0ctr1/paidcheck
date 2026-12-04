import { defineChain } from "viem";
import { hederaTestnet as viemHederaTestnet } from "viem/chains";

/**
 * Hedera Testnet, EVM chain id 296 (docs.hedera.com/evm/development/json-rpc: Mainnet 295,
 * Testnet 296). viem's definition lacks Multicall3; it is deployed on testnet at the
 * canonical address (bytecode checked 2026-12-03), so reads can be batched into one call.
 */
export const hederaTestnet = defineChain({
  ...viemHederaTestnet,
  contracts: {
    ...viemHederaTestnet.contracts,
    multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" },
  },
});

export const HEDERA_TESTNET_CHAIN_ID = 296;
