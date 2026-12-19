import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry } from "@future-agi/omega-core";
import { FileArtifactStore, type PullRequestArtifact } from "@/orchestration/artifacts.js";
import { CheckpointStore } from "@/orchestration/checkpoints/checkpoint-store.js";
import { JsonlLogger } from "@/logging/logger.js";
import { NightwatchMemory } from "@/orchestration/memory.js";
import { NightwatchScheduler } from "@/orchestration/scheduling/scheduler.js";
import {
  checkSessionHealth,
  SessionStateStore
} from "@/orchestration/session/session-store.js";
import { NightShiftOrchestrator, type NightShiftOrchestratorDependencies } from "@/orchestration/session/orchestrator.js";
import { executeTaskThroughWorkflow } from "@/orchestration/session/task-executor.js";
import type { DiscoveredTask, InvestigationReport, VerificationReport, CodingResult, CodingTask } from "@/shared/domain.js";
import type { SentinelMonitorResult } from "@/services/investigation/sentinel-monitor.js";
import type { GitHubEventPoller, TaskDedupeStore } from "@/integrations/github/poller.js";
import type { InvestigationService } from "@/services/investigation/investigation-service.js";
import type { EngineerService } from "@/integrations/tirion/engineer-service.js";
import type { InspectorService } from "@/services/verification/inspector-service.js";
import type { PullRequestService } from "@/services/pr/pull-request-service.js";
import type { SentinelMonitor } from "@/services/investigation/sentinel-monitor.js";

function makeTask(taskId: string, overrides: Partial<DiscoveredTask> = {}): DiscoveredTask {
  return {
    taskId,
    repositoryId: "repo-1",
    source: "github_actions",
    externalReference: `run:1001:attempt:1:job:${taskId}`,
    title: `CI failure: test — ${taskId}`,
    failureSummary: "Test failed",
    evidenceRefs: ["https://github.com/acme/demo/actions/runs/1001"],
    severity: "high",
    initialRisk: "low",
    detectedAt: "2026-12-18T01:00:00.000Z",
    ...overrides
  };
}

function makeInvestigation(taskId: string): InvestigationReport {
  return {
    taskId,
    problemDescription: "Order rounding bug",
    diagnosisStatus: "confirmed_root_cause",
    confidenceScore: 0.9,
    supportingEvidence: ["log: expected 95 got 96", "stack: src/orders/total.ts:42"],
    affectedFiles: ["src/orders/total.ts"],
    reproduction: { attempted: true, reproduced: true },
    recommendedFix: "Round once",
    allowedFiles: ["src/orders/total.ts"],
    riskClassification: "low",
    verificationRequirements: ["test", "sonarqube"],
    actionable: true
  };
}

function makeCoding(taskId: string, attemptNumber: number): CodingResult {
  return {
    taskId,
    attemptNumber,
    success: true,
    exitCode: 0,
    changedFiles: ["src/orders/total.ts"],
    summary: "Fixed rounding",
    startedAt: "2026-12-18T01:00:00.000Z",
    completedAt: "2026-12-18T01:01:00.000Z"
  };
}

function makeVerification(taskId: string, attemptNumber: number, accepted = true): VerificationReport {
  return {
    taskId,
    attemptNumber,
    accepted,
    checks: {
      diffPolicy: "passed",
      test: accepted ? "passed" : "failed",
      lint: "passed",
      typecheck: "passed",
      build: "passed",
      sonarqube: accepted ? "passed" : "failed"
    },
    qualityGateStatus: accepted ? "OK" : "ERROR",
    failureEvidence: accepted ? [] : ["test failed"],
    retryRecommended: !accepted,
    verifiedAt: "2026-12-18T01:02:00.000Z"
  };
}

function createFakeDeps(dir: string, overrides: Partial<NightShiftOrchestratorDependencies> & {
  tasks?: DiscoveredTask[];
} = {}) {
  const artifacts = new FileArtifactStore(join(dir, "artifacts"));
  const checkpointStore = new CheckpointStore({ baseDir: join(dir, "omega"), fsync: false });
  const logger = new JsonlLogger({ runsDir: join(dir, "runs") });
  const memory = new NightwatchMemory({ dataDir: join(dir, "omega"), repositoryFullName: "acme/demo" });
  let currentNow = new Date("2026-12-18T00:00:00.000Z");
  const scheduler = new NightwatchScheduler({
    stateFilePath: join(dir, "omega", "schedule.json"),
    pollIntervalMs: 300_000,
    now: () => currentNow
  });

  const queue = [...(overrides.tasks ?? [])];
  const monitor = {
    runCycle: async (): Promise<SentinelMonitorResult> => {
      const discovered = queue.splice(0, queue.length);
      const prioritized = discovered.map((task) => ({
        task,
        priorityScore: 80,
        recommendedForInvestigation: true
      }));
      for (const task of discovered) artifacts.save(task.taskId, "task", task);
      return {
        polledAt: currentNow.toISOString(),
        discoveredTasks: discovered,
        skippedDuplicates: 0,
        prioritizedTasks: prioritized,
        recommendedTasks: discovered
      };
    }
  } as unknown as SentinelMonitor;

  const investigationService = {
    investigate: async (task: DiscoveredTask) => {
      const report = makeInvestigation(task.taskId);
      artifacts.save(task.taskId, "investigation", report);
      return { report, evidence: {} as never };
    }
  } as unknown as InvestigationService;

  let engineerCalls = 0;
  let verifyCalls = 0;
  let prCalls = 0;
  const engineerService = {
    execute: async (codingTask: CodingTask) => {
      engineerCalls += 1;
      const worktreePath = join(dir, "wt", `nightwatch-${codingTask.taskId}`);
      const { mkdirSync } = await import("node:fs");
      mkdirSync(worktreePath, { recursive: true });
      const result = makeCoding(codingTask.taskId, codingTask.attemptNumber);
      artifacts.save(codingTask.taskId, "coding", result, codingTask.attemptNumber);
      return { result, worktree: { repoPath: dir, worktreePath, branchName: `nightwatch/${codingTask.taskId}`, baseRef: "main" } };
    }
  } as unknown as EngineerService;

  const inspectorServiceFactory = (): InspectorService => ({
    verify: async ({ taskId, attemptNumber }: { taskId: string; attemptNumber: number }) => {
      verifyCalls += 1;
      const report = makeVerification(taskId, attemptNumber, true);
      artifacts.save(taskId, "verification", report, attemptNumber);
      return { report, checkDetails: {} };
    }
  }) as unknown as InspectorService;

  const pullRequestService = {
    reconcileExistingPr: async () => undefined,
    createDraftPullRequest: async ({ taskId }: { taskId: string }) => {
      prCalls += 1;
      const artifact: PullRequestArtifact = {
        taskId,
        created: true,
        githubPrNumber: 42,
        githubPrUrl: "https://github.com/acme/demo/pull/42",
        branchName: `nightwatch/${taskId}`
      };
      artifacts.save(taskId, "pr", artifact);
      return { artifact, intent: {} as never };
    }
  } as unknown as PullRequestService;

  const poller = {} as GitHubEventPoller;
  const dedupeStore = {} as TaskDedupeStore;
  const sessionStateStore = new SessionStateStore(join(dir, "omega", "session-state.json"));
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry() });

  let sleepCount = 0;
  const baseDeps: NightShiftOrchestratorDependencies = {
    repositoryId: "repo-1",
    repositoryFullName: "acme/demo",
    defaultBranch: "main",
    mainRepoPath: dir,
    worktreesRoot: join(dir, "wt"),
    artifacts,
    checkpointStore,
    logger,
    runtime,
    memory,
    scheduler,
    poller,
    dedupeStore,
    monitor,
    investigationService,
    engineerService,
    inspectorServiceFactory,
    pullRequestService,
    sessionStateStore,
    maxAttempts: 2,
    pollIntervalMs: 300_000,
    targetDurationMs: 60_000,
    now: () => currentNow,
    sleep: async (ms) => {
      sleepCount += 1;
      currentNow = new Date(currentNow.getTime() + ms);
      if (sleepCount > 100) throw new Error("sleep loop guard");
    },
    ...overrides
  };

  return {
    deps: baseDeps,
    artifacts,
    checkpointStore,
    logger,
    sessionStateStore,
    advanceNow: (ms: number) => {
      currentNow = new Date(currentNow.getTime() + ms);
    },
    counts: () => ({ engineerCalls, verifyCalls, prCalls }),
    queue
  };
}

describe("Stage 9 — Session state, health checks, and recovery detection", () => {
  it("creates, persists, and reloads session state, and rejects corrupted state", () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-session-store-"));
    const store = new SessionStateStore(join(dir, "session-state.json"));
    expect(store.exists()).toBe(false);
    const state = store.create({
      sessionId: "sess-1",
      repositoryId: "repo-1",
      repositoryFullName: "acme/demo",
      defaultBranch: "main"
    });
    expect(state.status).toBe("running");
    expect(store.exists()).toBe(true);
    const loaded = store.load();
    expect(loaded?.sessionId).toBe("sess-1");

    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, JSON.stringify({ sessionId: "x" }));
    expect(() => new SessionStateStore(corruptPath).load()).toThrow(/Corrupted session state/);
  });

  it("detects a stale heartbeat as an interrupted previous process", () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-health-"));
    const store = new SessionStateStore(join(dir, "session-state.json"));
    store.create({
      sessionId: "sess-h",
      repositoryId: "repo-1",
      repositoryFullName: "acme/demo",
      defaultBranch: "main",
      now: new Date("2026-12-18T00:00:00.000Z")
    });
    const stale = checkSessionHealth(store, {
      now: new Date("2026-12-18T00:10:00.000Z"),
      staleAfterMs: 60_000
    });
    expect(stale.healthy).toBe(false);
    expect(stale.reason).toContain("stale");

    const fresh = checkSessionHealth(store, {
      now: new Date("2026-12-18T00:00:30.000Z"),
      staleAfterMs: 60_000
    });
    expect(fresh.healthy).toBe(true);
  });
});

describe("Stage 9 — Orchestrator cycles and autonomous loop", () => {
  it("processes a discovered task end-to-end through the checkpointed workflow into a draft PR", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-orch-1-"));
    const task = makeTask("nw-orch-task-1");
    const env = createFakeDeps(dir, { tasks: [task] });

    const orchestrator = new NightShiftOrchestrator(env.deps);
    const report = await orchestrator.runCycle();

    expect(report.discovered).toBe(1);
    expect(report.processed).toHaveLength(1);
    expect(report.processed[0]).toMatchObject({ taskId: "nw-orch-task-1", outcome: "pr_created" });
    expect(env.counts()).toEqual({ engineerCalls: 1, verifyCalls: 1, prCalls: 1 });

    const session = env.sessionStateStore.load();
    expect(session?.cyclesCompleted).toBe(1);
    expect(session?.tasks["nw-orch-task-1"]?.status).toBe("pr_created");
    expect(session?.lastPollAt).toBeDefined();
    expect(session?.lastCheckpointAt).toBeDefined();

    // structured run logs written to runs/
    const runFiles = readdirSync(join(dir, "runs"));
    expect(runFiles.some((f) => f.endsWith("-night-shift.jsonl"))).toBe(true);
    const jsonl = readFileSync(join(dir, "runs", runFiles.find((f) => f.endsWith("-night-shift.jsonl"))!), "utf8");
    expect(jsonl).toContain("session.started");
    expect(jsonl).toContain("workflow.checkpointed");
    expect(jsonl).toContain("workflow.completed");
  });

  it("runs the autonomous loop across multiple poll intervals until target duration is reached", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-orch-loop-"));
    const env = createFakeDeps(dir, {
      tasks: [makeTask("nw-loop-1")],
      targetDurationMs: 15 * 60_000,
      pollIntervalMs: 5 * 60_000
    });

    const orchestrator = new NightShiftOrchestrator(env.deps);
    const result = await orchestrator.run();

    expect(result.status).toBe("completed");
    expect(result.cyclesCompleted).toBeGreaterThanOrEqual(2);
    expect(result.tasksProcessed).toBe(1);
    const session = env.sessionStateStore.load();
    expect(session?.status).toBe("completed");
    expect(session?.endedAt).toBeDefined();
  });

  it("waits until the scheduler is actually due even when timers wake early (clock drift)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-orch-drift-"));
    const env = createFakeDeps(dir, {
      tasks: [makeTask("nw-drift-1")],
      targetDurationMs: 15 * 60_000,
      pollIntervalMs: 5 * 60_000
    });
    let sleeps = 0;
    // Simulate a monotonic timer firing at half the requested wall-clock duration (clock drift).
    (env.deps as { sleep?: (ms: number) => Promise<void> }).sleep = async (ms) => {
      sleeps += 1;
      env.advanceNow(Math.max(1, Math.floor(ms / 2)));
      if (sleeps > 500) throw new Error("sleep loop guard");
    };

    const orchestrator = new NightShiftOrchestrator(env.deps);
    const result = await orchestrator.run();

    expect(result.status).toBe("completed");
    expect(result.cyclesCompleted).toBeGreaterThanOrEqual(2);
    const jsonl = readdirSync(join(dir, "runs"))
      .filter((f) => f.endsWith("-night-shift.jsonl"))
      .map((f) => readFileSync(join(dir, "runs", f), "utf8"))
      .join("\n");
    expect(jsonl).not.toContain("session.poll_skipped");
  });

  it("stops gracefully when aborted by signal and records stopped status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-orch-stop-"));
    const controller = new AbortController();
    const env = createFakeDeps(dir, {
      targetDurationMs: 60 * 60_000,
      pollIntervalMs: 5 * 60_000,
      signal: controller.signal,
      sleep: async () => {
        controller.abort();
      }
    });
    const orchestrator = new NightShiftOrchestrator(env.deps);
    const result = await orchestrator.run();
    expect(result.status).toBe("stopped");
    expect(result.stoppedBySignal).toBe(true);
    expect(env.sessionStateStore.load()?.status).toBe("stopped");
  });

  it("recovers on startup from an interrupted running session, increments recoveryCount, and logs recovery events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-orch-recover-"));
    const env = createFakeDeps(dir);
    // Simulate a crashed prior process: session file claims running with old heartbeat and an in-flight task
    env.sessionStateStore.save({
      sessionId: "sess-crashed",
      repositoryId: "repo-1",
      repositoryFullName: "acme/demo",
      defaultBranch: "main",
      status: "running",
      startedAt: "2026-12-18T00:00:00.000Z",
      lastHeartbeatAt: "2026-12-18T00:00:01.000Z",
      recoveryCount: 0,
      cyclesCompleted: 0,
      tasks: {
        "nw-interrupted": {
          taskId: "nw-interrupted",
          title: "Interrupted task",
          status: "engineering",
          updatedAt: "2026-12-18T00:00:01.000Z"
        }
      },
      processPid: 999999
    });

    const orchestrator = new NightShiftOrchestrator(env.deps);
    expect(orchestrator.currentState.recoveryCount).toBe(1);
    expect(orchestrator.currentState.status).toBe("recovering");

    const result = await orchestrator.run();
    expect(result.recoveries).toBeGreaterThanOrEqual(0);
    const final = env.sessionStateStore.load();
    expect(final?.recoveryCount).toBe(1);
    expect(final?.status).toBe("completed");

    const recoveryFiles = readdirSync(join(dir, "runs")).filter((f) => f.endsWith("-recovery-events.jsonl"));
    expect(recoveryFiles.length).toBeGreaterThan(0);
    const recoveryContent = recoveryFiles
      .map((f) => readFileSync(join(dir, "runs", f), "utf8"))
      .join("\n");
    expect(recoveryContent).toContain("Startup recovery detected");
  });

  it("resumes an interrupted task from its saved checkpoint without repeating completed investigation", async () => {
    const dir3 = mkdtempSync(join(tmpdir(), "nw-orch-resume3-"));
    const task3 = makeTask("nw-resume-3");
    const env3 = createFakeDeps(dir3, { tasks: [task3] });
    let investigateCalls3 = 0;
    let engineerCalls3 = 0;
    let verifyCalls3 = 0;
    const { AgentWorkflowRunner, ToolRegistry, FileOmegaDurableTaskJournalStore } = await import("@future-agi/omega-core");
    const { buildTaskWorkflow } = await import("@/orchestration/workflows/task-workflow.js");
    const { createTaskWorkflowTools } = await import("@/orchestration/workflows/tools.js");

    let throwOnce = true;
    const makeHandlers = () => ({
      onInvestigate: async () => {
        investigateCalls3 += 1;
        return makeInvestigation(task3.taskId);
      },
      onEngineerExecute: async (ct: CodingTask) => {
        engineerCalls3 += 1;
        if (throwOnce) {
          throwOnce = false;
          throw new Error("simulated crash during engineering");
        }
        return makeCoding(ct.taskId, ct.attemptNumber);
      },
      onVerify: async ({ taskId, attemptNumber }: { taskId: string; attemptNumber: number }) => {
        verifyCalls3 += 1;
        return makeVerification(taskId, attemptNumber, true);
      },
      onReconcilePrIntent: async () => undefined,
      onCreateDraftPr: async ({ taskId }: { taskId: string }) => ({
        taskId,
        created: true,
        githubPrNumber: 7,
        githubPrUrl: "https://github.com/acme/demo/pull/7",
        branchName: `nightwatch/${taskId}`
      })
    });

    const tools = createTaskWorkflowTools({
      taskId: task3.taskId,
      sessionId: "sess-resume",
      repositoryFullName: "acme/demo",
      artifacts: env3.artifacts,
      maxAttempts: 2,
      ...makeHandlers()
    });
    const toolsByName = Object.fromEntries(tools.map((t) => [t.name, t]));
    const workflow = buildTaskWorkflow(toolsByName, 2);
    const registry = new ToolRegistry({ validateInput: true });
    for (const t of tools) registry.register(t);
    const runtime = new OmegaRuntime({ tools: registry, providers: new ProviderRegistry() });
    const runner = new AgentWorkflowRunner({
      runtime,
      journal: {
        store: new FileOmegaDurableTaskJournalStore(join(dir3, "omega", "journal.jsonl")),
        runId: `nightwatch:${task3.taskId}`,
        epochId: "task"
      },
      onEvent: (ev) => {
        if (ev.kind === "workflow.checkpointed" && ev.checkpoint && !ev.path?.length) {
          env3.checkpointStore.save({
            workflowId: ev.workflowId,
            workflowRunId: ev.workflowRunId,
            taskId: task3.taskId,
            sessionId: "sess-resume",
            checkpoint: ev.checkpoint
          });
        }
      }
    });
    const run1 = await runner.run(workflow.workflow, {
      input: { taskId: task3.taskId, sessionId: "sess-resume", repositoryFullName: "acme/demo", maxAttempts: 2 }
    });
    expect(run1.status).toBe("failed");
    expect(investigateCalls3).toBe(1);
    expect(engineerCalls3).toBe(1);

    // Resume via executeTaskThroughWorkflow: Omega's failed checkpoint re-runs only the failed node
    // (engineer_attempt) and does not re-run completed nodes (investigate / policy_gate).
    const resumed = await executeTaskThroughWorkflow(
      {
        sessionId: "sess-resume",
        repositoryFullName: "acme/demo",
        artifacts: env3.artifacts,
        checkpointStore: env3.checkpointStore,
        logger: env3.logger,
        runtime,
        maxAttempts: 2,
        investigate: async () => {
          investigateCalls3 += 1;
          return makeInvestigation(task3.taskId);
        },
        engineer: async (ct: CodingTask) => {
          engineerCalls3 += 1;
          return makeCoding(ct.taskId, ct.attemptNumber);
        },
        verify: async ({ taskId, attemptNumber }: { taskId: string; attemptNumber: number }) => {
          verifyCalls3 += 1;
          return makeVerification(taskId, attemptNumber, true);
        },
        reconcilePrIntent: async () => undefined,
        createDraftPr: async ({ taskId }: { taskId: string }) => ({
          taskId,
          created: true,
          githubPrNumber: 7,
          githubPrUrl: "https://github.com/acme/demo/pull/7",
          branchName: `nightwatch/${taskId}`
        })
      },
      task3
    );
    expect(resumed.status).toBe("succeeded");
    expect(investigateCalls3).toBe(1); // NOT repeated
    expect(engineerCalls3).toBe(2); // failed engineer step re-ran
    expect(verifyCalls3).toBe(1);
    expect(env3.artifacts.loadLatest<PullRequestArtifact>(task3.taskId, "pr")?.data).toMatchObject({ created: true, githubPrNumber: 7 });
  });
});
