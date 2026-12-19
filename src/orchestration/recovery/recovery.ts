import type { CheckpointStore, SavedCheckpoint } from "../checkpoints/checkpoint-store.js";
import type { ArtifactStore, PullRequestArtifact } from "../artifacts.js";
import type { JsonlLogger } from "../../logging/logger.js";
import {
  TERMINAL_TASK_STATUSES,
  type TaskStatus
} from "../../shared/domain.js";

export interface RecoverableTask {
  taskId: string;
  status: TaskStatus;
  branchName?: string | null;
}

export interface RecoveryDecision {
  taskId: string;
  action: "resume_workflow" | "reconcile_pr" | "already_terminal" | "restart_from_detected";
  checkpoint?: SavedCheckpoint;
  reason: string;
}

export interface RecoveryDependencies {
  checkpointStore: CheckpointStore;
  artifacts: ArtifactStore;
  logger: JsonlLogger;
  reconcilePrIntent?: (taskId: string, branchName?: string) => Promise<PullRequestArtifact | undefined>;
}

export async function recoverInterruptedTasks(
  deps: RecoveryDependencies,
  sessionId: string,
  tasks: readonly RecoverableTask[]
): Promise<RecoveryDecision[]> {
  const decisions: RecoveryDecision[] = [];

  deps.logger.logRecovery({
    sessionId,
    operation: `Scanning ${tasks.length} task(s) for interrupted work after restart`,
    result: "recovered"
  });

  for (const task of tasks) {
    const checkpoint = deps.checkpointStore.load(task.taskId);

    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      decisions.push({
        taskId: task.taskId,
        action: "already_terminal",
        ...(checkpoint ? { checkpoint } : {}),
        reason: `Task already in terminal state "${task.status}"`
      });
      continue;
    }

    if (task.status === "creating_pr") {
      const existingPr = await deps.reconcilePrIntent?.(task.taskId, task.branchName ?? undefined);
      if (existingPr?.created) {
        deps.artifacts.save(task.taskId, "pr", existingPr);
        deps.logger.logRecovery({
          sessionId,
          taskId: task.taskId,
          operation: "Reconciled externally created draft PR from GitHub state",
          result: "recovered",
          metadata: { githubPrNumber: existingPr.githubPrNumber ?? null }
        });
        decisions.push({
          taskId: task.taskId,
          action: "reconcile_pr",
          ...(checkpoint ? { checkpoint } : {}),
          reason: "Existing PR confirmed on GitHub; no duplicate PR created"
        });
        continue;
      }
    }

    if (checkpoint && checkpoint.checkpoint.phase !== "finished") {
      deps.logger.logRecovery({
        sessionId,
        taskId: task.taskId,
        operation: `Resuming from saved checkpoint phase=${checkpoint.checkpoint.phase} superstep=${checkpoint.checkpoint.superstep}`,
        result: "recovered",
        checkpointRef: `checkpoints/${task.taskId}.json`,
        metadata: {
          completedNodeIds: checkpoint.checkpoint.completedNodeIds,
          nextNodeIds: checkpoint.checkpoint.nextNodeIds
        }
      });
      decisions.push({
        taskId: task.taskId,
        action: "resume_workflow",
        checkpoint,
        reason: `Resuming from phase=${checkpoint.checkpoint.phase}, next=[${checkpoint.checkpoint.nextNodeIds.join(", ")}]`
      });
      continue;
    }

    decisions.push({
      taskId: task.taskId,
      action: "restart_from_detected",
      reason: checkpoint
        ? "Checkpoint already finished; evaluating persisted artifacts"
        : "No checkpoint found; workflow will start from the first incomplete artifact"
    });
  }

  deps.logger.logRecovery({
    sessionId,
    operation: `Recovery scan completed: ${decisions.filter((d) => d.action === "resume_workflow" || d.action === "reconcile_pr").length} task(s) resumed/reconciled`,
    result: "recovered",
    metadata: {
      decisions: decisions.map((d) => ({ taskId: d.taskId, action: d.action }))
    }
  });

  return decisions;
}
