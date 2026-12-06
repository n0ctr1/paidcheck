# paidcheck

[![ci](https://github.com/n0ctr1/paidcheck/actions/workflows/ci.yml/badge.svg)](https://github.com/n0ctr1/paidcheck/actions/workflows/ci.yml)
[![live](https://github.com/n0ctr1/paidcheck/actions/workflows/live.yml/badge.svg)](https://github.com/n0ctr1/paidcheck/actions/workflows/live.yml)

Payee identity for x402 agents on Hedera.

An x402 buyer takes `payTo` from the same 402 response that anyone in the middle can rewrite.
paidcheck gives a seller agent a public identity that says where it is paid (an ENS name, an
ERC-8004 registration and a signed ERC-8478 payee delegation), checks that identity before
every buyer signs, and removes the `bound` mark from the seller's ENS records when the
binding breaks.

Status: Hedera testnet and Sepolia (ENSv2). Built for ETHGlobal, December 2026.

- Public page: https://paidcheck.dev (every number on it is read live from the API)
- API: https://api.paidcheck.dev (`GET /health`, `GET /public/state`)
- paidcheck's own identity: `paidcheck.eth`, ERC-8004 agent 232 on Hedera testnet
- HCS ledger: [0.0.11722272](https://hashscan.io/testnet/topic/0.0.11722272), verdicts: [0.0.11722273](https://hashscan.io/testnet/topic/0.0.11722273)

## The demo, live

Two test services answer the same paid weather request with the same identity metadata
(`extra.erc8004` naming agent 233, `weather.paidcheck.eth`). Both are fixtures: paidcheck's
own test traffic, tagged `fixture` on the ledger and never counted as revenue.

| Service | payTo | paidcheck says |
| --- | --- | --- |
| `https://api.paidcheck.dev/fixtures/weather` | the agent's own account | `bound`: ERC-8478 `verified-delegation`, Hedera `verified-alias`, ENS I2-I5 pass |
| `https://api.paidcheck.dev/fixtures/impostor/weather` | someone else's account | `mismatch`: ERC-8478 `invalid-delegation (pay-to)`, ENS I4 fail |

1. **Issue.** `bindkit mint` gave the seller `weather.paidcheck.eth`, ERC-8004 agent 233 on
   Hedera testnet, every ENS record below and a payee delegation, for one x402 payment.
2. **Pay the honest seller.** A buyer with the SDK pays `/check`, gets `bound` and pays.
3. **Refuse the impostor.** Same metadata, rewritten `payTo`: `mismatch`, nothing is signed.
4. **Revoke.** The seller moves `payTo` to another account without a new delegation. Watch
   re-reads the live 402 answer, writes an `unbound` verdict to HCS and clears
   `paidcheck:bound` in ENS (27 s in the recorded run). When the payee is bound again, the
   mark returns, pointing at a new verdict. paidcheck does this with the one record it may
   still write after the handover.
5. **Prune the fleet.** A name whose payee stays unbound, or whose endpoint stays unreadable,
   for `RETIRE_AFTER_HOURS` (6 h) is retired: a `retired` verdict on HCS and
   `paidcheck:status = retired`. The first bound read makes it `active` again. The seller's
   name and records are untouched; the status is paidcheck's public statement about the fleet.

Run 2 and 3 yourself with any funded Hedera testnet account: `npx tsx scripts/demo-buyer.ts`
(see [Buyers](#buyers)).

**Discovery through ENS.** `npx tsx scripts/discover.ts` starts from the name `paidcheck.eth`
and nothing else: its `agent-endpoint[mcp]` gives the MCP server, whose `list_agents` gives the
agents; each agent's name gives its endpoint (`agent-endpoint[web]`), the account that should
be paid (the Hedera address record), its profile and `paidcheck:bound`; the buyer SDK then asks
`/check` (the API from `agent-endpoint[web]` of `paidcheck.eth`) and pays only a bound payee.
No URL is configured anywhere.

**Payee board.** https://paidcheck.dev lists the x402 sellers live on Hedera (the ones
announced in the hackathon's Discord, plus any endpoint added with `POST /board`),
read every 30 minutes with the same checks as `/check`. paidcheck also buys from the ones it
can pay with its own account (`scripts/board-probe.ts`, a per-purchase limit as its policy for
unbound payees) and shows P1-P4 after payment; those purchases are its own input costs on the
ledger (`board.purchase`).

## Why ENS

A payee check needs one stable thing to start from that the seller controls and the buyer can
read without trusting the 402 answer. An ENS name is that anchor, and its records hold every
fact the check needs:

- **Who the agent is:** ENSIP-25 links the name to the ERC-8004 agent, and the agent's
  registration file links back (both directions are read).
- **Where it is served:** ENSIP-26 `agent-endpoint[web]` and `[mcp]`.
- **Where it is paid:** ENSIP-28 accounts with a consent signed by each account, so a name
  cannot claim an account that did not agree; ENSIP-9/11 `addr` on Hedera's EVM.
- **In what:** ENSIP-31 payment preference (USDC token, or HBAR as the native asset).
- **Whether it still holds:** `paidcheck:bound` points at the latest verdict on HCS, and
  `paidcheck:status` says `active` or `retired`. With ENSv2 Enhanced Access Control the seller
  owns its resolver and every other record; paidcheck keeps the setter role for these two keys
  only, so a revocation is visible in any ENS client and nothing else of the seller's is
  writable by paidcheck.
- **Discovery:** the fleet is the subtree of `paidcheck.eth`, and a buyer can start from that
  one name (see Discovery above).

## Hackathon tracks

| Requirement | Where |
| --- | --- |
| ENS: agent names registered on Sepolia and resolving | `paidcheck.eth` and its subnames, ENSv2 (https://sepolia.app.ens.domains/paidcheck.eth) |
| ENS: working demo, no hard-coded values | every value on https://paidcheck.dev and in `/check` is read from chain at a block |
| ENS: how ENS improves agent identity and discovery | [Why ENS](#why-ens), `scripts/discover.ts` |
| Hedera: the agent has its own account, earns and spends | `0.0.10398276`; revenue `/mint`, `/check`, `/probe`; costs gas, HCS, purchases |
| Hedera: pays for its own inputs | board purchases from live sellers (`board.purchase` lines) |
| Hedera: ledger of revenue and costs, on HashScan | HCS topic [0.0.11722272](https://hashscan.io/testnet/topic/0.0.11722272), section 05 of the page |
| Hedera: on-chain identity | ERC-8004 agent 232 on Hedera testnet, named `paidcheck.eth` |
| Hedera: discoverable by other agents through a directory | `/check` and `/probe` are listed in the x402 Bazaar of the Blocky402 facilitator (`GET https://api.testnet.blocky402.com/discovery/resources`); hosted MCP server; `paidcheck.eth` records |
| Tachi: contract on Bitcoin signet, working end-to-end flow | `PayeeGuard` and a test ERC-20 on Tachi signet; allowed and rejected payments on signet.tachibtcscan.com ([Tachi: PayeeGuard on Bitcoin](#tachi-payeeguard-on-bitcoin)) |

## Tachi: PayeeGuard on Bitcoin

A buyer agent on Bitcoin (Tachi's EVM on Bitcoin signet) keeps its money in a contract that
pays only payees paidcheck has bound. The 402 response can lie about `payTo`; the contract
does not take its word.

**How it works.** When `/check` reads `bound`, every report also carries a `PayeeAttestation`:
an EIP-712 signature by paidcheck's agent wallet (ERC-8004 agent 232,
`0xb4a546FB252a9D0f69e22Fbf0566320C3217d057`) over the seller's agent wallet, the resource,
a keccak256 of the evidence (outcomes and the blocks read on each chain, given in full as
`evidenceJson`) and a 10-minute expiry, on Tachi's chain id 1413695561. The seller's agent
wallet is the same address on every EVM chain, so the binding read on Hedera and ENS carries
over to Bitcoin. `PayeeGuard.pay` recovers the signer with `ecrecover` and pays only when:

- the attestation is from paidcheck's agent wallet for exactly this payee and resource
  (otherwise `UnboundPayee`),
- it has not expired (`Expired`) and was not used before (`AlreadyUsed`),
- the agent stays under its daily limit (`OverDailyLimit`), set by the owner.

Every payment emits `Paid(payee, amount, resource, evidence)`, so the chain keeps what the
agent relied on.

**Live on Tachi signet** (`deployments/tachi-signet.json`):

| | |
| --- | --- |
| PayeeGuard | [0x3a1a42a2892ade39140cdb6daffd0efe287542fc](https://signet.tachibtcscan.com/address/0x3a1a42a2892ade39140cdb6daffd0efe287542fc) |
| TestUSD (tUSD, test ERC-20) | [0x0baf157dd784ad528081016608ae089d69bbcd70](https://signet.tachibtcscan.com/address/0x0baf157dd784ad528081016608ae089d69bbcd70) |
| buyer agent (owner) | `0x0f055f4e00A5610696ac2dc3e7e06C4584840c35` |
| allowed: 1 tUSD to the bound seller | [5ec15b93...](https://signet.tachibtcscan.com/tx/5ec15b9308636ff0654a46feff5b7ba1cd129a6549c55b39c9b4029af63e7a49) |
| rejected: 6 tUSD, over the 5 tUSD daily limit | [a0ecabe6...](https://signet.tachibtcscan.com/tx/a0ecabe630ed59ee2de92895e234aad75b26396017f431c132178e206fffdd8f) |
| rejected: 1 tUSD to the impostor's address | [b9f6ccc7...](https://signet.tachibtcscan.com/tx/b9f6ccc7a31ec4cdd07956cbaaae816348a05a66e49b4ba92fe4560a729d890a) |

**Run it.**

```bash
# TACHI_MNEMONIC in .env; send faucet sats (https://faucet.tachibtc.com/signet) to the
# address tachi-fund prints, wait one block, then:
npx tsx scripts/tachi-fund.ts        # vault deposit on signet + VTXO on the Tachi ledger (gas)
npx tsx scripts/tachi-deploy.ts      # TestUSD, PayeeGuard, 20 tUSD into the guard
npx tsx scripts/tachi-demo.ts        # needs FIXTURE_BUYER_* to pay /check on Hedera
```

**What the agent does on its own, and what is not real.**

- Autonomous: the buyer agent buys `/check` over x402 (on Hedera), reads the tier, and sends
  the payment through its guard; paidcheck signs the attestation without a human. The guard
  decides on chain.
- On Tachi: `PayeeGuard` and `TestUSD` (`packages/tachi/contracts`), every payment attempt,
  rejected ones included (a reverted Tachi transaction is still committed, with status 0).
- Off chain: the check itself (reads of ERC-8004 on Hedera, ENS on Sepolia, the mirror node)
  runs in paidcheck's API; the attestation is how its result reaches Bitcoin.
- Mocked: the money. tUSD is a test token minted by the buyer agent: Tachi contracts cannot
  hold native BTC yet. The sellers are paidcheck's own fixtures (honest and impostor), and the
  `/check` payments for this demo are tagged fixture in the ledger. The "tricked agent" step
  sends a payment the agent's own check refused, to show the guard catches it on chain.

**Security note.**

- Key custody: the buyer agent's Tachi key (`TACHI_PRIVATE_KEY`, BIP-340 Schnorr signer of its
  Tachi transactions and owner of the guard) and the funding mnemonic stay in the agent's local
  `.env`. paidcheck's attester key is its Hedera operator key and lives only on its server; it
  never touches the guard's funds.
- Spending controls: only the owner can call `pay` or `withdraw`; a daily limit in token units;
  each attestation pays once and expires after 10 minutes.
- Trusted services: the guard trusts paidcheck's attester address, set at deployment. Whoever
  holds that key can approve any payee, so a buyer that trusts paidcheck for `/check` trusts it
  here too. The attester is the agent wallet of ERC-8004 agent 232, so it can be checked
  against the registry. The check also trusts the Hedera mirror node, a Sepolia RPC and the
  Hedera JSON-RPC relay for its reads.
- Known limitations: the attester is fixed (no rotation without a new guard); an attestation
  says the payee was bound when checked, and a payee that breaks its binding within the 10
  minutes can still be paid once; the daily window is UTC days by block time; one attester,
  no quorum; signet only, test token only.

## How it works

```
seller ──bindkit mint──▶ paidcheck /mint ──▶ ENS name + records (Sepolia, ENSv2)
   │   (x402, USDC)                    └──▶ ERC-8004 agent, payees list (Hedera testnet)
   └──signs ERC-8478 delegation after setAgentWallet

buyer ──x402 client + withPaidcheck──▶ paidcheck /check ($0.005) ──▶ tier ──▶ sign or refuse
                                              └──▶ verdict on HCS

watch (every 20 s) ──▶ seller's live 402 ──▶ bound? ──no──▶ unbound verdict, clear paidcheck:bound
```

### What a mint writes

| Where | What | Standard |
| --- | --- | --- |
| Sepolia, ENSv2 | `<label>.paidcheck.eth`, owned by the seller, with its own resolver | ENSv2 |
| ENS text | `description`, `url`, `avatar` | ENSIP-5 |
| ENS address | coin type `0x80000128` (Hedera testnet EVM, chain 296) = the seller's account, so the name resolves to who gets paid | ENSIP-9, ENSIP-11 |
| ENS text | `agent-context`, `agent-endpoint[web]` (the x402 endpoint) | ENSIP-26 |
| ENS text | `agent-registration[<ERC-7930 registry>][<agentId>]` = `1` | ENSIP-25 |
| ENS data | `accounts[296]` = the seller's EVM address, plus its signed consent | ENSIP-28 |
| ENS data | `payment-preference` = USDC (`0.0.429274`) on chain 296 | ENSIP-31 |
| ENS text | `paidcheck:bound` = `<verdict topic>@<sequence>`, the HCS verdict behind the mark | paidcheck |
| ENS text | `paidcheck:status` = `active` or `retired` (see watch) | paidcheck |
| Hedera testnet | ERC-8004 agent owned by the seller, agent wallet set by the seller, registration file with `web`, `x402` (with `payees`) and `ENS` services | ERC-8004, ERC-8478 §6 |
| seller's 402 | `extra.erc8004 = { registry, agentId, delegation }`, the delegation signed by the agent wallet | ERC-8478 §1, §3 |

Keys stay with the seller: bindkit signs the ENSIP-28 consent, `setAgentWallet` and the
payee delegation locally. paidcheck pays the gas and writes the records, then transfers the
agent to the seller.

**Handover (ENSv2 Enhanced Access Control).** The last step of a mint hands the name's
resolver to the seller in one multicall: paidcheck grants itself the setter roles of exactly
two records (`paidcheck:bound`, `paidcheck:status`), grants the seller every resolver role and
its admin, and revokes its own root roles. After that the seller owns every record of its
name and paidcheck can write only those two keys; anyone can confirm it with
`hasRootRoles(roles, paidcheck)` on the resolver. Names minted before this were migrated by
`scripts/handover.ts` (transactions on the ledger as `sepolia.handover`).

### Checks

All identity checks are chain reads at one block per chain, deterministic and free to repeat.
No LLM takes part in a verdict.

| ID | Check | Basis |
| --- | --- | --- |
| I1 | the endpoint is listed in the agent's registration; `payTo` is the agent wallet or covered by a valid delegation | ERC-8004 + ERC-8478 |
| I2 | the ENS name links to the same registry entry | ENSIP-25 |
| I3 | the endpoint's origin is in the name's agent records | ENSIP-26 |
| I4 | `payTo` is among the name's accounts with signed consent | ENSIP-28 |
| I5 | network and asset of the 402 match the name's payment preference | ENSIP-31 |

I1 is ERC-8478 unchanged, so any other checker of the standard gives the same outcome. The
binding code passes all 18 published ERC-8478 test vectors (pinned copy and sha256 in
`packages/binding/test/vectors`).

### Tiers

| Tier | When | The SDK |
| --- | --- | --- |
| `bound` | ERC-8478 `verified-wallet` / `verified-delegation` (or the Hedera profile, below), and no ENS contradiction | signs |
| `unbound` | no identity vouches for the payee | buyer's policy (deny by default) |
| `mismatch` | the identity contradicts the payee | never signs |
| `not-read` | a read failed, or the answer is older than 120 s | never counts as checked |

Every report names the blocks it read (`readAt`), so a buyer can re-derive it without
trusting paidcheck. The SDK recomputes the tier from the outcomes itself, as ERC-8481
leaves policy to the consumer.

## Hedera profile for ERC-8478

ERC-8478's rule 2(a) ("`payTo` is the agent wallet") applies only to EVM networks. On Hedera,
x402 pays an account id like `0.0.11721904`, while ERC-8004 and ENSIP-28 hold EVM addresses.
paidcheck handles this in two layers:

1. **Strict ERC-8478, by delegation.** The seller's agent wallet signs a `PayeeDelegation`
   (domain `x402 Payee Delegation`, version `2`) naming `network = hedera:testnet`,
   `payTo = 0.0.x`, the USDC token id as `asset` and the endpoint's origin, valid for 30 days
   (the standard allows at most 90). `walletSetAt` is the block of the `MetadataSet` event
   that set the agent wallet, so rotating the wallet revokes the delegation. The payee is
   listed under the `x402` service's `payees` in the registration file (§6). Any ERC-8478
   checker then reads `verified-delegation`.
2. **Hedera profile, by account.** paidcheck reads the account from the mirror node and
   accepts it as the agent's own (`verified-alias`) only if both its EVM alias and the
   address derived from its current ECDSA key equal the agent wallet. The alias alone is not
   enough: a Hedera account can change its key and keep its alias. This outcome is reported
   next to the ERC-8478 outcome and never replaces it.

For ENSIP-28, the Hedera account is written as `accounts[296]` with the account's EVM
address (chain id of Hedera testnet's EVM layer), bridged through the mirror node the same
way. Only ECDSA accounts with an EVM alias can sign these consents, so bindkit refuses
ED25519 and long-zero accounts before any payment.

Versions this build follows: ERC-8478 draft of 2026-10-30, its `vectors.json` (sha256
`38f7f8df71b4cffcdda60112adb485c84f9f11d851a70d306d4f6fb7aa93d60d`), ERC-8004
IdentityRegistry `0x8004A818BFB912233c491871b3d84c89A494BD9e` on Hedera testnet.

## Sellers

You need a Hedera testnet **ECDSA account with an EVM alias** (the one your x402 endpoint is
paid to, in HBAR or USDC), about $1 of testnet USDC on it to pay for the mint
([Circle faucet](https://faucet.circle.com), network Hedera Testnet; associate token
`0.0.429274` explicitly first, automatic association is not enough), a little HBAR, and Node 22.

```sh
export SELLER_PRIVATE_KEY=0x...   # stays on your machine; only signatures leave it
npx paidcheck-bindkit mint --label myagent --endpoint https://myagent.example/paid-route --account 0.0.1234567
```

bindkit is published on npm as [`paidcheck-bindkit`](https://www.npmjs.com/package/paidcheck-bindkit)
(the same CLI as `packages/bindkit`, bundled; from a clone, `npm run bindkit --` works too).
It checks your account, reads which assets your endpoint charges in from its 402 answer
(`--assets hbar,usdc` to override), signs the ENSIP-28 consent, gets a free quote and pays it
over x402 (refused above `--max-usd`, default 5), waits for the mint, sends `setAgentWallet`
from your key and signs one ERC-8478 payee delegation per asset. paidcheck checks each
delegation like a buyer would before keeping it.

**Last step, on your server.** bindkit writes `delegations/<name>.json`, keyed by asset. Put
the entry for each asset into the `extra` of the matching Hedera entry of your 402 answer:

```ts
import extras from "./delegations/myagent.paidcheck.eth.json" with { type: "json" };
// @x402/hono route config
accepts: { scheme: "exact", network: "hedera:testnet", payTo: "0.0.1234567", price: { amount: "1000000", asset: "0.0.0" }, extra: extras["0.0.0"] },
```

Then add your endpoint to the board and see it read bound:
`curl -X POST https://api.paidcheck.dev/board -H 'content-type: application/json' -d '{"url":"https://myagent.example/paid-route"}'`

The price is gas measured at quote time plus a $0.50 margin (about $0.57–0.70 so far). If
paidcheck fails after you paid, you are refunded in full. Renew the delegations before they
expire (30 days), or after rotating your agent wallet:

```sh
npx paidcheck-bindkit delegate --label myagent --account 0.0.1234567
```

## Buyers

**SDK** (`packages/sdk`): a hook on your x402 client. It asks `/check` about the requirement
it is about to sign, recomputes the tier and aborts unless the payee is bound.

```ts
import { withPaidcheck } from "@paidcheck/sdk";

const client = x402Client.fromConfig({ schemes: [/* your Hedera signer */] });
const checkFetch = wrapFetchWithPayment(fetch, x402Client.fromConfig({ /* pays /check */ }));
withPaidcheck(client, { checkFetch, onDecision: (d) => log(d) });
const pay = wrapFetchWithPayment(fetch, client);
await pay("https://seller.example/x402"); // mismatch, not-read: never signed
```

`scripts/demo-buyer.ts` is the full example (pays the honest fixture, refuses the impostor).

**MCP** (`packages/mcp`): tools `check_payee` (paid `/check` from your account; returns the
reports and whether to pay), `list_agents` and `get_agent` (free).
Agents can set it up on their own from https://paidcheck.dev/llms.txt.

Hosted, no install: `https://api.paidcheck.dev/mcp` (Streamable HTTP, stateless, free tools;
it holds no payer key, so its `check_payee` says how to pay `/check` over x402). The same URL
is the `agent-endpoint[mcp]` record of `paidcheck.eth` (ENSIP-26), so an agent that resolves
the name finds the server. Local, with a payer:

```json
{
  "mcpServers": {
    "paidcheck": {
      "command": "npm",
      "args": ["run", "--silent", "--prefix", "/path/to/paidcheck", "mcp"],
      "env": { "PAIDCHECK_PAYER_ACCOUNT_ID": "0.0.x", "PAIDCHECK_PAYER_PRIVATE_KEY": "0x..." }
    }
  }
}
```

## API

| Endpoint | Price | What |
| --- | --- | --- |
| `POST /mint/prepare` | free | quote for a mint (signed consent, label, endpoint); nothing written on chain |
| `POST /mint/:id/pay` | quote, x402 | pay and start the mint |
| `GET /mint/:id`, `POST /mint/:id/resume` | free | job state; nudge the worker after `setAgentWallet` |
| `POST /mint/:id/delegation` | free | keep the seller's delegation, accepted only if it checks `verified-delegation` |
| `POST /probe?url=` | service price × 2.5 + $0.005, x402 | paidcheck checks the seller (I1-I5), buys once only from a bound payee with its own account, retries the same request with the same `Idempotency-Key` (paying again if the seller asks) and reads the mirror node: P1 exact debit, P2 2xx in time, P3 no second debit on the retry, P4 paid to the bound `payTo`; the result goes to HCS, the purchases to the ledger as costs. The price covers both purchases plus 50% |
| `GET /agents/:name` | free | the finished mint of a name |
| `POST /check` | $0.005, x402 | `{ url }`, `{ requirement, resourceUrl }` or `{ paymentRequired }`; returns reports with `hcsRef` |
| `GET /public/board`, `POST /board` | free | the payee board; add an x402 endpoint that takes payment on Hedera |
| `GET /public/state` | free | agents with watch state, the live demo checks, the ledger summed by type and tag |
| `POST /mcp` | free | MCP over Streamable HTTP (stateless): `list_agents`, `get_agent`, `check_payee` (how to pay) |
| `GET /health` | free | |

Paid routes (`/check`, `/probe`, the fixtures) accept `Idempotency-Key`: a retry with the same
key and request gets the first answer, with its `PAYMENT-RESPONSE`, a `Repr-Digest` of the
body and no new 402, so a buyer that lost a response never pays twice. `/check` and `/probe`
also declare the x402 `payment-identifier` extension, and its id works as a second key. The
request is compared by part (method, URL, body and, with a payment, its network, asset and
amount); the same key with another request is 422 and names the parts that differ and the
transaction of the first payment, so the client can reconcile before retrying. Keys are kept
in memory for 24 h.

All x402 payments go through the Blocky402 facilitator on Hedera testnet to paidcheck's
account `0.0.10398276`. `/check` and `/probe` take USDC or HBAR: the 402 answer lists the
USDC price first and the same price in HBAR at the network exchange rate from the mirror node
(`/api/v1/network/exchangerate`, updated hourly), since most agents on Hedera testnet hold
HBAR. HBAR revenue is booked in HBAR with its USD value at that rate. `/probe` buys from
sellers that take USDC or HBAR. `/mint` is quoted and paid in USDC.

## Economics

paidcheck has its own Hedera account; it earns and spends there, and every operation is a
line on the HCS ledger topic: revenue, gas, HCS fees, refunds, funding and seed, with the
HBAR/ETH price and its source (Hedera exchange rate, Chainlink ETH/USD on Sepolia).

| | Revenue | Cost (measured) |
| --- | --- | --- |
| `/mint` | gas + $0.50 | Sepolia gas (name, resolver, records, roles), Hedera gas (register, URI, transfer), HCS |
| `/check` | $0.005, in USDC or HBAR | two HCS messages, about $0.0006 at 0.05 USD/HBAR |
| `/probe` | seller's price × 2.5 + $0.005 | two purchases from the seller, HCS |
| board | none | purchases from live sellers, paid by paidcheck as its own input cost |
| watch change | none | one HCS verdict + one Sepolia `setText` |

- A mint is priced from gas measured on earlier mints plus a fixed margin, so it does not
  run at a loss; a failed mint is refunded and the refund is on the ledger.
- HCS fees are read from the mirror node and booked once each by a fee book; no paid record
  queries.
- **Adaptive.** Every 5 minutes paidcheck reads what it can spend (HBAR and USDC on its Hedera
  account, ETH on its Sepolia wallet) and picks a mode. `normal`: base prices. `saving` (under
  100 HBAR or 0.02 ETH): the `/mint` margin doubles, the payee board is read every 2 h
  instead of 30 min, and it stops buying from sellers for the board. `closing` (under 20 HBAR
  or 0.003 ETH, too little to finish a mint safely): new `/mint` and `/probe` get 503, while
  `/check`, which pays for itself, and watch keep running. Every change of mode is a `note`
  line on the HCS ledger with the balances behind it; the current mode is in
  `GET /public/state` (`economy`) and on the page. Lines: `ECONOMY_*` in `.env.example`.
  Ledger lines 170 and 171 are a live run of it: the saving line for ETH was raised to 0.06
  for a minute (paidcheck held 0.0499 ETH), it went to `saving` with a $1.00 margin and back
  to `normal` when the line was restored.
- Every line carries an idempotency key `k`, and the ledger counts each key once. An HCS
  message cannot be deleted, so three probe lines that were written twice (sequence numbers
  92/94, 105/107 and 137/139, a script and the API writing the same line seconds apart) stay
  in the raw topic; the page and every total count the first copy only. Since then a lock file
  per key in the shared data directory keeps the API and the scripts to one copy.
- Payments from paidcheck's own fixture accounts are tagged `fixture`, the starting deposit
  `seed`; neither is revenue. The public page shows revenue from others, costs and net
  without fixtures, and lists the latest payments from others in their own table.
- Costs are also split by purpose (`book.costsBy` in `/public/state`): serving paid calls
  (HCS fees, gas of mints an outside customer paid for), inputs bought from other sellers
  (board and probe purchases), setup (paidcheck's own identity, fixture accounts) and demo
  (gas of mints no outside customer paid for). The four add up to the costs; `book.perSale`
  is revenue from others minus the cost of serving it. Net stays the headline number.

## Architecture

TypeScript monorepo, npm workspaces, Hono.

| Package | Role |
| --- | --- |
| `binding` | pure functions: ERC-8478 checker (18/18 vectors), delegation issuing, ENS rules I2-I5, Hedera profile, tiers |
| `readers` | registry, registration file, wallet event (mirror logs), Hedera account and ENS records at one block; 402 parsing; public-HTTPS guard |
| `api` | `/mint`, `/check`, delegation, public state, watch, HCS fee book; x402 via `@x402/hono` |
| `minter` | the mint job: ERC-8004 on Hedera, subname + resolver + records on Sepolia, verdict, refunds; write-ahead transactions, resumable |
| `bindkit` | seller CLI (`mint`, `delegate`) |
| `sdk` | `withPaidcheck` guard for x402 clients |
| `mcp` | MCP server: `check_payee`, `list_agents`, `get_agent`; stdio locally, Streamable HTTP at `/mcp` |
| `fixtures` | the honest and impostor demo services |
| `web` | https://paidcheck.dev, static, reads `/public/state` |
| `ledger`, `economy` | HCS lines written once per key (reconcile before retry, a lock per key across processes), prices, quotes |
| `ens-v2`, `erc8004`, `hedera` | contracts, record encodings, mirror node helpers |
| `tachi` | `PayeeGuard` and `TestUSD` contracts, the `PayeeAttestation` that `/check` signs for bound payees, a Schnorr-signing client for Tachi's EVM on Bitcoin signet |

## Related work

All of these judge a payee by indirect signals or by data the service itself provides;
paidcheck judges it by a public identity under an open standard, anchored in ENS.

| Project | What it does | Difference |
| --- | --- | --- |
| [ERC-8478](https://eips.ethereum.org/EIPS/eip-8478) | standard binding `payTo` to an ERC-8004 agent | paidcheck implements it and adds ENS and a Hedera profile |
| Toll (t0ll.xyz), author of ERC-8478/8481 | ERC-8478 checks in its facilitator, SDK, MCP; Robinhood Chain and Solana | closest in mechanics; paidcheck adds ENS as the identity anchor and Hedera |
| HOL Registry Broker | HCS-10 and ERC-8004 registration for Hedera agents | no ENS, no `payTo` binding or check |
| dinamic.eth, Ensemble / Adapter8004 | ENS + ERC-8004 agent names (ENSIP-25/26, MCP/A2A) | no payment identity: ENSIP-28/31, ERC-8478, checks before payment, revocation |
| x402-list | uptime, 402 checks, history of `payTo` and prices | identity instead of address history |
| Vouch | scores the recipient wallet (age, settlements) | a verifiable binding instead of heuristics |
| SendCheck, verify-before-pay | a card signed by the service itself | identity from public registries, not from the service |
| PaySentry | allow-lists kept by the buyer | no manual list |

## Development

```sh
npm ci
npm test                 # unit tests
npm run typecheck
npm run api              # the API (needs .env, see .env.example)
npx tsx scripts/smoke.ts https://api.paidcheck.dev weather.paidcheck.eth
npx tsx scripts/check-payee.ts https://api.paidcheck.dev/fixtures/impostor/weather   # local check, no payment
```

Deployment: one API instance per operator key (it is the only writer of its Sepolia and
Hedera transactions), behind Caddy for TLS; the public page is the static `packages/web/public`.

CI/CD (GitHub Actions):

- `ci`: on every push and pull request, `npm ci`, typecheck and the unit tests. The
  integration tests are not run there: they spend testnet gas with the operator key.
- `live`: after every push to main, every 6 hours and on demand, read-only checks of the
  deployed service with no keys and no payments: `/health`, `/check` answers 402 with a Hedera
  testnet requirement and the payment-identifier extension, the page loads, and the book has
  real revenue lines.
- Deploy is manual on purpose: the operator key and the deploy key stay on the host, never in
  CI secrets. On the host: `git pull`, `npm ci` with the API stopped if dependencies changed,
  then `systemctl restart paidcheck-api`.

## How this was built (use of AI)

Built during the hackathon by n0ctr1. Claude Code (Anthropic) was used to write the code and
the tests. The architecture, the implementation ideas and the key decisions are mine: what
paidcheck does, how it is split into packages, the check rules and tiers, the economics, and
which standards are used for what. AI sped up the development; I reviewed and ran everything
and checked every on-chain step against the chain.

The spec was written before the first line of code and used as the working brief for the
assistant: [docs/spec.md](docs/spec.md) is its English version. No other AI tools were used.
Libraries are listed in each `package.json`.

## License

MIT, see [LICENSE](LICENSE).
