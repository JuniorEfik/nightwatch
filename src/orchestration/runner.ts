import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonObject
} from "@future-agi/omega-core";
import type { OmegaRuntime } from "@future-agi/omega-core";
import type { AgentSpec } from "@future-agi/omega-sdk";
import type { ToolDefinition } from "@future-agi/omega-core";
import type { CheckpointStore } from "./checkpoints/checkpoint-store.js";
import type { JsonlLogger } from "../logging/logger.js";
import type { ArtifactStore, BlockedArtifact, FailedArtifact, PullRequestArtifact } from "./artifacts.js";
import { buildTaskWorkflow, type TaskWorkflowInput } from "./workflows/task-workflow.js";

export interface TaskRunnerDependencies {
  runtime: OmegaRuntime;
  toolsByName: Record<string, ToolDefinition>;
  agents?: readonly AgentSpec[];
  checkpointStore: CheckpointStore;
  artifacts: ArtifactStore;
  logger: JsonlLogger;
  maxAttempts: number;
  journalFilePath?: string;
}

export interface TaskRunOutcome {
  taskId: string;
  status: AgentWorkflowRunOutput["status"];
  resumed: boolean;
  startedAt: string;
  completedAt: string;
  supersteps: number;
  output: unknown;
}

export function summarizeTaskOutcome(
  taskId: string,
  artifacts: ArtifactStore
): { status: "pr_created" | "blocked" | "failed"; detail: string } {
  const pr = artifacts.loadLatest<PullRequestArtifact>(taskId, "pr")?.data;
  if (pr?.created) {
    return { status: "pr_created", detail: pr.githubPrUrl ?? "draft PR created" };
  }
  const blocked = artifacts.loadLatest<BlockedArtifact>(taskId, "blocked")?.data;
  if (blocked) {
    return { status: "blocked", detail: blocked.reasons.join("; ") };
  }
  const failed = artifacts.loadLatest<FailedArtifact>(taskId, "failed")?.data;
  if (failed) {
    return { status: "failed", detail: failed.reason };
  }
  return { status: "failed", detail: "Workflow finished without a terminal artifact" };
}

export async function runTaskWorkflow(
  deps: TaskRunnerDependencies,
  input: TaskWorkflowInput
): Promise<TaskRunOutcome> {
  const workflow = buildTaskWorkflow(deps.toolsByName, input.maxAttempts);
  const startedAt = new Date().toISOString();

  for (const definition of Object.values(deps.toolsByName)) {
    if (deps.runtime.tools.get(definition.name)) {
      deps.runtime.tools.unregister(definition.name);
    }
    deps.runtime.tools.register(definition);
  }

  const onEvent = (event: AgentWorkflowStreamEvent): void => {
    if (event.kind === "workflow.checkpointed" && event.checkpoint && !event.path?.length) {
      deps.checkpointStore.save({
        workflowId: event.workflowId,
        workflowRunId: event.workflowRunId,
        taskId: input.taskId,
        sessionId: input.sessionId,
        checkpoint: event.checkpoint
      });
      deps.logger.logEvent({
        sessionId: input.sessionId,
        taskId: input.taskId,
        agent: "orchestrator",
        eventType: "workflow.checkpointed",
        operation: `checkpoint phase=${event.checkpoint.phase} superstep=${event.checkpoint.superstep}`,
        result: "succeeded",
        checkpointRef: `checkpoints/${input.taskId}.json`,
        metadata: {
          completedNodeIds: [...event.checkpoint.completedNodeIds],
          nextNodeIds: [...event.checkpoint.nextNodeIds]
        }
      });
    } else if (event.kind === "workflow.step.finished" && event.step) {
      deps.logger.logEvent({
        sessionId: input.sessionId,
        taskId: input.taskId,
        agent: event.nodeKind === "agent" ? "omega-agent-step" : "orchestrator",
        eventType: "workflow.step.finished",
        operation: `step ${event.nodeId ?? "unknown"} (${event.step.status})`,
        result:
          event.step.status === "succeeded"
            ? "succeeded"
            : event.step.status === "failed"
              ? "failed"
              : "skipped",
        ...(event.step.error ? { error: event.step.error } : {})
      });
    }
  };

  const journalFilePath =
    deps.journalFilePath ??
    deps.checkpointStore.filePathFor(input.taskId).replace(/\.json$/, ".journal.jsonl");
  const journalStore = new FileOmegaDurableTaskJournalStore(journalFilePath);
  const runner = new AgentWorkflowRunner({
    runtime: deps.runtime,
    ...(deps.agents ? { agents: deps.agents } : {}),
    journal: { store: journalStore, runId: `nightwatch:${input.taskId}`, epochId: "task" },
    onEvent
  });

  const saved = deps.checkpointStore.load(input.taskId);
  const resumable = Boolean(saved && saved.checkpoint.phase !== "finished");

  let output: AgentWorkflowRunOutput;
  let resumed = false;

  const workflowInput = input as unknown as JsonObject;

  if (saved && resumable) {
    resumed = true;
    deps.logger.logRecovery({
      sessionId: input.sessionId,
      taskId: input.taskId,
      operation: `Resuming workflow from checkpoint phase=${saved.checkpoint.phase} superstep=${saved.checkpoint.superstep}`,
      result: "recovered",
      checkpointRef: `checkpoints/${input.taskId}.json`,
      metadata: {
        completedNodeIds: saved.checkpoint.completedNodeIds,
        nextNodeIds: saved.checkpoint.nextNodeIds
      }
    });
    output = await runner.resume(
      workflow.workflow,
      { input: workflowInput },
      {
        checkpoint: saved.checkpoint as unknown as AgentWorkflowCheckpoint,
        ...(saved.checkpoint.graphFingerprint ? {} : { allowUnfingerprintedCheckpoint: true })
      }
    );
  } else {
    output = await runner.run(workflow.workflow, {
      input: workflowInput
    });
  }

  const completedAt = new Date().toISOString();
  deps.logger.logEvent({
    sessionId: input.sessionId,
    taskId: input.taskId,
    agent: "orchestrator",
    eventType: "workflow.completed",
    operation: `task workflow ${output.status}${resumed ? " (resumed)" : ""}`,
    result: output.status === "succeeded" ? "succeeded" : "failed",
    durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
    metadata: { supersteps: output.supersteps, resumed }
  });

  return {
    taskId: input.taskId,
    status: output.status,
    resumed,
    startedAt,
    completedAt,
    supersteps: output.supersteps,
    output: output.output
  };
}
