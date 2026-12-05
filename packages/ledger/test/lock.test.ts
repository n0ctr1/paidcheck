import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setHcsLockDir, submitOnce, type Hcs } from "../src/hcs.js";

/** Two writers that do not share memory (two processes): separate Hcs objects, a lagging mirror. */
function writer(log: string[]) {
  return {
    findByKey: async () => null,
    submit: async (_t: string, m: { k: string }) => {
      log.push(m.k);
      await new Promise((r) => setTimeout(r, 50));
      return { topicId: "0.0.1", sequence: String(log.length), txId: "x" };
    },
  } as unknown as Hcs;
}
const line = { v: 1, k: "probe:1:purchase", t: "cost", tag: "operational", item: "probe.purchase", amt: "1", unit: "USDC", usd: "1" } as never;

describe("submitOnce across processes", () => {
  afterEach(() => setHcsLockDir(undefined));

  it("with a shared lock dir, one line per key even when the mirror shows neither yet", async () => {
    setHcsLockDir(await mkdtemp(join(tmpdir(), "pc-locks-")));
    const log: string[] = [];
    const [a, b] = await Promise.all([
      submitOnce(writer(log), "0.0.1", line, undefined, async () => {}),
      submitOnce(writer(log), "0.0.1", line, undefined, async () => {}),
    ]);
    expect(log).toHaveLength(1);
    expect(a.sequence).toBe(b.sequence);
  });

  it("without it (as before), both would write: the case the lock exists for", async () => {
    const log: string[] = [];
    await Promise.all([
      submitOnce(writer(log), "0.0.1", line, undefined, async () => {}),
      submitOnce(writer(log), "0.0.1", line, undefined, async () => {}),
    ]);
    expect(log).toHaveLength(2);
  });
});
