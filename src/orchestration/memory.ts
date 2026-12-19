import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";
import type { JsonObject, MemoryKind, MemoryScope } from "@future-agi/omega-memory";
import { redactSecrets } from "../logging/logger.js";

export interface MemoryFactInput {
  kind: MemoryKind;
  scope?: MemoryScope;
  content: string;
  tags: string[];
  importance: number;
  metadata?: JsonObject;
}

export class NightwatchMemory {
  readonly store: FileMemoryStore;
  private readonly repositoryTag: string;

  constructor(options: { dataDir: string; repositoryFullName: string }) {
    const memoryPath = join(options.dataDir, "memory", "omega-memory.json");
    mkdirSync(dirname(memoryPath), { recursive: true });
    this.store = new FileMemoryStore(memoryPath);
    this.repositoryTag = `repo:${options.repositoryFullName}`;
  }

  async remember(input: MemoryFactInput): Promise<string> {
    const record = await this.store.put({
      kind: input.kind,
      scope: input.scope ?? "global",
      content: redactSecrets(input.content).slice(0, 4000),
      tags: [this.repositoryTag, ...input.tags],
      importance: input.importance,
      ...(input.metadata ? { metadata: input.metadata } : {})
    });
    return record.id;
  }

  async recall(query: string, tags: string[] = [], limit = 5): Promise<string[]> {
    const results = await this.store.search({
      text: redactSecrets(query).slice(0, 1000),
      scopes: ["global"],
      tags: [this.repositoryTag, ...tags],
      limit
    });
    return results
      .map((result) => (result.record?.content ?? "").trim())
      .filter((content) => content.length > 0)
      .slice(0, limit);
  }
}
