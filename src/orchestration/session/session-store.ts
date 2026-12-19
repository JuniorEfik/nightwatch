import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export const SessionStatusSchema = z.enum(["running", "paused", "recovering", "completed", "failed", "stopped"]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const SessionTaskRecordSchema = z.object({
  taskId: z.string().min(1),
  title: z.string(),
  status: z.string(),
  updatedAt: z.string(),
  task: z.record(z.string(), z.unknown()).optional()
});
export type SessionTaskRecord = z.infer<typeof SessionTaskRecordSchema>;

export const SessionStateSchema = z.object({
  sessionId: z.string().min(1),
  repositoryId: z.string().min(1),
  repositoryFullName: z.string().min(1),
  defaultBranch: z.string().min(1),
  status: SessionStatusSchema,
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().optional(),
  lastHeartbeatAt: z.string().datetime(),
  lastPollAt: z.string().datetime().optional(),
  lastCheckpointAt: z.string().datetime().optional(),
  recoveryCount: z.number().int().nonnegative(),
  cyclesCompleted: z.number().int().nonnegative(),
  tasks: z.record(z.string(), SessionTaskRecordSchema).default({}),
  processPid: z.number().int().optional()
});
export type SessionState = z.infer<typeof SessionStateSchema>;

function atomicWrite(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  renameSync(tmp, filePath);
}

export class SessionStateStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  path(): string {
    return this.filePath;
  }

  exists(): boolean {
    return existsSync(this.filePath);
  }

  load(): SessionState | undefined {
    if (!existsSync(this.filePath)) return undefined;
    const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
    const parsed = SessionStateSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `Corrupted session state file: ${parsed.error.issues.map((i) => i.message).join("; ")}`
      );
    }
    return parsed.data;
  }

  save(state: SessionState): void {
    atomicWrite(this.filePath, state);
  }

  create(input: {
    sessionId: string;
    repositoryId: string;
    repositoryFullName: string;
    defaultBranch: string;
    now?: Date;
  }): SessionState {
    const now = (input.now ?? new Date()).toISOString();
    const state: SessionState = {
      sessionId: input.sessionId,
      repositoryId: input.repositoryId,
      repositoryFullName: input.repositoryFullName,
      defaultBranch: input.defaultBranch,
      status: "running",
      startedAt: now,
      lastHeartbeatAt: now,
      recoveryCount: 0,
      cyclesCompleted: 0,
      tasks: {},
      processPid: process.pid
    };
    this.save(state);
    return state;
  }
}

export interface SessionHealthReport {
  healthy: boolean;
  state?: SessionState;
  heartbeatAgeMs?: number;
  reason: string;
}

export function checkSessionHealth(
  store: SessionStateStore,
  options: { now?: Date; staleAfterMs?: number } = {}
): SessionHealthReport {
  const state = store.load();
  if (!state) {
    return { healthy: false, reason: "No session state file exists" };
  }
  const now = options.now ?? new Date();
  const heartbeatAgeMs = Math.max(0, now.getTime() - Date.parse(state.lastHeartbeatAt));
  const staleAfterMs = options.staleAfterMs ?? 5 * 60_000;
  if (state.status === "running" && heartbeatAgeMs > staleAfterMs) {
    return {
      healthy: false,
      state,
      heartbeatAgeMs,
      reason: `Heartbeat is stale (${Math.round(heartbeatAgeMs / 1000)}s old) — previous process was likely interrupted`
    };
  }
  return {
    healthy: true,
    state,
    heartbeatAgeMs,
    reason: state.status === "running" ? "Session running with fresh heartbeat" : `Session status=${state.status}`
  };
}
