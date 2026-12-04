import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { keccak256, toHex } from "viem";
import type { MintInput, MintJob } from "./types.js";

/** One JSON file per job; every write is atomic (temp file + rename). */
export class JobStore {
  constructor(readonly dir: string) {}

  /** One job per (name, seller): resubmitting the same request resumes the same job. */
  static jobId(name: string, sellerEvm: string) {
    return keccak256(toHex(`${name}|${sellerEvm.toLowerCase()}`)).slice(2, 18);
  }

  async get(id: string): Promise<MintJob | null> {
    if (!/^[0-9a-f]{16}$/.test(id)) return null;
    return readFile(join(this.dir, `${id}.json`), "utf8").then(JSON.parse).catch(() => null);
  }

  async save(job: MintJob): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    job.updatedAt = new Date().toISOString();
    const file = join(this.dir, `${job.id}.json`);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(job, null, 2));
    await rename(tmp, file);
  }

  async create(name: string, input: MintInput): Promise<MintJob> {
    const id = JobStore.jobId(name, input.seller.evm);
    const existing = await this.get(id);
    if (existing) return existing;
    const now = new Date().toISOString();
    const job: MintJob = { id, createdAt: now, updatedAt: now, status: "preparing", input, name, txs: {}, hcs: {} };
    await this.save(job);
    return job;
  }

  async list(): Promise<MintJob[]> {
    const files = await readdir(this.dir).catch(() => [] as string[]);
    const jobs = await Promise.all(files.filter((f) => /^[0-9a-f]{16}\.json$/.test(f)).map((f) => this.get(f.slice(0, 16))));
    return jobs.filter((j): j is MintJob => !!j);
  }
}
