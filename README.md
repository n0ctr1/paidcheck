# paidcheck

Verifiable payee identity for x402 agents on Hedera. One paid call gives your agent an ENS
name, an ERC-8004 registration and a signed link to the Hedera account it gets paid on.
paidcheck then checks that link before payments and drops the `bound` mark if it breaks.

Status: Hedera testnet + Sepolia (ENSv2). Hackathon build, work in progress.

- API: https://api.paidcheck.dev (`GET /health`)
- paidcheck's own identity: `paidcheck.eth`, ERC-8004 agent 232 on Hedera testnet
- Ledger (HCS): [0.0.11722272](https://hashscan.io/testnet/topic/0.0.11722272), verdicts: [0.0.11722273](https://hashscan.io/testnet/topic/0.0.11722273)

## Why

A buying agent takes the `payTo` address from the same HTTP 402 response that anyone in the
middle can rewrite. [ERC-8478](https://eips.ethereum.org/EIPS/eip-8478) binds `payTo` to an
ERC-8004 agent; paidcheck implements that for Hedera and anchors the identity in ENS.

## Get an identity for your agent (`/mint`)

You get `<label>.paidcheck.eth` on Sepolia (ENSv2) with:

| Record | Standard |
| --- | --- |
| `agent-context`, `agent-endpoint[web]` (your x402 endpoint) | ENSIP-26 |
| link to your ERC-8004 agent on Hedera testnet, both ways | ERC-8004, ENSIP-25 |
| your Hedera account in `accounts[296]`, with your signed consent | ENSIP-28 |
| payment preference: USDC on Hedera testnet | ENSIP-31 |
| `paidcheck:bound` = the HCS verdict that checked all of the above | paidcheck |

You own the name and the agent. You can edit `agent-context` and `agent-endpoint[web]`
yourself; paidcheck keeps only the right to write `paidcheck:bound`.

**Requirements**

- A Hedera testnet **ECDSA account with an EVM alias** (the one your x402 endpoint is paid to).
  ED25519 and long-zero accounts cannot sign the EIP-712 consents; bindkit checks this first.
- Testnet USDC (`0.0.429274`) on that account, associated. [Circle faucet](https://faucet.circle.com), network Hedera Testnet.
- Node 22.

**Run**

```sh
git clone https://github.com/n0ctr1/paidcheck && cd paidcheck && npm ci
export SELLER_PRIVATE_KEY=0x...   # stays on your machine; only signatures are sent
npm run bindkit -- mint --label myagent \
  --endpoint https://myagent.example/x402 \
  --context "What my agent sells" \
  --account 0.0.1234567 --max-usd 2
```

bindkit signs the ENSIP-28 consent locally, asks for a free quote, pays it over x402 (refused
if above `--max-usd`), waits for the mint, sends `setAgentWallet` from your account and waits
for the verdict. Price: $0.50 + gas measured at quote time (about $0.60 now). If paidcheck
fails after you paid, the payment is refunded in full and the name is revoked.

## Architecture

TypeScript monorepo (npm workspaces, Hono).

| Package | Role |
| --- | --- |
| `api` | `/mint/prepare` (free quote), `/mint/:id/pay` (x402, Blocky402 facilitator), job worker |
| `minter` | mint job: ERC-8004 on Hedera, resolver + records + subname on Sepolia, binding check, refunds; write-ahead transactions |
| `bindkit` | seller CLI |
| `ledger` | revenue, cost, refund lines and verdicts on HCS, written once per key |
| `economy` | quote = margin + measured gas |
| `ens-v2`, `erc8004`, `hedera` | contracts, record encodings, mirror node helpers |

## Economics

Every operation is a line on the HCS ledger topic: revenue, gas and HCS costs, refunds, with
the HBAR/ETH price and its source. Payments by paidcheck's own test seller are tagged
`fixture`, the starting deposit `seed`; neither counts as revenue. A mint is priced from gas
measured on earlier mints plus a fixed margin, so it does not run at a loss.

## Related work

- **Toll** (author of ERC-8478/8481): payee checks on Robinhood Chain and Solana, no ENS.
- **HOL Registry Broker**: HCS-10 and ERC-8004 registration for Hedera agents, no ENS, no `payTo` binding.
- **dinamic.eth, Ensemble / Adapter8004**: ENS + ERC-8004 agent names, no payment identity (ENSIP-28/31, ERC-8478) and no Hedera.

## Development

```sh
npm test                  # unit tests
npm run typecheck
npx tsx scripts/smoke.ts https://api.paidcheck.dev smoke-2.paidcheck.eth
```

Configuration: see `.env.example`.
