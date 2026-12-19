import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeSync
} from "node:fs";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { z } from "zod";

export const SavedCheckpointSchema = z.object({
  workflowId: z.string(),
  workflowRunId: z.string(),
  taskId: z.string(),
  sessionId: z.string(),
  savedAt: z.string().datetime(),
  checkpoint: z.object({
    id: z.string(),
    phase: z.enum(["after_superstep", "waiting", "failed", "finished"]),
    superstep: z.number().int(),
    createdAt: z.string(),
    completedNodeIds: z.array(z.string()),
    scheduledNodeIds: z.array(z.string()),
    matchedEdgeIds: z.array(z.string()),
    nextNodeIds: z.array(z.string()),
    graphFingerprint: z.string().optional(),
    state: z.record(z.string(), z.unknown())
  })
});

export type SavedCheckpoint = z.infer<typeof SavedCheckpointSchema>;

export interface CheckpointStoreOptions {
  baseDir: string;
  fsync?: boolean;
}

export class CheckpointStore {
  private readonly baseDir: string;
  private readonly fsyncEnabled: boolean;

  constructor(options: CheckpointStoreOptions) {
    this.baseDir = options.baseDir;
    this.fsyncEnabled = options.fsync ?? true;
  }

  private checkpointDir(): string {
    return join(this.baseDir, "checkpoints");
  }

  filePathFor(taskId: string): string {
    return join(this.checkpointDir(), `${sanitizeId(taskId)}.json`);
  }

  historyPathFor(taskId: string): string {
    return join(this.checkpointDir(), `${sanitizeId(taskId)}.history.jsonl`);
  }

  save(input: {
    workflowId: string;
    workflowRunId: string;
    taskId: string;
    sessionId: string;
    checkpoint: AgentWorkflowCheckpoint;
  }): SavedCheckpoint {
    mkdirSync(this.checkpointDir(), { recursive: true });
    const record: SavedCheckpoint = {
      workflowId: input.workflowId,
      workflowRunId: input.workflowRunId,
      taskId: input.taskId,
      sessionId: input.sessionId,
      savedAt: new Date().toISOString(),
      checkpoint: {
        id: input.checkpoint.id,
        phase: input.checkpoint.phase,
        superstep: input.checkpoint.superstep,
        createdAt: input.checkpoint.createdAt,
        completedNodeIds: [...input.checkpoint.completedNodeIds],
        scheduledNodeIds: [...input.checkpoint.scheduledNodeIds],
        matchedEdgeIds: [...input.checkpoint.matchedEdgeIds],
        nextNodeIds: [...input.checkpoint.nextNodeIds],
        ...(input.checkpoint.graphFingerprint
          ? { graphFingerprint: input.checkpoint.graphFingerprint }
          : {}),
        state: input.checkpoint.state as Record<string, unknown>
      }
    };

    const targetPath = this.filePathFor(input.taskId);
    const tmpPath = `${targetPath}.tmp`;
    const serialized = JSON.stringify(record);

    const fd = openSync(tmpPath, "w", 0o600);
    try {
      writeSync(fd, serialized, null, "utf8");
      if (this.fsyncEnabled) {
        fsyncSync(fd);
      }
    } finally {
      closeSync(fd);
    }
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);

    appendFileSync(
      this.historyPathFor(input.taskId),
      `${JSON.stringify({
        savedAt: record.savedAt,
        phase: record.checkpoint.phase,
        superstep: record.checkpoint.superstep,
        completedNodeIds: record.checkpoint.completedNodeIds,
        nextNodeIds: record.checkpoint.nextNodeIds
      })}\n`,
      "utf8"
    );

    return record;
  }

  load(taskId: string): SavedCheckpoint | undefined {
    const targetPath = this.filePathFor(taskId);
    if (!existsSync(targetPath)) return undefined;
    const raw = readFileSync(targetPath, "utf8");
    const parsed = SavedCheckpointSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw new Error(
        `Corrupted checkpoint for task "${taskId}": ${parsed.error.issues.map((i) => i.message).join("; ")}`
      );
    }
    return parsed.data;
  }

  listTasksWithCheckpoints(): string[] {
    const dir = this.checkpointDir();
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .sort((a, b) => a.localeCompare(b));
  }

  delete(taskId: string): void {
    const targetPath = this.filePathFor(taskId);
    if (existsSync(targetPath)) {
      renameSync(targetPath, `${targetPath}.deleted`);
    }
  }
}

function sanitizeId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid checkpoint id: "${id}"`);
  }
  return cleaned;
}
