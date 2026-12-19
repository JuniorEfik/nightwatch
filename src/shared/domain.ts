import { z } from "zod";

export const TASK_STATUSES = [
  "detected",
  "queued",
  "investigating",
  "investigated",
  "awaiting_policy",
  "approved_for_remediation",
  "engineering",
  "verifying",
  "verification_failed",
  "verified",
  "creating_pr",
  "pr_created",
  "blocked",
  "failed",
  "cancelled"
] as const;

export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "pr_created",
  "blocked",
  "failed",
  "cancelled"
]);

export const AGENT_NAMES = [
  "sentinel",
  "investigator",
  "engineer",
  "inspector",
  "morning-brief"
] as const;

export const AgentNameSchema = z.enum(AGENT_NAMES);
export type AgentName = z.infer<typeof AgentNameSchema>;

export const TASK_SOURCES = ["github_actions", "sonarqube"] as const;
export const TaskSourceSchema = z.enum(TASK_SOURCES);
export type TaskSource = z.infer<typeof TaskSourceSchema>;

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

export const RISK_LEVELS = ["low", "medium", "high", "prohibited"] as const;
export const RiskLevelSchema = z.enum(RISK_LEVELS);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const DIAGNOSIS_STATUSES = [
  "confirmed_root_cause",
  "probable_root_cause",
  "unconfirmed_hypothesis",
  "cannot_reproduce"
] as const;
export const DiagnosisStatusSchema = z.enum(DIAGNOSIS_STATUSES);
export type DiagnosisStatus = z.infer<typeof DiagnosisStatusSchema>;

export const VERIFICATION_CHECKS = [
  "test",
  "lint",
  "typecheck",
  "build",
  "sonarqube"
] as const;
export const VerificationCheckSchema = z.enum(VERIFICATION_CHECKS);
export type VerificationCheck = z.infer<typeof VerificationCheckSchema>;

export const CHECK_OUTCOMES = ["passed", "failed", "skipped", "unavailable"] as const;
export const CheckOutcomeSchema = z.enum(CHECK_OUTCOMES);
export type CheckOutcome = z.infer<typeof CheckOutcomeSchema>;

export const QUALITY_GATE_STATUSES = ["OK", "ERROR", "NONE", "UNAVAILABLE"] as const;
export const QualityGateStatusSchema = z.enum(QUALITY_GATE_STATUSES);
export type QualityGateStatus = z.infer<typeof QualityGateStatusSchema>;

export const DiscoveredTaskSchema = z.object({
  taskId: z.string().min(1),
  repositoryId: z.string().min(1),
  source: TaskSourceSchema,
  externalReference: z.string().min(1),
  title: z.string().min(1),
  failureSummary: z.string(),
  evidenceRefs: z.array(z.string()).default([]),
  severity: SeveritySchema,
  initialRisk: RiskLevelSchema,
  detectedAt: z.string().datetime()
});
export type DiscoveredTask = z.infer<typeof DiscoveredTaskSchema>;

export const SentinelOutputSchema = z.object({
  polledAt: z.string().datetime(),
  discoveredTasks: z.array(DiscoveredTaskSchema),
  skippedDuplicates: z.number().int().nonnegative()
});
export type SentinelOutput = z.infer<typeof SentinelOutputSchema>;

export const ReproductionSchema = z.object({
  attempted: z.boolean(),
  reproduced: z.boolean(),
  command: z.string().optional(),
  exitCode: z.number().int().nullable().optional(),
  outputSnippet: z.string().optional()
});

export const InvestigationReportSchema = z.object({
  taskId: z.string().min(1),
  problemDescription: z.string().min(1),
  diagnosisStatus: DiagnosisStatusSchema,
  confidenceScore: z.number().min(0).max(1),
  supportingEvidence: z.array(z.string()).default([]),
  affectedFiles: z.array(z.string()).default([]),
  reproduction: ReproductionSchema,
  recommendedFix: z.string(),
  allowedFiles: z.array(z.string()).default([]),
  riskClassification: RiskLevelSchema,
  verificationRequirements: z.array(VerificationCheckSchema).default([]),
  actionable: z.boolean(),
  blockingReason: z.string().optional()
});
export type InvestigationReport = z.infer<typeof InvestigationReportSchema>;

export const CodingTaskSchema = z.object({
  taskId: z.string().min(1),
  attemptNumber: z.number().int().positive(),
  repositoryPath: z.string().min(1),
  branchName: z.string().min(1),
  problem: z.string().min(1),
  evidence: z.array(z.string()),
  allowedFiles: z.array(z.string()),
  forbiddenPaths: z.array(z.string()),
  requiredChecks: z.array(z.string()),
  maxAttempts: z.number().int().positive(),
  previousVerificationFailure: z.string().optional()
});
export type CodingTask = z.infer<typeof CodingTaskSchema>;

export const CodingResultSchema = z.object({
  taskId: z.string().min(1),
  attemptNumber: z.number().int().positive(),
  success: z.boolean(),
  exitCode: z.number().int().nullable(),
  tirionSessionId: z.string().optional(),
  tirionOutcome: z.string().optional(),
  changedFiles: z.array(z.string()),
  diffReference: z.string().optional(),
  summary: z.string(),
  error: z.string().optional(),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime()
});
export type CodingResult = z.infer<typeof CodingResultSchema>;

export const VerificationReportSchema = z.object({
  taskId: z.string().min(1),
  attemptNumber: z.number().int().positive(),
  accepted: z.boolean(),
  checks: z.object({
    diffPolicy: z.enum(["passed", "failed"]),
    test: CheckOutcomeSchema,
    lint: CheckOutcomeSchema,
    typecheck: CheckOutcomeSchema,
    build: CheckOutcomeSchema,
    sonarqube: CheckOutcomeSchema
  }),
  qualityGateStatus: QualityGateStatusSchema,
  failureEvidence: z.array(z.string()),
  retryRecommended: z.boolean(),
  verifiedAt: z.string().datetime()
});
export type VerificationReport = z.infer<typeof VerificationReportSchema>;

export const ALLOWED_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  detected: ["queued", "blocked", "cancelled"],
  queued: ["investigating", "blocked", "cancelled"],
  investigating: ["investigated", "blocked", "failed", "cancelled"],
  investigated: ["awaiting_policy", "blocked", "cancelled"],
  awaiting_policy: ["approved_for_remediation", "blocked", "cancelled"],
  approved_for_remediation: ["engineering", "cancelled"],
  engineering: ["verifying", "verification_failed", "failed", "blocked", "cancelled"],
  verifying: ["verified", "verification_failed", "blocked", "failed", "cancelled"],
  verification_failed: ["engineering", "failed", "blocked", "cancelled"],
  verified: ["creating_pr", "cancelled"],
  creating_pr: ["pr_created", "failed", "cancelled"],
  pr_created: [],
  blocked: [],
  failed: [],
  cancelled: []
};

export class InvalidStateTransitionError extends Error {
  readonly from: TaskStatus;
  readonly to: TaskStatus;

  constructor(from: TaskStatus, to: TaskStatus) {
    super(`Invalid task state transition: ${from} -> ${to}`);
    this.name = "InvalidStateTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) {
    throw new InvalidStateTransitionError(from, to);
  }
}

export function transitionTask(from: TaskStatus, to: TaskStatus): TaskStatus {
  assertTransition(from, to);
  return to;
}

export function isTerminalStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}
