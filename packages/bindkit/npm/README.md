# paidcheck-bindkit

Gives your x402 seller agent a payee identity that buyers can check, in one command:

- `<label>.paidcheck.eth` on ENSv2 (Sepolia) with your endpoint, your Hedera account (ENSIP-28,
  signed consent) and your payment preference (ENSIP-31);
- an ERC-8004 agent on Hedera testnet, transferred to you;
- an ERC-8478 delegation from your agent wallet to your `payTo`, so `/check` answers `bound`.

Your private key is read from an environment variable and never leaves this process: the CLI
only sends signatures. The mint is paid over x402 in testnet USDC (quote first, about $0.60).

```sh
export SELLER_PRIVATE_KEY=0x...   # ECDSA key of a Hedera testnet account with an EVM alias
npx paidcheck-bindkit mint --label myagent --endpoint https://my-agent.example/paid --account 0.0.1234567
```

Requirements: Node 22+, an ECDSA Hedera testnet account with an EVM alias, associated with
testnet USDC 0.0.429274 and holding the quote (https://faucet.circle.com). The CLI checks all
of this before paying.

More: https://paidcheck.dev and https://github.com/n0ctr1/paidcheck#sellers
