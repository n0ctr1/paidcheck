# Progress

## M0 - ENSv2 spike on Sepolia

**Status:** code complete, waiting for a funded `.env` to run on Sepolia.

### Done
- Workspace: npm workspaces, TypeScript, viem, vitest with two projects:
  `unit` (`npm test`, pure, fast) and `integration` (`npm run test:integration`, live networks).
- `packages/ens-v2`: Sepolia ENSv2 addresses, ABIs generated from
  `ensdomains/contracts-v2@07e55a0` (`scripts/gen-ens-abis.mjs`), EAC role bits,
  DNS name encoding, deterministic factory salts.
- `scripts/m0-spike.ts` (`npm run m0:spike`), idempotent:
  1. PermissionedResolver proxy for `<parent>.eth` and a UserRegistry for its children (VerifiableFactory).
  2. `<parent>.eth` via ETHRegistrar commit/reveal, paid in Sepolia MockUSDC.
  3. Separate PermissionedResolver for `<spike>.<parent>.eth`; subname registered in the UserRegistry.
  4. `paidcheck:bound = "1"` on the subname; `grantSetterRoles(setText("agent-context"))` to SECOND.
  5. Read back through `UniversalResolverV2`. Writes `deployments/sepolia.json`.
- `test/integration/m0-permission-boundary.test.ts`: SECOND can write `agent-context` on the subname,
  and nothing else (other key, address, data, any key on the parent, granting roles); after
  `revokeRoles` the allowed write is denied too.

### Next
- Run the spike and the integration test on Sepolia; record transaction links here.

### Design notes
- **Deterministic proxies.** Salt = `keccak256(abi.encode(keccak256(tag), namehash(name), version))`;
  the factory mixes in the deployer. `predictProxyAddress(deployer, salt)` plus a code check makes
  every deploy step idempotent: resolver salt from the full name, UserRegistry salt from the parent name.
- **Roles are per key, not per name.** `setText(bytes name, ...)` checks only
  `ROLE_SET_TEXT` at `keccak256(key)` or root, and accepts any name bytes. A key-role holder can
  create records for other nodes inside that resolver instance. They are harmless only because no
  other name points at that instance. The integration test demonstrates this (the parent's
  resolution is unchanged). Consequence for M2: never share a resolver between names.
- **Default record.** `PermissionedResolver._record(node)` falls back to the record for node `0x0`
  when a node has no record. A key-role holder can write that default record via the DNS root name.
  Every minted name gets its own record at mint time (`paidcheck:bound`), so the fallback is never
  used for it; `/check` must still read through the name's own record.

## Spec corrections
Verified against official docs on 2026-12-03; these override the project brief.

| Topic | Brief said | Verified | Source | Affects |
|---|---|---|---|---|
| Hedera testnet USDC | HTS `0.0.5449` | HTS `0.0.429274` (mainnet `0.0.456858`) | circle.com/multi-chain-usdc/hedera | M2 |
| ENSIP-31 payment preferences | JSON with network / asset | ENSIP-24 data record `payment-preference`: ERC-7930 interoperable addresses concatenated with no delimiter; a malformed entry invalidates the whole record | docs.ens.domains/ensip/31 | M2 |
| ENSIP-26 endpoints | `agent-endpoint` | `agent-endpoint[<protocol>]`, protocols `mcp`, `a2a`, `web`; x402 goes under `agent-endpoint[web]`. `agent-context` is a text record (ENSIP-26), not a data record | docs.ens.domains/ensip/26 | M2 |
| Seller accounts | any Hedera account | ECDSA secp256k1 with an EVM alias only: long-zero and ED25519 accounts cannot sign EIP-712 / pass `ecrecover`. The agent wallet is the alias address, not the long-zero form | docs.hedera.com (keys, EVM accounts) | M1, M2 |
| paidcheck operator on Hedera | - | ECDSA with an alias as well (calls ERC-8004 through the EVM) | same | M1 |
| ERC-8478 vectors | "find them" | `eips.ethereum.org/assets/eip-8478/vectors.json` (copy in `ethereum/ERCs/assets/erc-8478/`), 18 vectors | eips.ethereum.org/EIPS/eip-8478 | M3 |
| ENSv2 resolver setters | node-based | take the DNS-encoded name: `setText(bytes name, string key, string value)` | contracts-v2 ABI | M0 |
| `.eth` registration on Sepolia | - | commit/reveal (min 60 s), paid in ERC-20; Sepolia accepts MockUSDC with a public `mint` | docs.ens.domains/ensv2/eth-registrar | M0 |

Confirmed as written: ERC-8004 addresses on Hedera Testnet and Sepolia; Hedera chain IDs 296 / 295;
ENSIP-25 key format; ENSIP-28 `accounts[<chain-id>]` and EIP-712 domain.

## Open questions
- Mirror node `evm_address` for ED25519 accounts (null or long-zero?): check with a live call in M1.
- Which USDC token Blocky402 testnet actually accepts: confirm before M2.
