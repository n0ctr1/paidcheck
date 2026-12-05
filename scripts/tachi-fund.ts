/**
 * Funds the buyer agent's Tachi key with gas, once (docs.tachibtc.com/tutorial):
 *   1. a P2WPKH signet wallet from TACHI_MNEMONIC (fund its first address from
 *      https://faucet.tachibtc.com/signet) deposits into a Taurus Vault on Bitcoin signet,
 *   2. a TxDeposit onboards the same amount as a VTXO on the Tachi ledger, owned by the
 *      wallet's first key; EVM gas is paid in sats from that VTXO.
 * The agent's EVM key is that same key (m/84'/1'/0'/0/0); put it in TACHI_PRIVATE_KEY (the
 * script prints whether it matches). State in data/tachi-state.json: deposits are not
 * idempotent, so a finished step is never sent again.
 *   npx tsx scripts/tachi-fund.ts [sats]
 */
import "dotenv/config";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { BIP32Factory } from "bip32";
import * as ecc from "@bitcoinerlab/secp256k1";
import bip39 from "bip39";
import { schnorr } from "@noble/curves/secp256k1";
import { BitcoinCoreRpcClient, WalletAggregator } from "@tachibtc/taurus-wallet-aggregator";
import { broadcastTachiTx, buildTachiTxDeposit, createVault, depositToVault, signTachiTx, vtxoIdFromDeposit, waitForVtxoCommit } from "@tachibtc/taurus-vault-core";
import { privateKeyToAccount } from "viem/accounts";
import { bytesToHex } from "viem";
import { TACHI_SIGNET_RPC } from "@paidcheck/tachi";

const FILE = "data/tachi-state.json";
const sats = BigInt(process.argv[2] ?? "30000");
const mnemonic = process.env.TACHI_MNEMONIC?.trim();
if (!mnemonic) throw new Error("TACHI_MNEMONIC is not set");
const st: Record<string, string> = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
const save = () => { mkdirSync("data", { recursive: true }); writeFileSync(FILE, JSON.stringify(st, null, 2)); };

const node = BIP32Factory(ecc).fromSeed(bip39.mnemonicToSeedSync(mnemonic)).derivePath("m/84'/1'/0'/0/0");
const priv = Uint8Array.from(node.privateKey!);
const xOnly = Buffer.from(schnorr.getPublicKey(priv));
const evm = privateKeyToAccount(bytesToHex(priv)).address;
const configured = process.env.TACHI_PRIVATE_KEY ? privateKeyToAccount(`0x${process.env.TACHI_PRIVATE_KEY.replace(/^0x/, "")}`).address : null;
console.log(`agent key: EVM ${evm}, x-only ${xOnly.toString("hex")}; TACHI_PRIVATE_KEY ${configured === evm ? "matches" : "is not this key"}`);

const rpc = new BitcoinCoreRpcClient({ url: `${TACHI_SIGNET_RPC}/` });
const wallet = WalletAggregator.fromMnemonic(mnemonic, { network: "signet", rpc }).addAccount({ addressType: "p2wpkh" });
if (!st.depositTxid) {
  // The hosted node allows one UTXO scan at a time ("Scan already in progress"): retry.
  for (let i = 0; ; i++) {
    try { await wallet.sync(); break; } catch (e) { if (i >= 8) throw e; await new Promise((ok) => setTimeout(ok, 20_000)); }
  }
  console.log(`signet wallet ${wallet.receiveAddress}: ${wallet.balance.confirmed} sats confirmed`);
  const vault = await createVault({ network: "signet", userWallet: wallet, validators: { endpoint: `${TACHI_SIGNET_RPC}/tachi_validators` } });
  const d = await depositToVault({ vault, userWallet: wallet, rpc, amountSats: sats, feeRateSatVb: 2 });
  Object.assign(st, { vault: vault.p2tr.address, depositTxid: d.txid, amountSats: String(d.amountSats) });
  save();
  console.log(`deposit into vault ${vault.p2tr.address}: https://mempool.space/signet/tx/${d.txid}`);
}
if (!st.ledgerVtxo) {
  const signer = { publicKey: Buffer.from(node.publicKey), signSchnorr: (h: Uint8Array) => Buffer.from(schnorr.sign(h, priv)), sign: () => { throw new Error("ECDSA is not used for a TxDeposit"); } };
  // "fee below minimum" without a fee: tachi_feeEstimate reports min_fee_sat 1.
  const tx = await signTachiTx(buildTachiTxDeposit({ userXOnly: xOnly, amountSats: BigInt(st.amountSats), nonce: 0n, feeSats: 2n }), signer);
  await broadcastTachiTx(tx, { url: `${TACHI_SIGNET_RPC}/tachi_txBroadcastSync` });
  const id = vtxoIdFromDeposit(tx, 0);
  await waitForVtxoCommit(id, { baseUrl: TACHI_SIGNET_RPC });
  st.ledgerVtxo = id.toString("hex");
  save();
}
console.log(`ledger VTXO ${st.ledgerVtxo}: gas for ${evm}`);
