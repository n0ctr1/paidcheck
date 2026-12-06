# paidcheck: spec

This is the brief written by n0ctr1 on Dec 3, 2026, before the first line of code, and kept
as the working spec for the coding assistant (Claude Code) through the hackathon. It is an
English translation of the original; personal notes are left out. It records the plan as it
was, including open questions that were answered later. Where the build differs, the README
describes what was actually built.

## Summary and goal

paidcheck gives x402 agents on Hedera a verifiable identity in one paid call (an ENS name, an
ERC-8004 entry and a binding to the payout wallet), then checks that identity before every
payment and removes the mark if the binding breaks.

**The buyer's problem.** An agent takes the payee address from the same HTTP response that
anyone can tamper with. According to the authors of [ERC-8478](https://eips.ethereum.org/EIPS/eip-8478),
out of 5,591 agents with x402 only 5 had a `payTo` that matched the agent's wallet.

**The seller's problem, the main one for the business.** There is nothing to check until the
seller has an identity. Building one today means five standards and two networks: an ENS name
with ENSIP-25/26/28/31 on Sepolia, an ERC-8004 entry, an ERC-8478 delegation to a Hedera
account. The hackathon Discord already asks how to store an endpoint and a Hedera account ID
in ENS, and Hedera gives extra points for on-chain agent identity (ERC-8004 / HCS-14) in both
of its tracks.

**The solution, a loop of three parts:**

1. `/mint`: one x402 call on Hedera, and the agent gets a subname `<name>.paidcheck.eth` with
   all records, an ERC-8004 entry on Hedera and a `payTo` binding. Keys never leave the
   seller: it only signs consents.
2. `/check`: a payee check before signing, with a report in the ERC-8481 format.
3. Watch: paidcheck rechecks the identities it issued; if a seller changes `payTo` without
   updating the binding, the `bound` mark in its ENS records disappears at once.

**Positioning.** Toll already checks payees by ERC-8478, but for Robinhood Chain and Solana,
without ENS. HOL Registry Broker gives Hedera agents HCS-10 and ERC-8004, but without ENS and
without a `payTo` binding. paidcheck is an ENS-native identity for paying agents on Hedera:
issue, check, revoke.

**Hackathon goal:** as many prizes as possible with one project. Deadline Dec 6, 2026, 12:00.

| Track | Pool | Why it fits |
| --- | --- | --- |
| ENS · AI Agents with ENSv2 | $5,000 | covers almost every point of the track description: a fleet as a name subtree, Enhanced Access Control, MCP/A2A in records, a link to the agent registry, accounts with signed consent, payment preferences |
| Hedera · Most Profitable Agent | $7,000 | `/mint` is sold to hackathon teams that need the identity bonus points; the agent pays its own gas and HCS |
| Tachi · Agentic App on Bitcoin | $1,750 | optional: a contract that rejects a payment to an unbound `payTo` |

## How it works

(The original had a flow diagram here: issuing, checking and revoking an identity.)

The seller pays for `/mint` and gets an identity in ENS and ERC-8004. The buyer asks `/check`
before signing and pays only a bound payee. Watch keeps the `bound` mark honest, and every
issue, check and revocation is written to HCS.

**Demo scenario** (test services are openly labeled as fixtures; their payments do not count
as revenue):

1. A new seller agent gets `weather.paidcheck.eth` with one command: its records are visible
   in the ENS explorer, the ERC-8004 entry and the `/mint` payment on HashScan.
2. A buyer with the SDK pays it: `/check` returns `bound`.
3. An impostor serves the same metadata with its own `payTo`: `mismatch`, the SDK does not sign.
4. The seller changes `payTo` without updating the binding: watch removes `bound` in ENS within
   seconds, and it shows in the explorer.
5. A public page: the `paidcheck.eth` subtree with the agents of hackathon teams, and the book
   of revenue and costs.

## Issuing an identity (`/mint`)

`/mint` is the main source of revenue and the strongest part for the ENS track. One call does
what would otherwise take a team half a day.

| Step | What the agent gets | Standard |
| --- | --- | --- |
| 1 | subname `<name>.paidcheck.eth` on ENSv2 on Sepolia | ENSv2 |
| 2 | records `agent-context`, `agent-endpoint`[mcp\|a2a\|web] (the x402 endpoint goes under web) | ENSIP-26 |
| 3 | an entry in the ERC-8004 registry on Hedera Testnet + a link from the name to it | ERC-8004, ENSIP-25 |
| 4 | the list of accounts with signed consent, including the EVM address of the Hedera account | ENSIP-28 |
| 5 | payment preferences: a binary payment-preference data record with one ERC-7930 address: chain 296 + the EVM address of the USDC token 0.0.429274 | ENSIP-31 |
| 6 | a delegation to a `payTo` of the form `0.0.x` | ERC-8478 |
| 7 | its own resolver per subname (on a shared resolver EAC roles are not split by name) and roles by key: the agent edits its own records; paidcheck keeps only the role for the `bound` record | ENSv2 EAC |

**Keys stay with the seller.** A local CLI, `bindkit`, collects three signatures from the agent
wallet (the ERC-8004 wallet, the ENSIP-28 consent, the ERC-8478 delegation) and sends them to
`/mint` with the x402 payment. paidcheck only pays gas and writes records, and hands the
ERC-8004 entry over to the owner.

**Seller requirement: an ECDSA Hedera account with an alias.** Only such an account has an EVM
address that signs EIP-712; long-zero and ED25519 accounts can give neither the ENSIP-28
consent nor the ERC-8478 delegation. `bindkit` checks this before payment. Registering a
`.eth` in ENSv2 is commit/reveal (at least 60 s) paid in ERC-20 (MockUSDC on Sepolia);
subnames live in a separate UserRegistry for `paidcheck.eth`.

**Fleet evolution (P2).** The ENS track description suggests a loop that prunes weak agents
and regrows the fleet. In paidcheck this is natural: a subname that lost its binding and did
not restore it within N hours becomes `retired`, and paidcheck's own probing agents live as
`probe-NN.paidcheck.eth` and are replaced if they go negative.

## Checks

The core is the identity checks before payment (I1-I5): chain reads, deterministic and almost
free. The checks after payment (P1-P4) need a real purchase and run on request. No LLM takes
part in the verdict.

| ID | Check | Basis | When |
| --- | --- | --- | --- |
| I1 | The endpoint is in the `services` of the agent registration; `payTo` = the agent wallet or covered by a valid delegation | ERC-8004 + ERC-8478 | before payment |
| I2 | The service's ENS name points to the same registry entry | ENSIP-25 | before payment |
| I3 | The endpoint address is in the name's agent records | ENSIP-26 | before payment |
| I4 | `payTo` is among the name's accounts with signed consent | ENSIP-28 | before payment |
| I5 | The network and token of the 402 match the name's payment preferences | ENSIP-31 | before payment |
| P1 | Exactly the amount in the 402 was debited | mirror node / explorer | after payment |
| P2 | A 2xx answer came within the timeout after payment | HTTP | after payment |
| P3 | Retrying the request does not create a second debit | mirror node / explorer | after payment |
| P4 | Settlement went through and the money reached the checked `payTo` | mirror node / explorer | after payment |
| D1 | Latency and uptime (soft, not part of the verdict) | probes | after payment |

**Hedera is paidcheck's extension.** By ERC-8478 the rule "`payTo` = agent wallet" only works
for EVM networks. A Hedera account is linked to an identity only through an EIP-712
delegation from the agent wallet that names `payTo`, the network and the token. paidcheck
checks such a binding and gives sellers a tool to issue it.

**Why identity, not address history.** Monitoring `payTo` changes is noisy:
[tryfrisk](https://dev.to/jiangw2718i/a-changed-payto-address-is-not-a-honeypot-272-payto-changes-13-lookalikes-zero-proof-1jb)
recorded 272 changes and 13 lookalike addresses in a month, but not one proven case. A binding
to an identity gives yes/no with proof, not a suspicion.

## Outcomes and verdict format

The I1 outcome is taken from ERC-8478 unchanged, so that any other checker by the standard
gives the same answer. The ENS checks add their own outcomes, and the final tier tells the
SDK whether to sign the payment.

| Tier | Outcomes | What the SDK does |
| --- | --- | --- |
| `bound` | `verified-wallet`, `verified-delegation` or `ens-verified`; no P1-P4 failures | signs |
| `unbound` | `no-identity`, `owner-only`, `endpoint-unlisted`, `no-agent-wallet`, `ens-unlinked` | buyer policy: a limit or a refusal |
| `mismatch` | `mismatch`, `invalid-delegation`, `ens-mismatch` or a P1, P3, P4 failure | does not sign |
| `not-read` | the read failed or the verdict is stale | never counts as checked |

**Freshness.** A verdict records the block at which the registry and ENS were read. Older than
a set window: check again, otherwise `not-read`. The principle from presign: no fresh data, no
green light.

**`/check` answer format:**

```json
{
  "resource": "https://weather.example/v1/now",
  "payTo": "0.0.1234567",
  "network": "hedera:testnet",
  "tier": "bound",
  "outcomes": {
    "erc8478": "verified-delegation",
    "ens": "ens-verified"
  },
  "identity": {
    "ens": "weather.paidcheck.eth",
    "registry": "eip155:11155111:0x...",
    "agentId": "42"
  },
  "readAt": {"chain": "eip155:11155111", "block": 0},
  "hcsRef": "<topic id>/<sequence number>"
}
```

Every outcome can be rechecked independently at the same block without trusting paidcheck.
For the judges: run the 18 test vectors from ERC-8478 as proof that the implementation matches
the standard.

## The agent's economics

Revenue comes from `/mint`: sellers pay for it, and every issue costs more than its gas.
`/check` costs paidcheck almost nothing and gives a clean margin. So the agent is profitable
on every operation and earns from hackathon teams from day one instead of waiting for someone
to integrate the SDK.

**Revenue**

| Endpoint | Who pays | Starting price |
| --- | --- | --- |
| `/mint`: turnkey agent identity | hackathon teams and any sellers on Hedera | $0.50 + actual gas |
| `/rebind`: update the binding after a `payTo` change | the same sellers | $0.10 |
| `/check`: payee check | buyer agents via the SDK or MCP | $0.001 |
| `/probe`: a probe after payment | buyers before large payments | service price + 50% |

**Costs**

| Item | How it is paid | Estimate |
| --- | --- | --- |
| ENSv2 gas on Sepolia (subname, records, roles) | ETH from the agent wallet, at a rate written to the ledger | measure on the first issue |
| ERC-8004 gas on Hedera | HBAR from the agent balance | fractions of a cent |
| HCS messages | HBAR | fractions of a cent |
| Test purchases for `/probe` | x402, covered by the buyer's payment | service price |
| Hosting | off chain, disclosed in the ledger | $0-5 |

Adaptive `/mint` price: a fixed margin plus gas measured at issue time. If gas gets more
expensive the price rises, and an issue never runs at a loss.

**Adaptive behavior** (the "Adaptive agent" bonus):

- the background catalog scan runs only from accumulated profit;
- demand for `/check` on a service grows: its verdict is refreshed more often;
- balance below a minimum: the agent stops writing optional things to HCS and scanning;
- balance exhausted: a clean shutdown and a final record in HCS.

**Ledger of revenue and costs.** Every operation is a separate message in the agent's HCS
topic: type (revenue / cost / seed), amount, token, counterparty, transaction id, the HBAR/USD
rate with its source and time. Before paying again the agent checks whether the payment
already went through. The starting deposit is a separate `seed` line, not revenue. Payments
from test fixtures are tagged `fixture` and are not counted as revenue.

## Integrations

ERC-8004 and ENS are the identity sources; Hedera is the economy, payments and the ledger.
The registry and the payment can be on different networks: ERC-8478 names the registry by
CAIP-10, so the identity can live on Sepolia while the payment goes on Hedera.

**ERC-8004 + ERC-8478**

- Read `extra.erc8004` from the x402 requirement: `registry`, `agentId`, `delegation`.
- Read the registry and the registration file at one block; ten delegation rules; nine outcomes.
- Run the test vectors from ERC-8478.
- Register paidcheck itself in ERC-8004: the "on-chain identity" bonus at Hedera.

**ENS** (Sepolia required, mainnet a bonus)

- ENSIP-25: check the link from the name to the registry entry (text record
  `agent-registration[<registry>][<agentId>]`).
- ENSIP-26: agent records, the service endpoints for I3.
- ENSIP-28: the name's accounts with signed consent for I4, including the Hedera account.
- ENSIP-31: payment preferences for I5.
- Its own name `paidcheck.eth` with all these records: paidcheck passes its own check.
- Subnames for services that went through `/bind`: `weather.paidcheck.eth` and so on. Rights
  to a subname's records can be delegated to the seller through Enhanced Access Control.

**Hedera**

- The agent's own account; all revenue and costs are on it.
- x402 both ways: `@x402/hedera` + the Blocky402 facilitator (testnet and mainnet).
- HCS: a ledger topic and a verdict topic.
- The mirror node is the source of truth for P1, P3, P4.

**The Hedera profile of the check**, paidcheck's main technical novelty:

- The ERC-8004 registry is also deployed on Hedera Testnet, so identity, payment and ledger
  can live on one network. For Hedera's judges this is cleaner than a registry on Sepolia.
- In x402 a Hedera payment goes to an account of the form `0.0.x`, while ERC-8004 and ENSIP-28
  store EVM addresses. paidcheck maps them through the mirror node (the account's EVM address)
  and so can apply the rule "`payTo` = agent wallet" to Hedera, not only delegation.
- ENSIP-28 addresses accounts by EVM chain ID (`accounts[<chain-id>]`). For Hedera that is the
  chain ID of its EVM layer and the account's EVM address: the same mirror-node bridge.
- Write this up as a short "Hedera profile for ERC-8478" in the README and propose it in the
  standard's discussion.

**Report format: ERC-8481.** The same author published the draft
[ERC-8481: Agent Pre-Sign Risk Report](https://eips.ethereum.org/EIPS/eip-8481): a signed
report about a signing request, where for x402 `payTo` is compared with the agent wallet and
each finding is either read or not read. `/check` returns a report in this format, and the
`bound` / `mismatch` tier is computed by the buyer's SDK, as the standard requires: the report
has no verdict, the consumer applies the policy. paidcheck also registers in ERC-8004 as a
report source.

**Tachi** (only if time is left)

- A contract on Signet that rejects an agent's payment to an unbound `payTo`. Tachi lists
  exactly this scenario among its examples: show an allowed and a rejected action.

Before writing code, verify: the ERC-8004 registry address on Sepolia, the exact keys of
ENSIP-26/28/31, how to write a Hedera account into ENS, and whether ENSv2 is deployed on
Sepolia.

## Catalog scan, organic traffic and related work

An identity check needs no payment, so paidcheck can run I1-I5 over every live x402 service
on any network. The result is a public report, "how many x402 services can be tied to an
identity", like the measurement in ERC-8478 but over catalogs and with ENS. Paid probes only
on request.

**Where to find services**

| Source | What it gives |
| --- | --- |
| [CDP Bazaar](https://docs.cdp.coinbase.com/x402/buyer/discover-services) | Coinbase's catalog, a public API without a key, and MCP |
| [x402 Bazaar spec](https://docs.x402.org/extensions/bazaar.md) | `/discovery/resources` at any facilitator with this extension; check Blocky402 |
| [x402-list](https://mcpservers.org/servers/x402-list-com-api) | 600+ services, free read API |
| [x402.direct](https://clawhub.ai/JovannyEspinal/skills/x402-direct) | a free list with a network filter |
| The ERC-8004 registry | agents with declared endpoints: their 402 can be checked against the identity at once |
| Hedera: [ClawPay](https://clawhub.ai/emadqureshikhi/clawpay-hedera), [AgentGate](https://github.com/spreadzp/agentgate), the hackathon Discord | services that can be paid on Hedera |

**Where to list paidcheck**

- [HOL Registry Broker](https://hol.org/blog/registry-broker-alpha): an agent registry on
  Hedera that indexes x402 Bazaar and ERC-8004; also the "discoverable through a catalog" bonus
- The ERC-8004 registry: paidcheck itself as an agent
- ClawPay: an agent registry on Hedera testnet
- x402-list: manual moderation; no Hedera, needs its own domain and an endpoint on Base
- Lists for people: [awesome-agentic-commerce](https://raw.githubusercontent.com/Merit-Systems/awesome-agentic-commerce/master/README.md),
  [awesome-erc8004](https://github.com/sudeepb02/awesome-erc8004), x402.org/ecosystem, through PRs
- The ERC-8478 discussion on Ethereum Magicians: say there is an open implementation with an
  ENS extension
- MCP catalogs, for paidcheck's MCP server

There will be little organic traffic in three days, but even one payment from an unknown agent
found through a catalog is a strong argument for the judges. Submit the listings right after
`/check` goes live.

**Related work: payee checks and x402 monitoring**

| Project | What its verdict rests on | How paidcheck differs |
| --- | --- | --- |
| [ERC-8478](https://eips.ethereum.org/EIPS/eip-8478) (draft) | a standard binding `payTo` to ERC-8004; no implementation, ENS or Hedera in the text | a checker implementation + an extension to ENS and Hedera |
| [x402-list](https://mcpservers.org/servers/x402-list-com-api) | uptime, 402 checks, `payTo` and price history, a paid check for $0.25 + the endpoint price; Base, Solana and others | a binding to identity instead of address history; Hedera |
| [Vouch](https://dev.to/vouch/x402-proves-payment-it-doesnt-prove-trust-so-we-built-vouch-2fen) | a score of the payee wallet: settlement history, wallet age, heuristics | a verifiable binding instead of heuristics |
| [SendCheck](https://mcpservers.org/es/servers/pennyforgeorg/sendcheck-verify), [verify-before-pay](https://socket.dev/npm/package/verify-before-pay) | checking an address and a signed service card before payment | identity from public registries (ERC-8004, ENS), not from the service's own data |
| [PaySentry](https://dev.to/mkmkkkkk/x402-v2-security-deep-dive-new-attack-vectors-in-ai-agent-payments-2cp2) | allowlists of payees kept by the buyer | no manual list needed |
| [ClawPay](https://clawhub.ai/emadqureshikhi/clawpay-hedera) | an agent registry on Hedera with mutual ratings | facts instead of ratings |
| ERC-8481 (draft, same author) | a pre-sign risk report format; the reference code is mostly an anchor contract and test vectors | not a competitor but paidcheck's output format; plus ENS, Hedera and a live service |
| Toll (t0ll.xyz), author of ERC-8478 and ERC-8481 | a live product: ERC-8478 payTo checks on every payment through its facilitator, the guardX402Fetch SDK, a seller registry, a badge, a pre-sign check, MCP; Robinhood Chain and Solana | the main competitor in mechanics; paidcheck differs only by ENS as the identity anchor and Hedera |
| HOL Registry Broker | registering Hedera agents: HCS-10 and an ERC-8004 entry on Base Sepolia | paidcheck has an ENS name with all records, a payTo binding and its check; HOL is also a catalog to register in |
| dinamic.eth, Ensemble / Adapter8004 (Unruggable) | turnkey ENS agents: subname + ERC-8004 + ENSIP-25/26 + MCP/A2A, already live on Ethereum/Base | they have no payment identity: ENSIP-28/31, an ERC-8478 payTo binding, Hedera, a check before payment and revocation |

Name the related work directly in the README. The main thesis: they all judge by indirect
signs or by the service's own data; paidcheck judges by a public identity under an open
standard. Risk: one of them adds ERC-8478 first; then the main difference is ENS and Hedera.

Sources checked Dec 3, 2026.

## Components

A TypeScript monorepo on npm workspaces and Hono, the same stack as presign. The most important
part is `binding`: pure functions without network access that pass the ERC-8478 test vectors.

| Package | What it does |
| --- | --- |
| `binding` | ERC-8478 rules and the ENS rules I2-I5 over already-read data; returns outcomes |
| `readers` | reading the ERC-8004 registry, the registration file and ENS records at one block; parsing the 402 |
| `prober` | a paid probe through x402 and the P1-P4 checks by the mirror node |
| `scorer` | outcomes to tier, freshness |
| `ledger` | verdicts, revenue and costs in HCS; reconcile-before-retry |
| `economy` | balance, scan budget, adaptive behavior |
| `api` | Hono: `/check`, `/probe`, `/bind` behind x402; free: `/health` and the scan report |
| `sdk` | a wrapper over the paying fetch: `withPaidcheck(wrapFetchWithPayment(fetch, signer))`; asks `/check` and does not sign `mismatch` |
| `mcp` | an MCP server: a `check_payee` tool |
| `bindkit` | a CLI for sellers: collects three signatures locally and calls /mint with an x402 payment; then the minter writes the ENSv2 subname, records, EAC roles and ERC-8004 on Hedera; watch rechecks issued identities and removes bound |
| `scanner` | catalog and registry scan, public report |
| `fixtures` | an honest service and an impostor for the demo, clearly labeled |
| `web` | a page: the scan report, the book of revenue and costs, HashScan links |

**`/mint` is the key to customers at the hackathon.** ENS track teams need a live ENS identity
for their agent, Hedera teams need the on-chain identity bonus. One `bindkit` command gives
them both, and every issue is outside revenue for paidcheck and a new agent in the
`paidcheck.eth` subtree.

## Submission checklist

Required by the tracks; without any of these the submission does not qualify.

**Hedera · Most Profitable Agent**

- The agent has its own Hedera account; it both earns and spends
- At least one payment for work from a counterparty not related to you
- At least one payment for its own inputs (probes, LLM)
- A ledger of revenue and costs for the demo period, transactions visible on HashScan
- README: setup, architecture, economic model
- A video under 5 minutes: the agent earns and spends

**ENS · AI Agents with ENSv2**

- Agent names registered on Sepolia or mainnet and resolving
- A working demo without hard-coded values
- A link to a live demo (a video alone is not enough)
- The README and video show how ENS improves agent identity and discovery

**Tachi · Agentic App on Bitcoin** (if we do it)

- A contract deployed on Bitcoin Signet through Tachi
- A working end-to-end scenario

**General**

- A public GitHub repo with commit history from the start of the hackathon (from scratch)
- A public page with a ranking and the book of revenue and costs
- The ETHGlobal submission before Dec 6, 12:00, with time left for the video and description

**Extra points** (most valuable for this project first): revenue from other teams' agents; a
ledger in HCS; mainnet with real revenue; discoverability through UCP or a catalog; on-chain
identity through ERC-8004 or HCS-14; an ENS name on mainnet.

## Priorities, risks, open questions

P0: without it there is no submission; P1: makes it strong; P2: only if P0 and P1 are done.
Most important: ship `/mint` and `bindkit` early and post in Discord; every issue to a team is
revenue and evidence for the judges.

| Priority | What |
| --- | --- |
| P0 | `paidcheck.eth` on ENSv2 on Sepolia; `minter`: subname + ENSIP-25/26/28/31 + EAC roles; ERC-8004 on Hedera Testnet |
| P0 | `bindkit` + `/mint` behind x402; the agent account + seed; `ledger` in HCS |
| P0 | `binding` by ERC-8478 + ENS rules; `/check`; `sdk`; fixtures for the honest service and the impostor |
| P0 | a live demo, a README with related work (Toll, HOL), a video, the submission |
| P1 | `watch` and removing `bound`; a Discord post; an MCP server; a public page of the subtree and the book |
| P1 | the Hedera profile (`0.0.x` to EVM address), the ERC-8478 test vectors; Hedera mainnet |
| P2 | fleet evolution, `/probe`, catalog scan, ENS mainnet, Tachi |

**Risks**

| Risk | What we do |
| --- | --- |
| Real services have no ERC-8004 and ENS records: almost all come out `unbound` | that is the scan's finding; `bindkit` turns the problem into a product |
| Not a single customer team | an early post with `bindkit`; a `bound` badge for one payment; if nothing by the evening of Dec 5, strengthen the ENS part |
| ERC-8478 is a draft and may change | pin the text version and vectors in the README |
| A related project adds ERC-8478 first | the difference rests on ENS and Hedera |
| No ENSv2 or ERC-8004 registry on Sepolia | find out at once; fallback: current ENS contracts and a registry on another testnet (CAIP-10 allows it) |
| Empty faucets (Circle USDC) | get testnet USDC, HBAR and Sepolia ETH in advance |
| "An ENS agent with ERC-8004" is the most expected submission in the ENS track, and such services already exist | present it not as "issuing ENS names" but as a payment identity: whom to pay and what happens if the binding breaks; the center of the demo is the caught impostor and the revocation of bound |

**Open questions** (as of Dec 3)

- Hedera: does testnet revenue count, or is mainnet needed?
- Hedera: do payments from other participants' agents count as outside revenue?
- ENS: is ENSv2 deployed on Sepolia; what is the standard way to store a Hedera account ID in
  ENSIP-28/31?
- ERC-8004: IdentityRegistry on Hedera Testnet and Sepolia is
  0x8004A818BFB912233c491871b3d84c89A494BD9e (verified; there is no registry on Hedera
  mainnet). Open: where are the ERC-8478 test vectors (`vectors.json`)?
- ETHGlobal: can one project compete for Hedera, ENS and Tachi at the same time?
- Hedera: the ERC-8004 registry address on Hedera Testnet and the chain ID of the EVM layer
  (testnet / mainnet), to verify against the erc-8004-contracts repository
- How the mirror node returns an account's EVM address (long-zero or ECDSA alias) and which one
  counts as "the agent wallet"
