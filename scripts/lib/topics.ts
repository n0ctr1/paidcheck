import { readFile, writeFile, mkdir } from "node:fs/promises";

const FILE = "deployments/hedera-testnet.json";

export interface Topics {
  ledger: string;
  verdicts: string;
}

/** Topic ids live next to the other Hedera deployment facts. */
export async function readTopics(): Promise<Topics | null> {
  const d = await readFile(FILE, "utf8").then(JSON.parse).catch(() => ({}));
  return d.topics?.ledger && d.topics?.verdicts ? d.topics : null;
}

export async function writeTopics(t: Topics) {
  const d = await readFile(FILE, "utf8").then(JSON.parse).catch(() => ({}));
  await mkdir("deployments", { recursive: true });
  await writeFile(FILE, JSON.stringify({ ...d, topics: t }, null, 2) + "\n");
}
