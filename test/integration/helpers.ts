import { BaseError, ContractFunctionRevertedError, type Abi, type Account, type Address, type Chain, type PublicClient, type Transport } from "viem";

export interface Revert {
  name: string;
  args: readonly unknown[];
}

/**
 * Simulates a call as `account`. Returns the decoded revert (custom error, or
 * { name: "Error", args: [reason] } for require strings), or null if the call would succeed.
 */
export async function revertOf(
  pc: PublicClient<Transport, Chain>,
  account: Account | Address,
  address: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[],
): Promise<Revert | null> {
  try {
    await pc.simulateContract({ address, abi, functionName, args, account } as never);
    return null;
  } catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    if (r instanceof ContractFunctionRevertedError) {
      if (r.data) return { name: r.data.errorName, args: (r.data.args ?? []) as readonly unknown[] };
      if (r.reason) return { name: "Error", args: [r.reason] };
      return { name: "unknown", args: [r.signature ?? r.shortMessage] };
    }
    throw e;
  }
}
