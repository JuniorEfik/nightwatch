import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface IdempotencyEntry<T = unknown> {
  key: string;
  status: "pending" | "done";
  updatedAt: string;
  result?: T;
}

export class IdempotencyLedger {
  private readonly filePath: string;
  private entries: Map<string, IdempotencyEntry>;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.entries = new Map();
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, IdempotencyEntry>;
    this.entries = new Map(Object.entries(raw));
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.entries.entries()), null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  get<T = unknown>(key: string): IdempotencyEntry<T> | undefined {
    return this.entries.get(key) as IdempotencyEntry<T> | undefined;
  }

  isDone(key: string): boolean {
    return this.entries.get(key)?.status === "done";
  }

  claim(key: string): boolean {
    const existing = this.entries.get(key);
    if (existing) return false;
    this.entries.set(key, {
      key,
      status: "pending",
      updatedAt: new Date().toISOString()
    });
    this.persist();
    return true;
  }

  complete<T>(key: string, result: T): void {
    this.entries.set(key, {
      key,
      status: "done",
      updatedAt: new Date().toISOString(),
      result
    });
    this.persist();
  }

  release(key: string): void {
    const existing = this.entries.get(key);
    if (existing && existing.status === "pending") {
      this.entries.delete(key);
      this.persist();
    }
  }
}
