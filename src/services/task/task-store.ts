import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { and, eq } from "drizzle-orm";
import type { Database } from "../../database/client.js";
import { engineeringTasks } from "../../database/schema/index.js";
import type { DiscoveredTask } from "../../shared/domain.js";
import type { TaskDedupeStore } from "../../integrations/github/poller.js";

interface StoredTaskRecord {
  taskId: string;
  repositoryId: string;
  source: string;
  externalReference: string;
  title: string;
  severity: string;
  initialRisk: string;
  evidenceRefs: string[];
  detectedAt: string;
}

export class FileTaskDedupeStore implements TaskDedupeStore {
  private readonly filePath: string;
  private records: Map<string, StoredTaskRecord>;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.records = new Map();
    this.load();
  }

  private keyOf(repositoryId: string, source: string, externalReference: string): string {
    return `${repositoryId}::${source}::${externalReference}`;
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as StoredTaskRecord[];
    for (const record of parsed) {
      this.records.set(
        this.keyOf(record.repositoryId, record.source, record.externalReference),
        record
      );
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.records.values()], null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  async hasProcessed(
    repositoryId: string,
    source: string,
    externalReference: string
  ): Promise<boolean> {
    return this.records.has(this.keyOf(repositoryId, source, externalReference));
  }

  async recordDiscovered(task: DiscoveredTask): Promise<void> {
    const key = this.keyOf(task.repositoryId, task.source, task.externalReference);
    if (this.records.has(key)) return;
    this.records.set(key, {
      taskId: task.taskId,
      repositoryId: task.repositoryId,
      source: task.source,
      externalReference: task.externalReference,
      title: task.title,
      severity: task.severity,
      initialRisk: task.initialRisk,
      evidenceRefs: task.evidenceRefs,
      detectedAt: task.detectedAt
    });
    this.persist();
  }
}

export class PostgresTaskDedupeStore implements TaskDedupeStore {
  private readonly db: Database;
  private readonly sessionId: string;

  constructor(db: Database, sessionId: string) {
    this.db = db;
    this.sessionId = sessionId;
  }

  async hasProcessed(
    repositoryId: string,
    source: "github_actions" | "sonarqube",
    externalReference: string
  ): Promise<boolean> {
    const rows = await this.db
      .select({ id: engineeringTasks.id })
      .from(engineeringTasks)
      .where(
        and(
          eq(engineeringTasks.repositoryId, repositoryId),
          eq(engineeringTasks.source, source),
          eq(engineeringTasks.externalReference, externalReference)
        )
      )
      .limit(1);
    return rows.length > 0;
  }

  async recordDiscovered(task: DiscoveredTask): Promise<void> {
    await this.db
      .insert(engineeringTasks)
      .values({
        id: task.taskId,
        sessionId: this.sessionId,
        repositoryId: task.repositoryId,
        source: task.source,
        externalReference: task.externalReference,
        title: task.title,
        description: task.failureSummary,
        severity: task.severity,
        riskLevel: task.initialRisk,
        status: "detected"
      })
      .onConflictDoNothing();
  }
}
