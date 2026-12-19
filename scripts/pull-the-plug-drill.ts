import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OmegaRuntime, ProviderRegistry, ToolRegistry } from "@future-agi/omega-core";
import { FileArtifactStore } from "../src/orchestration/artifacts.js";
import { CheckpointStore } from "../src/orchestration/checkpoints/checkpoint-store.js";
import { JsonlLogger } from "../src/logging/logger.js";
import { NightwatchScheduler } from "../src/orchestration/scheduling/scheduler.js";
import { SessionStateStore } from "../src/orchestration/session/session-store.js";
import { NightShiftOrchestrator } from "../src/orchestration/session/orchestrator.js";
import type {
  CodingResult,
  CodingTask,
  DiscoveredTask,
  InvestigationReport,
  VerificationReport
} from "../src/shared/domain.js";
import type { GitHubEventPoller, TaskDedupeStore } from "../src/integrations/github/poller.js";
import type { SentinelMonitor, SentinelMonitorResult } from "../src/services/investigation/sentinel-monitor.js";
import type { InvestigationService } from "../src/services/investigation/investigation-service.js";
import type { EngineerService } from "../src/integrations/tirion/engineer-service.js";
import type { InspectorService } from "../src/services/verification/inspector-service.js";
import type { PullRequestService } from "../src/services/pr/pull-request-service.js";

/**
 * Pull-the-plug drill harness.
 * Mode "run": processes one task, persist checkpoints, then hangs during engineering (parent SIGKILLs).
 * Mode "resume": restarts on the same state directory; orchestrator recovers and resumes from checkpoint.
 */
const dir = process.env.NW_DRILL_DIR;
const mode = process.env.NW_DRILL_MODE ?? "run";
if (!dir) throw new Error("NW_DRILL_DIR is required");

const taskId = "nw-drill-task-1";
const task: DiscoveredTask = {
  taskId,
  repositoryId: "repo-drill",
  source: "github_actions",
  externalReference: "run:9001:attempt:1:job:1",
  title: "CI failure: drill — test",
  failureSummary: "Drill task",
  evidenceRefs: ["https://github.com/acme/demo/actions/runs/9001"],
  severity: "high",
  initialRisk: "low",
  detectedAt: "2026-12-18T01:00:00.000Z"
};

const countersFile = join(dir, "counters.json");
function bumpCounter(key: string): number {
  const current = existsSync(countersFile)
    ? (JSON.parse(readFileSync(countersFile, "utf8")) as Record<string, number>)
    : {};
  current[key] = (current[key] ?? 0) + 1;
  writeFileSync(countersFile, JSON.stringify(current, null, 2));
  return current[key];
}

const artifacts = new FileArtifactStore(join(dir, "artifacts"));
const checkpointStore = new CheckpointStore({ baseDir: join(dir, "omega"), fsync: false });
const logger = new JsonlLogger({ runsDir: join(dir, "runs"), mirrorToConsole: true });
const scheduler = new NightwatchScheduler({
  stateFilePath: join(dir, "omega", "schedule.json"),
  pollIntervalMs: 60_000
});

const investigation: InvestigationReport = {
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

const monitor = {
  runCycle: async (): Promise<SentinelMonitorResult> => {
    const discovered = mode === "run" && bumpCounter("monitor") === 1 ? [task] : [];
    return {
      polledAt: new Date().toISOString(),
      discoveredTasks: discovered,
      skippedDuplicates: 0,
      prioritizedTasks: discovered.map((t) => ({ task: t, priorityScore: 80, recommendedForInvestigation: true })),
      recommendedTasks: discovered
    };
  }
} as unknown as SentinelMonitor;

const investigationService = {
  investigate: async () => {
    bumpCounter("investigate");
    artifacts.save(taskId, "investigation", investigation);
    return { report: investigation, evidence: {} as never };
  }
} as unknown as InvestigationService;

const engineerService = {
  execute: async (codingTask: CodingTask) => {
    const n = bumpCounter("engineer");
    logger.logEvent({
      sessionId: "drill",
      taskId,
      agent: "engineer",
      eventType: "drill.engineering_started",
      operation: `Engineering attempt ${codingTask.attemptNumber} (call ${n})`,
      result: "started"
    });
    if (mode === "run" || mode === "resume-hang") {
      // Hang (keeping the event loop alive) until the parent kills us with SIGKILL
      await new Promise<void>(() => {
        setInterval(() => undefined, 60_000);
      });
    }
    const result: CodingResult = {
      taskId,
      attemptNumber: codingTask.attemptNumber,
      success: true,
      exitCode: 0,
      changedFiles: ["src/orders/total.ts"],
      summary: "Fixed rounding",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    };
    const deterministicWorktreePath = join(dir, "wt", `nightwatch-${taskId}`);
    mkdirSync(deterministicWorktreePath, { recursive: true });
    artifacts.save(taskId, "coding", result, codingTask.attemptNumber);
    return {
      result,
      worktree: {
        repoPath: dir,
        worktreePath: deterministicWorktreePath,
        branchName: `nightwatch/${taskId}`,
        baseRef: "main"
      }
    };
  }
} as unknown as EngineerService;

const inspectorServiceFactory = (): InspectorService =>
  ({
    verify: async ({ taskId: tid, attemptNumber }: { taskId: string; attemptNumber: number }) => {
      bumpCounter("verify");
      const report: VerificationReport = {
        taskId: tid,
        attemptNumber,
        accepted: true,
        checks: {
          diffPolicy: "passed",
          test: "passed",
          lint: "passed",
          typecheck: "passed",
          build: "passed",
          sonarqube: "passed"
        },
        qualityGateStatus: "OK",
        failureEvidence: [],
        retryRecommended: false,
        verifiedAt: new Date().toISOString()
      };
      artifacts.save(tid, "verification", report, attemptNumber);
      return { report, checkDetails: {} };
    }
  }) as unknown as InspectorService;

const pullRequestService = {
  reconcileExistingPr: async () => undefined,
  createDraftPullRequest: async ({ taskId: tid }: { taskId: string }) => {
    bumpCounter("pr");
    const artifact = {
      taskId: tid,
      created: true,
      githubPrNumber: 42,
      githubPrUrl: "https://github.com/acme/demo/pull/42",
      branchName: `nightwatch/${tid}`
    };
    artifacts.save(tid, "pr", artifact);
    return { artifact, intent: {} as never };
  }
} as unknown as PullRequestService;

const sessionStateStore = new SessionStateStore(join(dir, "omega", "session-state.json"));
const maxAttempts = 2;
const orchestrator = new NightShiftOrchestrator({
  repositoryId: "repo-drill",
  repositoryFullName: "acme/demo",
  defaultBranch: "main",
  mainRepoPath: dir,
  worktreesRoot: join(dir, "wt"),
  artifacts,
  checkpointStore,
  logger,
  runtime: new OmegaRuntime({ tools: new ToolRegistry(), providers: new ProviderRegistry() }),
  scheduler,
  poller: {} as GitHubEventPoller,
  dedupeStore: {} as TaskDedupeStore,
  monitor,
  investigationService,
  engineerService,
  inspectorServiceFactory,
  pullRequestService,
  sessionStateStore,
  maxAttempts,
  pollIntervalMs: 60_000,
  targetDurationMs: mode === "resume" || mode === "resume-hang" ? 1 : 60_000,
  sleep: async (ms) => {
    await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 50)));
  },
  now: () => new Date()
});

if (mode === "resume" || mode === "resume-hang") {
  // Resume mode: the orchestrator constructor detects the interrupted running session,
  // run() performs the recovery scan (resuming the interrupted task from checkpoint), then exits immediately.
  const result = await orchestrator.run();
  process.stdout.write(`${JSON.stringify({ mode, result })}\n`);
} else {
  const report = await orchestrator.runCycle();
  process.stdout.write(`${JSON.stringify({ mode, report })}\n`);
}
