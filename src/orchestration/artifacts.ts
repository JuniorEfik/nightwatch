import {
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
import type {
  CodingResult,
  InvestigationReport,
  VerificationReport
} from "../shared/domain.js";

export type ArtifactKind =
  | "task"
  | "evidence"
  | "investigation"
  | "coding"
  | "verification"
  | "pr"
  | "blocked"
  | "failed";

export interface PullRequestArtifact {
  taskId: string;
  created: boolean;
  githubPrId?: string;
  githubPrNumber?: number;
  githubPrUrl?: string;
  branchName?: string;
  error?: string;
}

export interface BlockedArtifact {
  taskId: string;
  outcome: "blocked";
  reasons: string[];
  riskClassification?: string;
}

export interface FailedArtifact {
  taskId: string;
  outcome: "failed";
  reason: string;
  attempts: number;
  failureEvidence: string[];
}

export interface StoredArtifact<T = unknown> {
  taskId: string;
  kind: ArtifactKind;
  attemptNumber?: number;
  savedAt: string;
  data: T;
}

export interface ArtifactStore {
  save<T>(taskId: string, kind: ArtifactKind, data: T, attemptNumber?: number): StoredArtifact<T>;
  loadLatest<T>(taskId: string, kind: ArtifactKind): StoredArtifact<T> | undefined;
  list<T>(taskId: string, kind: ArtifactKind): StoredArtifact<T>[];
  count(taskId: string, kind: ArtifactKind): number;
  listTaskIds(): string[];
}

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid artifact path segment: "${value}"`);
  }
  return cleaned;
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.tmp`;
  const serialized = JSON.stringify(payload, null, 2);
  const fd = openSync(tmpPath, "w", 0o600);
  try {
    writeSync(fd, serialized, null, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

export class FileArtifactStore implements ArtifactStore {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  private taskDir(taskId: string): string {
    return join(this.baseDir, "tasks", sanitizeSegment(taskId));
  }

  private kindDir(taskId: string, kind: ArtifactKind): string {
    return join(this.taskDir(taskId), kind);
  }

  save<T>(taskId: string, kind: ArtifactKind, data: T, attemptNumber?: number): StoredArtifact<T> {
    const dir = this.kindDir(taskId, kind);
    mkdirSync(dir, { recursive: true });
    const fileName =
      attemptNumber !== undefined
        ? `${String(attemptNumber).padStart(3, "0")}.json`
        : "latest.json";
    const record: StoredArtifact<T> = {
      taskId,
      kind,
      ...(attemptNumber !== undefined ? { attemptNumber } : {}),
      savedAt: new Date().toISOString(),
      data
    };
    atomicWriteJson(join(dir, fileName), record);
    return record;
  }

  list<T>(taskId: string, kind: ArtifactKind): StoredArtifact<T>[] {
    const dir = this.kindDir(taskId, kind);
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .sort((a, b) => a.localeCompare(b));
    const results: StoredArtifact<T>[] = [];
    for (const file of files) {
      const raw = readFileSync(join(dir, file), "utf8");
      results.push(JSON.parse(raw) as StoredArtifact<T>);
    }
    return results;
  }

  loadLatest<T>(taskId: string, kind: ArtifactKind): StoredArtifact<T> | undefined {
    const all = this.list<T>(taskId, kind);
    return all.at(-1);
  }

  count(taskId: string, kind: ArtifactKind): number {
    return this.list(taskId, kind).length;
  }

  listTaskIds(): string[] {
    const tasksDir = join(this.baseDir, "tasks");
    if (!existsSync(tasksDir)) return [];
    return readdirSync(tasksDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  }
}

export function loadInvestigationReport(store: ArtifactStore, taskId: string): InvestigationReport | undefined {
  return store.loadLatest<InvestigationReport>(taskId, "investigation")?.data;
}

export function loadLatestCodingResult(store: ArtifactStore, taskId: string): CodingResult | undefined {
  return store.loadLatest<CodingResult>(taskId, "coding")?.data;
}

export function loadLatestVerificationReport(store: ArtifactStore, taskId: string): VerificationReport | undefined {
  return store.loadLatest<VerificationReport>(taskId, "verification")?.data;
}

export function loadLatestPrArtifact(store: ArtifactStore, taskId: string): PullRequestArtifact | undefined {
  return store.loadLatest<PullRequestArtifact>(taskId, "pr")?.data;
}

export function loadBlockedArtifact(store: ArtifactStore, taskId: string): BlockedArtifact | undefined {
  return store.loadLatest<BlockedArtifact>(taskId, "blocked")?.data;
}

export function loadFailedArtifact(store: ArtifactStore, taskId: string): FailedArtifact | undefined {
  return store.loadLatest<FailedArtifact>(taskId, "failed")?.data;
}
