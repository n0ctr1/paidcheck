import type { Address } from "viem";

/**
 * ENSv2 deployment on Ethereum Sepolia.
 * Source: https://docs.ens.domains/learn/deployments ("Sepolia ENSv2"),
 * ABIs pinned to ensdomains/contracts-v2@07e55a056f5b6a9c90119f501bdd05714e67dddd.
 * Bytecode presence checked on Sepolia on 2026-12-03.
 */
export const SEPOLIA_ENS_V2 = {
  ethRegistrar: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  rootRegistry: "0xb458d6a3a77919449d03e7a6903c26827c1ec43f",
  verifiableFactory: "0xda70306c98e97ece36f997a21368e53298572991",
  permissionedResolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
  userRegistryImpl: "0x9bd8a88719068d09ecee662f36c0e3856708366a",
  universalResolverV2: "0x24e1d8e068620b647ca097f961a61055f4f42d72",
  /** ERC-20 accepted by the Sepolia ETHRegistrar; has a public mint(). */
  mockUsdc: "0x240b0316df57887dbbe58b586508b19e633a14aa",
} as const satisfies Record<string, Address>;
