/**
 * Sends EVM transactions on Tachi. Tachi transactions are not Ethereum transactions: they are
 * built with the Tachi SDK, signed with BIP-340 Schnorr by the sender's x-only key, and pay gas
 * in sats from the sender's VTXOs ("Your inputs must cover your outputs ... plus
 * gasLimit x gasPrice / 1000 sats", docs.tachibtc.com/evm). Change goes back to the sender.
 * A failed transaction still costs gas, so every send reads the receipt status.
 */
import { TachiClient, buildCallTx, buildDeployTx, evmTxHash, maxGasFeeSats, signEVMTx, type EVMReceipt } from "@tachibtc/tachi-sdk-ts";
import { schnorr } from "@noble/curves/secp256k1";
import { hexToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const TACHI_SIGNET_RPC = "https://rpc-signet.tachibtc.com";
export const TACHI_SIGNET_EXPLORER = "https://signet.tachibtcscan.com";

export class Tachi {
  readonly client: TachiClient;
  readonly pubKey: string;
  /** The sender's EVM address: "the standard Ethereum address of the same secp256k1 key". */
  readonly address: Hex;

  constructor(private readonly privateKey: Hex, baseUrl = TACHI_SIGNET_RPC) {
    this.client = new TachiClient({ baseUrl });
    this.pubKey = Buffer.from(schnorr.getPublicKey(hexToBytes(privateKey))).toString("hex");
    this.address = privateKeyToAccount(privateKey).address;
  }

  private async coins() {
    const { vtxos } = await this.client.getAddressVtxos(this.pubKey);
    const free = vtxos.filter((v) => !v.spent && !v.locked);
    return { ids: free.map((v) => v.id), total: free.reduce((s, v) => s + BigInt(v.amount), 0n) };
  }

  async balanceSats() {
    return (await this.coins()).total;
  }

  async deploy(initCode: Hex, gasLimit = 900_000n) {
    return this.send((c) => buildDeployTx({ ...c, initCode, gasLimit }), gasLimit);
  }

  async call(to: Hex, data: Hex, gasLimit = 200_000n) {
    return this.send((c) => buildCallTx({ ...c, to, data, gasLimit }), gasLimit);
  }

  private async send(build: (c: { inputs: string[]; outputs: { owner: string; amount: bigint }[]; pubKey: string; nonce: bigint }) => ReturnType<typeof buildCallTx>, gasLimit: bigint) {
    const coins = await this.coins();
    const fee = maxGasFeeSats({ gasLimit, gasPrice: 1n });
    if (coins.total < fee + 1n) throw new Error(`Tachi: ${coins.total} sats in VTXOs, need ${fee} for gas`);
    const nonce = await this.client.getEvmNonce(this.pubKey);
    const tx = await signEVMTx(build({ inputs: coins.ids, outputs: [{ owner: this.pubKey, amount: coins.total - fee }], pubKey: this.pubKey, nonce }), (h) => schnorr.sign(h, hexToBytes(this.privateKey)));
    const hash = await evmTxHash(tx);
    const sent = await this.client.sendEvmTx(tx);
    const code = (sent as { result?: { code?: number; log?: string } }).result?.code;
    if (code) throw new Error(`Tachi rejected ${hash}: ${(sent as { result?: { log?: string } }).result?.log}`);
    return { hash, receipt: await this.receipt(hash) };
  }

  async receipt(hash: string): Promise<EVMReceipt> {
    for (let i = 0; i < 60; i++) {
      const r = await this.client.getEvmReceipt(hash).catch(() => null);
      if (r) return r;
      await new Promise((ok) => setTimeout(ok, 2000));
    }
    throw new Error(`Tachi: no receipt for ${hash} after 2 min`);
  }

  async read(to: Hex, data: Hex, from?: Hex) {
    return this.client.evmCall({ to, data, from });
  }
}

export const txUrl = (hash: string) => `${TACHI_SIGNET_EXPLORER}/tx/${hash.replace(/^0x/, "")}`;
export const addressUrl = (a: string) => `${TACHI_SIGNET_EXPLORER}/address/${a}`;
