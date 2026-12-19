import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OmegaRuntime } from "@future-agi/omega-core";
import type { AgentSpec } from "@future-agi/omega-sdk";
import type { ArtifactStore, PullRequestArtifact } from "../artifacts.js";
import type { CheckpointStore } from "../checkpoints/checkpoint-store.js";
import type { JsonlLogger } from "../../logging/logger.js";
import type { NightwatchMemory } from "../memory.js";
import type { NightwatchScheduler } from "../scheduling/scheduler.js";
import type { DiscoveredTask, CodingResult, CodingTask } from "../../shared/domain.js";
import type { TaskDedupeStore } from "../../integrations/github/poller.js";
import type { GitHubEventPoller } from "../../integrations/github/poller.js";
import type { SentinelMonitor, SentinelMonitorResult } from "../../services/investigation/sentinel-monitor.js";
import type { InvestigationService } from "../../services/investigation/investigation-service.js";
import type { EngineerService } from "../../integrations/tirion/engineer-service.js";
import type { InspectorService } from "../../services/verification/inspector-service.js";
import type { PullRequestService } from "../../services/pr/pull-request-service.js";
import { recoverInterruptedTasks, type RecoverableTask } from "../recovery/recovery.js";
import {
  checkSessionHealth,
  SessionStateStore,
  type SessionState
} from "./session-store.js";
import { executeTaskThroughWorkflow } from "./task-executor.js";
import { summarizeTaskOutcome } from "../runner.js";
import type { TaskStatus } from "../../shared/domain.js";

export interface NightShiftOrchestratorDependencies {
  repositoryId: string;
  repositoryFullName: string;
  defaultBranch: string;
  /** When set on a fresh session, the orchestrator uses this id instead of generating one. */
  sessionId?: string;
  mainRepoPath?: string;
  worktreesRoot: string;
  artifacts: ArtifactStore;
  checkpointStore: CheckpointStore;
  logger: JsonlLogger;
  runtime: OmegaRuntime;
  agents?: readonly AgentSpec[];
  memory?: NightwatchMemory;
  scheduler: NightwatchScheduler;
  poller: GitHubEventPoller;
  dedupeStore: TaskDedupeStore;
  monitor: SentinelMonitor;
  investigationService: InvestigationService;
  engineerService?: EngineerService;
  inspectorServiceFactory: (worktreePath: string, attemptNumber: number) => InspectorService;
  pullRequestService?: PullRequestService;
  sessionStateStore: SessionStateStore;
  maxAttempts: number;
  maxTasksPerCycle?: number;
  targetDurationMs?: number;
  pollIntervalMs: number;
  heartbeatIntervalMs?: number;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

export interface OrchestratorCycleReport {
  cycle: number;
  polledAt: string;
  discovered: number;
  skippedDuplicates: number;
  processed: Array<{ taskId: string; outcome: "pr_created" | "blocked" | "failed"; detail: string }>;
  recovered: number;
}

export interface OrchestratorRunResult {
  sessionId: string;
  status: SessionState["status"];
  cyclesCompleted: number;
  tasksProcessed: number;
  recoveries: number;
  durationMs: number;
  stoppedBySignal: boolean;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      if (signal.aborted) {
        clearTimeout(timer);
        resolve();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export class NightShiftOrchestrator {
  private readonly deps: NightShiftOrchestratorDependencies;
  private readonly now: () => Date;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private state: SessionState;
  private readonly worktreeByTask = new Map<string, string>();

  constructor(deps: NightShiftOrchestratorDependencies) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? defaultSleep;

    const existing = deps.sessionStateStore.load();
    if (existing && (existing.status === "running" || existing.status === "recovering")) {
      this.state = this.recoverOnStartup(existing);
    } else {
      this.state = deps.sessionStateStore.create({
        sessionId: deps.sessionId ?? `nw-session-${randomUUID().slice(0, 8)}`,
        repositoryId: deps.repositoryId,
        repositoryFullName: deps.repositoryFullName,
        defaultBranch: deps.defaultBranch,
        now: this.now()
      });
      this.logEvent("session.started", `Night shift session started for ${deps.repositoryFullName}`, "started");
    }
  }

  get currentState(): SessionState {
    return this.state;
  }

  private logEvent(
    eventType: string,
    operation: string,
    result: "started" | "succeeded" | "failed" | "blocked" | "recovered" | "skipped",
    extra: Record<string, unknown> = {}
  ): void {
    this.deps.logger.logEvent({
      sessionId: this.state.sessionId,
      agent: "orchestrator",
      eventType,
      operation,
      result,
      ...extra
    });
  }

  private persist(updates: Partial<SessionState> = {}): void {
    this.state = {
      ...this.state,
      ...updates,
      lastHeartbeatAt: this.now().toISOString()
    };
    this.deps.sessionStateStore.save(this.state);
  }

  /** Handle a restart where a session state file exists in running/recovering state. */
  private recoverOnStartup(existing: SessionState): SessionState {
    const health = checkSessionHealth(this.deps.sessionStateStore, { now: this.now() });
    const recovered: SessionState = {
      ...existing,
      status: "recovering",
      processPid: process.pid,
      lastHeartbeatAt: this.now().toISOString(),
      recoveryCount: existing.recoveryCount + 1
    };
    this.state = recovered;
    this.deps.sessionStateStore.save(recovered);
    this.deps.logger.logRecovery({
      sessionId: existing.sessionId,
      operation: `Startup recovery detected for session ${existing.sessionId} (${existing.status}); heartbeat stale=${!health.healthy}`,
      result: "recovered",
      metadata: {
        previousStatus: existing.status,
        recoveryCount: recovered.recoveryCount,
        previousPid: existing.processPid ?? null
      }
    });
    return recovered;
  }

  private buildRecoverableTasks(): RecoverableTask[] {
    const tasks: RecoverableTask[] = [];
    for (const record of Object.values(this.state.tasks)) {
      tasks.push({
        taskId: record.taskId,
        status: record.status as TaskStatus,
        branchName: `nightwatch/${record.taskId}`
      });
    }
    return tasks;
  }

  private async runRecoveryScan(): Promise<number> {
    const recoverable = this.buildRecoverableTasks();
    if (recoverable.length === 0) return 0;
    const decisions = await recoverInterruptedTasks(
      {
        checkpointStore: this.deps.checkpointStore,
        artifacts: this.deps.artifacts,
        logger: this.deps.logger,
        reconcilePrIntent: async (taskId, branchName) => {
          if (!this.deps.pullRequestService) return undefined;
          return this.deps.pullRequestService.reconcileExistingPr(taskId, branchName);
        }
      },
      this.state.sessionId,
      recoverable
    );

    let resumedCount = 0;
    for (const decision of decisions) {
      if (decision.action === "already_terminal") continue;

      if (decision.action === "reconcile_pr") {
        const record = this.state.tasks[decision.taskId];
        if (record) {
          this.state.tasks[decision.taskId] = {
            ...record,
            status: "pr_created",
            updatedAt: this.now().toISOString()
          };
          this.persist();
        }
        resumedCount += 1;
        continue;
      }

      const record = this.state.tasks[decision.taskId];
      const storedTask = record?.task as unknown as DiscoveredTask | undefined;
      if (!storedTask) {
        this.logEvent(
          "recovery.skipped",
          `Cannot resume ${decision.taskId}: task metadata missing from session state`,
          "blocked",
          { taskId: decision.taskId }
        );
        continue;
      }
      try {
        this.logEvent(
          "recovery.resume_task",
          `Resuming interrupted task ${decision.taskId} from checkpoint (${decision.reason})`,
          "recovered",
          { taskId: decision.taskId }
        );
        await this.processTask(storedTask);
        resumedCount += 1;
      } catch (error) {
        this.logEvent(
          "recovery.resume_failed",
          `Failed to resume ${decision.taskId}`,
          "failed",
          { taskId: decision.taskId, error: error instanceof Error ? error.message : String(error) }
        );
      }
    }
    return resumedCount;
  }

  private deriveWorktreePath(taskId: string): string {
    const branchName = `nightwatch/${taskId}`;
    const slug = branchName.replace(/[^a-zA-Z0-9._-]/g, "-");
    return join(this.deps.worktreesRoot, slug);
  }

  private async processTask(
    task: DiscoveredTask
  ): Promise<{ taskId: string; outcome: "pr_created" | "blocked" | "failed"; detail: string }> {
    const existingRecord = this.state.tasks[task.taskId];
    this.state.tasks[task.taskId] = {
      taskId: task.taskId,
      title: task.title,
      status: existingRecord?.status ?? "queued",
      updatedAt: this.now().toISOString(),
      task: task as unknown as Record<string, unknown>
    };
    this.persist();

    let lastWorktreePath: string | undefined = existsSync(this.deriveWorktreePath(task.taskId))
      ? this.deriveWorktreePath(task.taskId)
      : undefined;

    const outcome = await executeTaskThroughWorkflow(
      {
        sessionId: this.state.sessionId,
        repositoryFullName: this.deps.repositoryFullName,
        artifacts: this.deps.artifacts,
        checkpointStore: this.deps.checkpointStore,
        logger: this.deps.logger,
        ...(this.deps.memory ? { memory: this.deps.memory } : {}),
        runtime: this.deps.runtime,
        ...(this.deps.agents ? { agents: this.deps.agents } : {}),
        maxAttempts: this.deps.maxAttempts,
        taskStatus: (taskId) => this.state.tasks[taskId]?.status ?? "detected",
        onStateUpdated: ({ taskId, status, checkpointAt }) => {
          this.state = {
            ...this.state,
            lastCheckpointAt: checkpointAt,
            tasks: {
              ...this.state.tasks,
              [taskId]: {
                taskId,
                title: task.title,
                status,
                updatedAt: checkpointAt,
                task: task as unknown as Record<string, unknown>
              }
            }
          };
          this.persist();
        },
        investigate: async (taskId) => {
          const { report } = await this.deps.investigationService.investigate(task);
          this.deps.artifacts.save(taskId, "investigation", report);
          return report;
        },
        engineer: async (codingTask: CodingTask): Promise<CodingResult> => {
          if (!this.deps.engineerService) {
            throw new Error("EngineerService is not configured for this session");
          }
          const execution = await this.deps.engineerService.execute(codingTask);
          if (execution.worktree) {
            lastWorktreePath = execution.worktree.worktreePath;
            this.worktreeByTask.set(codingTask.taskId, execution.worktree.worktreePath);
          }
          return execution.result;
        },
        verify: async ({ taskId, attemptNumber, investigation, codingResult }) => {
          const worktreePath = lastWorktreePath ?? this.worktreeByTask.get(taskId) ?? this.deriveWorktreePath(taskId);
          if (!worktreePath || !existsSync(worktreePath)) {
            throw new Error(`No worktree path available to verify task ${taskId}`);
          }
          const inspector = this.deps.inspectorServiceFactory(worktreePath, attemptNumber);
          const { report } = await inspector.verify({
            taskId,
            attemptNumber,
            investigation,
            codingResult
          });
          return report;
        },
        reconcilePrIntent: async (taskId): Promise<PullRequestArtifact | undefined> => {
          if (!this.deps.pullRequestService) return undefined;
          return this.deps.pullRequestService.reconcileExistingPr(taskId, `nightwatch/${taskId}`);
        },
        createDraftPr: async ({ taskId, investigation, verification }) => {
          if (!this.deps.pullRequestService) {
            throw new Error("PullRequestService is not configured for this session");
          }
          const coding = this.deps.artifacts.loadLatest<CodingResult>(taskId, "coding")?.data;
          if (!investigation || !verification || !coding) {
            throw new Error(`Missing artifacts required to create draft PR for ${taskId}`);
          }
          const worktreePath = lastWorktreePath ?? this.worktreeByTask.get(taskId);
          const result = await this.deps.pullRequestService.createDraftPullRequest({
            taskId,
            task,
            investigation,
            verification,
            codingResult: coding,
            ...(worktreePath ? { worktreePath } : {}),
            branchName: `nightwatch/${taskId}`
          });
          return result.artifact;
        }
      },
      task
    );

    void outcome;
    const summary = summarizeTaskOutcome(task.taskId, this.deps.artifacts);
    this.state.tasks[task.taskId] = {
      taskId: task.taskId,
      title: task.title,
      status: summary.status,
      updatedAt: this.now().toISOString(),
      task: task as unknown as Record<string, unknown>
    };
    this.persist();
    return { taskId: task.taskId, outcome: summary.status, detail: summary.detail };
  }

  async runCycle(): Promise<OrchestratorCycleReport> {
    const cycleStarted = this.now();
    const tick = await this.deps.scheduler.tick();
    if (!tick.due) {
      this.logEvent("session.poll_skipped", `Poll not due (${tick.dueReason})`, "skipped");
      return {
        cycle: this.state.cyclesCompleted + 1,
        polledAt: cycleStarted.toISOString(),
        discovered: 0,
        skippedDuplicates: 0,
        processed: [],
        recovered: 0
      };
    }

    const monitorResult: SentinelMonitorResult = await this.deps.monitor.runCycle();
    const processed: OrchestratorCycleReport["processed"] = [];
    const maxTasks = this.deps.maxTasksPerCycle ?? 5;

    for (const task of monitorResult.recommendedTasks.slice(0, maxTasks)) {
      try {
        const result = await this.processTask(task);
        processed.push(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logEvent("task.failed", `Unhandled failure during task ${task.taskId}`, "failed", {
          taskId: task.taskId,
          error: message
        });
        processed.push({ taskId: task.taskId, outcome: "failed", detail: message });
        this.state.tasks[task.taskId] = {
          taskId: task.taskId,
          title: task.title,
          status: "failed",
          updatedAt: this.now().toISOString(),
          task: task as unknown as Record<string, unknown>
        };
      }
    }

    this.deps.scheduler.markRunCompleted(this.now());

    this.persist({
      cyclesCompleted: this.state.cyclesCompleted + 1,
      lastPollAt: monitorResult.polledAt
    });

    this.logEvent(
      "session.cycle_completed",
      `Cycle ${this.state.cyclesCompleted}: discovered=${monitorResult.discoveredTasks.length} skipped=${monitorResult.skippedDuplicates} processed=${processed.length}`,
      "succeeded"
    );

    return {
      cycle: this.state.cyclesCompleted,
      polledAt: monitorResult.polledAt,
      discovered: monitorResult.discoveredTasks.length,
      skippedDuplicates: monitorResult.skippedDuplicates,
      processed,
      recovered: 0
    };
  }

  async run(): Promise<OrchestratorRunResult> {
    const startedAt = this.now();
    const targetDurationMs = this.deps.targetDurationMs ?? 6 * 60 * 60 * 1000;
    const receiver = this.deps.signal;
    let stoppedBySignal = false;
    let tasksProcessed = 0;
    let recoveries = 0;

    this.logEvent(
      "session.run_started",
      `Starting autonomous loop (target=${Math.round(targetDurationMs / 60000)} min, poll=${Math.round(this.deps.pollIntervalMs / 1000)}s)`,
      "started"
    );

    // Recovery scan at startup (after a restart from interrupted state)
    if (this.state.status === "recovering") {
      recoveries += await this.runRecoveryScan();
      this.persist({ status: "running" });
      this.logEvent("session.recovery_completed", `Recovery scan complete; ${recoveries} task(s) resumed/reconciled`, "recovered");
    }

    while (!stoppedBySignal) {
      const elapsed = this.now().getTime() - startedAt.getTime();
      if (elapsed >= targetDurationMs) {
        break;
      }
      if (receiver?.aborted) {
        stoppedBySignal = true;
        break;
      }

      try {
        this.persist();
        const report = await this.runCycle();
        tasksProcessed += report.processed.length;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logEvent("session.cycle_failed", "Cycle failed; will retry after interval", "failed", {
          error: message
        });
      }

      if (receiver?.aborted) {
        stoppedBySignal = true;
        break;
      }
      const remaining = targetDurationMs - (this.now().getTime() - startedAt.getTime());
      if (remaining <= 0) break;
      const nextDueAt = this.deps.scheduler.nextDueAt();
      if (nextDueAt) {
        // Sleep until the scheduler is actually due on the wall clock. A single timer can wake
        // early when the monotonic clock runs faster than the wall clock (e.g. WSL clock drift),
        // which would make the next tick a skipped "not due" poll.
        while (!receiver?.aborted) {
          const untilDue = nextDueAt.getTime() - this.now().getTime();
          if (untilDue <= 0) break;
          const left = targetDurationMs - (this.now().getTime() - startedAt.getTime());
          if (left <= 0) break;
          await this.sleep(Math.min(untilDue, left), receiver);
        }
      } else {
        await this.sleep(Math.min(this.deps.pollIntervalMs, remaining), receiver);
      }
      if (receiver?.aborted) stoppedBySignal = true;
    }

    const endedAt = this.now();
    const finalStatus: SessionState["status"] = stoppedBySignal ? "stopped" : "completed";
    this.persist({
      status: finalStatus,
      endedAt: endedAt.toISOString()
    });
    this.logEvent(
      "session.ended",
      `Session ${finalStatus} after ${this.state.cyclesCompleted} cycle(s), ${tasksProcessed} task(s) processed, ${recoveries} recovery(s)`,
      stoppedBySignal ? "skipped" : "succeeded",
      {
        durationMs: endedAt.getTime() - startedAt.getTime(),
        metadata: { cyclesCompleted: this.state.cyclesCompleted, tasksProcessed, recoveries }
      }
    );
    this.writeSessionSummary(endedAt, tasksProcessed, recoveries, finalStatus);

    return {
      sessionId: this.state.sessionId,
      status: finalStatus,
      cyclesCompleted: this.state.cyclesCompleted,
      tasksProcessed,
      recoveries,
      durationMs: endedAt.getTime() - startedAt.getTime(),
      stoppedBySignal
    };
  }

  private writeSessionSummary(
    endedAt: Date,
    tasksProcessed: number,
    recoveries: number,
    finalStatus: SessionState["status"]
  ): void {
    try {
      const runsDir = this.deps.logger.directory;
      mkdirSync(runsDir, { recursive: true });
      const stamp = endedAt.toISOString().slice(0, 10);
      const summaryPath = join(runsDir, `${stamp}-night-shift-summary.json`);
      writeFileSync(
        summaryPath,
        JSON.stringify(
          {
            sessionId: this.state.sessionId,
            repositoryFullName: this.state.repositoryFullName,
            status: finalStatus,
            startedAt: this.state.startedAt,
            endedAt: endedAt.toISOString(),
            cyclesCompleted: this.state.cyclesCompleted,
            tasksProcessed,
            recoveries,
            recoveryCount: this.state.recoveryCount,
            taskStates: Object.values(this.state.tasks).map((t) => ({
              taskId: t.taskId,
              status: t.status,
              updatedAt: t.updatedAt
            }))
          },
          null,
          2
        ),
        "utf8"
      );
    } catch {
      // summary write is best-effort; logs remain authoritative
    }
  }

  stop(): void {
    this.persist({ status: "stopped", endedAt: this.now().toISOString() });
  }
}

export function readRunSummary(runsDir: string): Array<Record<string, unknown>> {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((f) => f.endsWith("-night-shift-summary.json"))
    .map((f) => JSON.parse(readFileSync(join(runsDir, f), "utf8")) as Record<string, unknown>);
}

export { mkdirSync };
