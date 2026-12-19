import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface PrIntentRecord {
  taskId: string;
  branchName: string;
  baseBranch: string;
  title: string;
  body: string;
  status: "intent_recorded" | "draft" | "failed";
  githubPrId?: string;
  githubPrNumber?: number;
  githubPrUrl?: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export class FilePrIntentStore {
  private readonly filePath: string;
  private records: Map<string, PrIntentRecord>;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.records = new Map();
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, PrIntentRecord>;
    this.records = new Map(Object.entries(parsed));
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.records.entries()), null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  get(taskId: string): PrIntentRecord | undefined {
    return this.records.get(taskId);
  }

  save(record: PrIntentRecord): void {
    this.records.set(record.taskId, record);
    this.persist();
  }

  list(): PrIntentRecord[] {
    return [...this.records.values()];
  }
}
