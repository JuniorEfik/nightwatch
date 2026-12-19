import type { ArtifactStore } from "../artifacts.js";
import type { CheckpointStore } from "../checkpoints/checkpoint-store.js";
import type { JsonlLogger } from "../../logging/logger.js";
import type { NightwatchMemory } from "../memory.js";
import type { OmegaRuntime } from "@future-agi/omega-core";
import type { AgentSpec } from "@future-agi/omega-sdk";
import type { DiscoveredTask, InvestigationReport } from "../../shared/domain.js";
import {
  loadInvestigationReport,
  type PullRequestArtifact
} from "../artifacts.js";
import {
  createTaskWorkflowTools,
  type TaskToolsDependencies
} from "../workflows/tools.js";
import { runTaskWorkflow, summarizeTaskOutcome, type TaskRunOutcome } from "../runner.js";
import { TransitionRecorder } from "../state-machine/transition-recorder.js";
import { branchNameForTask } from "../../integrations/github/worktree.js";

export interface TaskExecutorDependencies {
  sessionId: string;
  repositoryFullName: string;
  artifacts: ArtifactStore;
  checkpointStore: CheckpointStore;
  logger: JsonlLogger;
  memory?: NightwatchMemory;
  runtime: OmegaRuntime;
  agents?: readonly AgentSpec[];
  maxAttempts: number;
  onStateUpdated?: (update: { taskId: string; status: string; checkpointAt: string }) => void;
  investigate: (taskId: string) => Promise<InvestigationReport>;
  engineer: TaskToolsDependencies["onEngineerExecute"];
  verify: TaskToolsDependencies["onVerify"];
  reconcilePrIntent: TaskToolsDependencies["onReconcilePrIntent"];
  createDraftPr: TaskToolsDependencies["onCreateDraftPr"];
  taskStatus?: (taskId: string) => string;
}

export async function executeTaskThroughWorkflow(
  deps: TaskExecutorDependencies,
  task: DiscoveredTask
): Promise<TaskRunOutcome> {
  const recorder = new TransitionRecorder((deps.taskStatus?.(task.taskId) ?? "detected") as never, async (from, to, metadata) => {
    deps.logger.logEvent({
      sessionId: deps.sessionId,
      taskId: task.taskId,
      agent: "orchestrator",
      eventType: "task.state_transition",
      operation: `${from} -> ${to}`,
      result: "succeeded",
      ...(metadata ? { metadata } : {})
    });
    deps.onStateUpdated?.({
      taskId: task.taskId,
      status: to,
      checkpointAt: new Date().toISOString()
    });
  });

  const tools = createTaskWorkflowTools({
    taskId: task.taskId,
    sessionId: deps.sessionId,
    repositoryFullName: deps.repositoryFullName,
    artifacts: deps.artifacts,
    ...(deps.memory ? { memory: deps.memory } : {}),
    maxAttempts: deps.maxAttempts,
    onInvestigate: deps.investigate,
    ...(deps.engineer ? { onEngineerExecute: deps.engineer } : {}),
    ...(deps.verify ? { onVerify: deps.verify } : {}),
    ...(deps.reconcilePrIntent ? { onReconcilePrIntent: deps.reconcilePrIntent } : {}),
    ...(deps.createDraftPr ? { onCreateDraftPr: deps.createDraftPr } : {}),
    onRecordTransition: async (to, metadata) => {
      await recorder.advanceTo(to, metadata);
    }
  });

  const toolsByName = Object.fromEntries(tools.map((t) => [t.name, t]));

  const outcome = await runTaskWorkflow(
    {
      runtime: deps.runtime,
      toolsByName,
      ...(deps.agents ? { agents: deps.agents } : {}),
      checkpointStore: deps.checkpointStore,
      artifacts: deps.artifacts,
      logger: deps.logger,
      maxAttempts: deps.maxAttempts
    },
    {
      taskId: task.taskId,
      sessionId: deps.sessionId,
      repositoryFullName: deps.repositoryFullName,
      maxAttempts: deps.maxAttempts
    }
  );

  const summary = summarizeTaskOutcome(task.taskId, deps.artifacts);
  deps.onStateUpdated?.({
    taskId: task.taskId,
    status: summary.status,
    checkpointAt: new Date().toISOString()
  });
  return outcome;
}

export { loadInvestigationReport, branchNameForTask };
export type { PullRequestArtifact };
