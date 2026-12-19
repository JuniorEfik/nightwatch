import { tool, type JsonObject, type ToolDefinition } from "@future-agi/omega-core";
import { z } from "zod";
import {
  CodingResultSchema,
  InvestigationReportSchema,
  VerificationReportSchema,
  evaluateRemediationPolicy,
  shouldRetryVerification,
  type CodingResult,
  type CodingTask,
  type InvestigationReport,
  type VerificationReport
} from "../../agents/contracts.js";
import {
  loadInvestigationReport,
  loadLatestCodingResult,
  type ArtifactStore,
  type BlockedArtifact,
  type FailedArtifact,
  type PullRequestArtifact
} from "../artifacts.js";
import type { NightwatchMemory } from "../memory.js";
import type { TaskStatus } from "../../shared/domain.js";

export interface TaskToolsDependencies {
  taskId: string;
  sessionId: string;
  repositoryFullName: string;
  artifacts: ArtifactStore;
  memory?: NightwatchMemory;
  maxAttempts: number;
  onInvestigate?: (taskId: string) => Promise<InvestigationReport>;
  onEngineerExecute?: (task: CodingTask) => Promise<CodingResult>;
  onVerify?: (input: {
    taskId: string;
    attemptNumber: number;
    investigation: InvestigationReport;
    codingResult: CodingResult;
  }) => Promise<VerificationReport>;
  onReconcilePrIntent?: (taskId: string) => Promise<PullRequestArtifact | undefined>;
  onCreateDraftPr?: (input: {
    taskId: string;
    investigation?: InvestigationReport;
    verification?: VerificationReport;
  }) => Promise<PullRequestArtifact>;
  onRecordTransition?: (to: TaskStatus, metadata?: Record<string, unknown>) => Promise<void> | void;
}

export function createTaskWorkflowTools(deps: TaskToolsDependencies): ToolDefinition[] {
  const { taskId, artifacts } = deps;

  const invokeInvestigator = tool({
    name: "invoke_investigator",
    description: "Run the Investigator node over the normalized task and persist its validated investigation report.",
    inputSchema: {},
    annotations: { readOnly: false, idempotent: true },
    execute: async (): Promise<JsonObject> => {
      if (!deps.onInvestigate) {
        throw new Error("Investigator handler is not configured");
      }
      await deps.onRecordTransition?.("investigating");
      const report = await deps.onInvestigate(taskId);
      const validated = InvestigationReportSchema.parse(report);
      artifacts.save(taskId, "investigation", validated);
      await deps.onRecordTransition?.("awaiting_policy");
      return validated as unknown as JsonObject;
    }
  });

  const policyGate = tool({
    name: "policy_gate",
    description: "Apply the deterministic remediation safety policy to the persisted investigation report.",
    inputSchema: {},
    annotations: { readOnly: true, idempotent: true },
    execute: async (): Promise<JsonObject> => {
      const report = loadInvestigationReport(artifacts, taskId);
      if (!report) {
        throw new Error(`No investigation report found for task ${taskId}`);
      }
      const decision = evaluateRemediationPolicy(report);
      if (!decision.approved) {
        const blocked: BlockedArtifact = {
          taskId,
          outcome: "blocked",
          reasons: decision.reasons,
          riskClassification: report.riskClassification
        };
        artifacts.save(taskId, "blocked", blocked);
        await deps.onRecordTransition?.("blocked", { reasons: decision.reasons });
      } else {
        await deps.onRecordTransition?.("approved_for_remediation");
      }
      return { approved: decision.approved, reasons: decision.reasons };
    }
  });

  const recordBlocked = tool({
    name: "record_blocked",
    description: "Persist the blocked task outcome and reasons.",
    inputSchema: {},
    annotations: { readOnly: false, idempotent: true },
    execute: async (): Promise<JsonObject> => {
      const report = loadInvestigationReport(artifacts, taskId);
      const decision = evaluateRemediationPolicy(
        report ?? {
          actionable: false,
          diagnosisStatus: "cannot_reproduce",
          riskClassification: "high",
          confidenceScore: 0,
          affectedFiles: [],
          allowedFiles: [],
          blockingReason: "Missing investigation report"
        }
      );
      const blocked: BlockedArtifact = {
        taskId,
        outcome: "blocked",
        reasons: decision.reasons.length > 0 ? decision.reasons : ["Blocked by policy gate"],
        riskClassification: report?.riskClassification
      };
      artifacts.save(taskId, "blocked", blocked);
      return blocked as unknown as JsonObject;
    }
  });

  const engineerAttempt = tool({
    name: "engineer_attempt",
    description: "Run one bounded remediation attempt through the Engineer agent and Sonar Tirion worker.",
    inputSchema: {},
    // Safe to re-run after a crash: it only edits the isolated worktree (no external side effects).
    annotations: { readOnly: false, idempotent: true },
    execute: async (): Promise<JsonObject> => {
      if (!deps.onEngineerExecute) {
        throw new Error("Engineer execute handler is not configured");
      }
      await deps.onRecordTransition?.("engineering");
      const previousAttempts = artifacts.count(taskId, "coding");
      const attemptNumber = previousAttempts + 1;
      const report = loadInvestigationReport(artifacts, taskId);
      const prevVerification = artifacts.loadLatest<VerificationReport>(taskId, "verification")?.data;
      const task: CodingTask = {
        taskId,
        attemptNumber,
        repositoryPath: "",
        branchName: `nightwatch/${taskId}`,
        problem: report?.problemDescription ?? `Remediate task ${taskId}`,
        evidence: report?.supportingEvidence ?? [],
        allowedFiles: report?.allowedFiles ?? [],
        forbiddenPaths: [".git", ".env", ".env.*", ".github/workflows", "sonar-project.properties"],
        requiredChecks: report?.verificationRequirements ?? ["test", "typecheck", "build"],
        maxAttempts: deps.maxAttempts,
        ...(prevVerification?.failureEvidence?.length
          ? { previousVerificationFailure: prevVerification.failureEvidence.join("\n") }
          : {})
      };
      const rawResult = await deps.onEngineerExecute(task);
      const validated = CodingResultSchema.parse({ ...rawResult, attemptNumber });
      artifacts.save(taskId, "coding", validated, attemptNumber);
      await deps.memory?.remember({
        kind: "episodic",
        content: `Task ${taskId} attempt ${attemptNumber}: ${
          validated.success ? "Tirion produced changes" : validated.error ?? "Tirion failed"
        }. Changed files: ${validated.changedFiles.join(", ") || "none"}`,
        tags: ["engineering", `task:${taskId}`],
        importance: 0.5
      });
      return validated as unknown as JsonObject;
    }
  });

  const runVerification = tool({
    name: "run_verification",
    description: "Run the Inspector agent's independent verification checks and persist the report.",
    inputSchema: {},
    annotations: { readOnly: false, idempotent: true },
    execute: async (): Promise<JsonObject> => {
      if (!deps.onVerify) {
        throw new Error("Verify handler is not configured");
      }
      await deps.onRecordTransition?.("verifying");
      const coding = loadLatestCodingResult(artifacts, taskId);
      const investigation = loadInvestigationReport(artifacts, taskId);
      if (!coding || !investigation) {
        throw new Error(`Missing coding or investigation artifacts for task ${taskId}`);
      }
      const report = await deps.onVerify({
        taskId,
        attemptNumber: coding.attemptNumber,
        investigation,
        codingResult: coding
      });
      const validated = VerificationReportSchema.parse(report);
      artifacts.save(taskId, "verification", validated, coding.attemptNumber);
      if (validated.qualityGateStatus === "OK") {
        await deps.memory?.remember({
          kind: "semantic",
          content: `Verified fix for task ${taskId}: ${investigation.problemDescription}. Changed files: ${coding.changedFiles.join(", ")}`,
          tags: ["verified-fix", `task:${taskId}`],
          importance: 0.8
        });
      }
      return validated as unknown as JsonObject;
    }
  });

  const verificationGate = tool({
    name: "verification_gate",
    description: "Apply the deterministic verification decision policy to determine whether to advance, retry within bounds, or mark failed.",
    inputSchema: {},
    annotations: { readOnly: true, idempotent: true },
    execute: async (): Promise<JsonObject> => {
      const report = artifacts.loadLatest<VerificationReport>(taskId, "verification")?.data;
      if (!report) {
        throw new Error(`No verification report found for task ${taskId}`);
      }
      if (report.accepted) {
        await deps.onRecordTransition?.("verified");
        return { accepted: true, retryRecommended: false, blocked: false, attemptNumber: report.attemptNumber };
      }
      const serviceUnavailable =
        report.checks.sonarqube === "unavailable" || report.qualityGateStatus === "UNAVAILABLE";
      if (serviceUnavailable) {
        const blocked: BlockedArtifact = {
          taskId,
          outcome: "blocked",
          reasons: ["Required verification service unavailable (SonarQube)"],
          riskClassification: "medium"
        };
        artifacts.save(taskId, "blocked", blocked);
        await deps.onRecordTransition?.("blocked", { reason: "verification service unavailable" });
        return { accepted: false, retryRecommended: false, blocked: true, attemptNumber: report.attemptNumber };
      }
      const retryRecommended = shouldRetryVerification(report, deps.maxAttempts);
      if (retryRecommended) {
        await deps.onRecordTransition?.("verification_failed", { attemptNumber: report.attemptNumber });
        return { accepted: false, retryRecommended: true, blocked: false, attemptNumber: report.attemptNumber };
      }
      const failed: FailedArtifact = {
        taskId,
        outcome: "failed",
        reason: `Verification rejected after attempt ${report.attemptNumber}`,
        attempts: report.attemptNumber,
        failureEvidence: report.failureEvidence
      };
      artifacts.save(taskId, "failed", failed);
      await deps.onRecordTransition?.("failed", { reason: failed.reason });
      return { accepted: false, retryRecommended: false, blocked: false, attemptNumber: report.attemptNumber };
    }
  });

  const markFailed = tool({
    name: "mark_failed",
    description: "Persist the terminal failed outcome for a task whose remediation attempts were exhausted or blocked from retry.",
    inputSchema: {},
    annotations: { readOnly: false, idempotent: true },
    execute: async (): Promise<JsonObject> => {
      const report = artifacts.loadLatest<VerificationReport>(taskId, "verification")?.data;
      const failed: FailedArtifact = {
        taskId,
        outcome: "failed",
        reason: report
          ? `Remediation failed after ${report.attemptNumber} attempt(s)`
          : "Remediation failed before verification",
        attempts: report?.attemptNumber ?? artifacts.count(taskId, "coding"),
        failureEvidence: report?.failureEvidence ?? []
      };
      artifacts.save(taskId, "failed", failed);
      return failed as unknown as JsonObject;
    }
  });

  const reconcilePrIntent = tool({
    name: "reconcile_pr_intent",
    description: "Check GitHub for an already-created PR on this task's branch before creating a new one (crash reconciliation).",
    inputSchema: {},
    annotations: { readOnly: true, idempotent: true },
    execute: async (): Promise<JsonObject> => {
      if (!deps.onReconcilePrIntent) return { found: false };
      const existing = await deps.onReconcilePrIntent(taskId);
      if (existing && existing.created) {
        artifacts.save(taskId, "pr", existing);
        return { found: true, pr: existing as unknown as JsonObject };
      }
      return { found: false };
    }
  });

  const createDraftPr = tool({
    name: "create_draft_pr",
    description: "Create the draft GitHub pull request for a verified fix (idempotent).",
    inputSchema: {},
    annotations: { readOnly: false, idempotent: true },
    execute: async (): Promise<JsonObject> => {
      if (!deps.onCreateDraftPr) {
        throw new Error("Draft PR handler is not configured");
      }
      const existing = artifacts.loadLatest<PullRequestArtifact>(taskId, "pr")?.data;
      if (existing?.created) {
        await deps.onRecordTransition?.("pr_created", {
          githubPrNumber: existing.githubPrNumber ?? 0
        });
        return existing as unknown as JsonObject;
      }
      await deps.onRecordTransition?.("creating_pr");
      const result = await deps.onCreateDraftPr({
        taskId,
        investigation: loadInvestigationReport(artifacts, taskId),
        verification: artifacts.loadLatest<VerificationReport>(taskId, "verification")?.data
      });
      const validated = z
        .object({
          taskId: z.string(),
          created: z.boolean(),
          githubPrId: z.string().optional(),
          githubPrNumber: z.number().int().optional(),
          githubPrUrl: z.string().url().optional(),
          branchName: z.string().optional(),
          error: z.string().optional()
        })
        .parse(result);
      artifacts.save(taskId, "pr", validated);
      if (validated.created) {
        await deps.onRecordTransition?.("pr_created", {
          githubPrNumber: validated.githubPrNumber ?? 0
        });
      } else {
        await deps.onRecordTransition?.("failed", { reason: validated.error ?? "PR creation failed" });
      }
      return validated as unknown as JsonObject;
    }
  });

  return [
    invokeInvestigator,
    policyGate,
    recordBlocked,
    engineerAttempt,
    runVerification,
    verificationGate,
    markFailed,
    reconcilePrIntent,
    createDraftPr
  ];
}
