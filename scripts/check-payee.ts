/**
 * Runs paidcheck's payee check locally against live chains, without the API:
 *   npx tsx scripts/check-payee.ts <x402 resource URL>                   (fetches its 402)
 *   npx tsx scripts/check-payee.ts --requirement '<accepts entry JSON>' <resource URL>
 */
import "dotenv/config";
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { checkRequirement, fetchPaymentRequired, hederaRegistryChains } from "@paidcheck/readers";

const args = process.argv.slice(2);
const ctx = {
  registryChains: hederaRegistryChains(),
  sepolia: createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL || undefined) }),
  hederaMirrorUrl: (process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com").replace(/\/$/, ""),
};
let reqs, resource: string;
if (args[0] === "--requirement") {
  reqs = [JSON.parse(args[1]!)];
  resource = args[2]!;
} else {
  const pr = await fetchPaymentRequired(args[0]!);
  reqs = pr.accepts;
  resource = pr.resourceUrl;
}
for (const r of reqs) console.log(JSON.stringify(await checkRequirement(ctx, r, resource), null, 2));
