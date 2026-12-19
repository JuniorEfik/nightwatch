import { z } from "zod";
import {
  DiagnosisStatusSchema,
  InvestigationReportSchema,
  RiskLevelSchema,
  VerificationCheckSchema,
  type DiagnosisStatus,
  type DiscoveredTask,
  type InvestigationReport,
  type RiskLevel,
  type VerificationCheck
} from "../../shared/domain.js";
import { isForbiddenRepoPath } from "../../security/path-validator.js";
import type { EvidenceBundle } from "./evidence.js";

export class DiagnosisConsistencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiagnosisConsistencyError";
  }
}

export interface AnalysisDraft {
  problemDescription: string;
  diagnosisStatus: DiagnosisStatus;
  confidenceScore: number;
  supportingEvidence: string[];
  affectedFiles: string[];
  recommendedFix: string;
  allowedFiles: string[];
  riskClassification: RiskLevel;
  verificationRequirements: VerificationCheck[];
  actionable: boolean;
  blockingReason?: string;
}

export const AnalysisDraftSchema = z.object({
  problemDescription: z.string().min(1),
  diagnosisStatus: DiagnosisStatusSchema,
  confidenceScore: z.number().min(0).max(1),
  supportingEvidence: z.array(z.string()).default([]),
  affectedFiles: z.array(z.string()).default([]),
  recommendedFix: z.string().default(""),
  allowedFiles: z.array(z.string()).default([]),
  riskClassification: RiskLevelSchema,
  verificationRequirements: z.array(VerificationCheckSchema).default([]),
  actionable: z.boolean(),
  blockingReason: z.string().optional()
});

const HIGH_RISK_FILE_PATTERNS = [
  /(?:^|\/)auth(?:\/|$)/i,
  /(?:^|\/)security(?:\/|$)/i,
  /(?:^|\/)billing(?:\/|$)/i,
  /(?:^|\/)payments?(?:\/|$)/i,
  /(?:^|\/)crypto(?:\/|$)/i,
  /(?:^|\/)migrations?(?:\/|$)/i,
  /(?:^|\/)infra(?:\/|$)/i,
  /(?:^|\/)terraform(?:\/|$)/i,
  /\.(?:env|pem|key)(?:\.|$)/i
];

export function classifyFileRisk(files: readonly string[]): RiskLevel {
  if (files.length === 0) return "medium";
  if (files.some((file) => /\.github\/workflows|sonar-project\.properties|^\.env/i.test(file))) {
    return "prohibited";
  }
  if (files.some((file) => HIGH_RISK_FILE_PATTERNS.some((pattern) => pattern.test(file)))) {
    return "high";
  }
  if (files.length > 8) return "high";
  return "low";
}

export function enforceDiagnosisConsistency(draft: AnalysisDraft): AnalysisDraft {
  const evidenceCount = draft.supportingEvidence.filter((e) => e.trim().length > 0).length;
  const hasFiles = draft.affectedFiles.length > 0;

  if (draft.diagnosisStatus === "confirmed_root_cause") {
    if (evidenceCount < 2 || !hasFiles) {
      throw new DiagnosisConsistencyError(
        "confirmed_root_cause requires at least two concrete evidence items and at least one affected file"
      );
    }
  }
  if (draft.diagnosisStatus === "cannot_reproduce" && draft.confidenceScore > 0.35) {
    throw new DiagnosisConsistencyError(
      "cannot_reproduce diagnosis cannot claim high confidence (> 0.35)"
    );
  }
  if (draft.diagnosisStatus === "unconfirmed_hypothesis" && draft.confidenceScore > 0.55) {
    throw new DiagnosisConsistencyError(
      "unconfirmed_hypothesis cannot claim confirmation-level confidence (> 0.55)"
    );
  }
  return draft;
}

function extractFailureReason(evidence: EvidenceBundle): string {
  const firstError = evidence.errorLines[0];
  if (firstError) return firstError.slice(0, 300);
  const failedStep = evidence.jobMetadata.flatMap((job) => job.failedSteps)[0];
  if (failedStep) return `Failed step: ${failedStep}`;
  return "CI job failed without an explicit error line in captured logs";
}

export function analyzeEvidenceDeterministically(
  task: DiscoveredTask,
  evidence: EvidenceBundle
): AnalysisDraft {
  const testFile = evidence.affectedTestFiles[0];
  const safeCandidateFiles = evidence.candidateFiles.filter((file) => !isForbiddenRepoPath(file));
  const stackSourceFiles = evidence.stackFrames
    .map((frame) => frame.file)
    .filter((file) => !isForbiddenRepoPath(file) && !/\.(test|spec)\./i.test(file));
  const sourceCandidates = safeCandidateFiles.filter((file) => !/\.(test|spec)\./i.test(file));
  // Allow fixing every non-test source file implicated by the failure (bounded), not just the first,
  // so multi-module failures can be remediated within the diff policy scope.
  const nonTestFiles = [...new Set([...stackSourceFiles, ...sourceCandidates])].slice(0, 5);
  const safeTestFile = evidence.affectedTestFiles.find((file) => !isForbiddenRepoPath(file));
  // Prefer the non-test source file(s) under test; fall back to the test file only when no source is known.
  const primaryFile = nonTestFiles[0] ?? safeTestFile ?? safeCandidateFiles[0];

  const affectedFiles = nonTestFiles.length > 0 ? nonTestFiles : primaryFile ? [primaryFile] : [];
  const allowedFiles = affectedFiles.filter((file) => !isForbiddenRepoPath(file));

  let risk = classifyFileRisk(affectedFiles);
  if (task.initialRisk === "prohibited") risk = "prohibited";
  else if (task.initialRisk === "high" && risk === "low") risk = "high";

  const supportingEvidence: string[] = [];
  for (const line of evidence.errorLines.slice(0, 5)) {
    supportingEvidence.push(`log: ${line.slice(0, 240)}`);
  }
  for (const frame of evidence.stackFrames.slice(0, 3)) {
    supportingEvidence.push(
      `stack: ${frame.file}${frame.line ? `:${frame.line}` : ""}`
    );
  }
  for (const job of evidence.jobMetadata.slice(0, 3)) {
    if (job.failedSteps.length > 0) {
      supportingEvidence.push(`job ${job.name}: failed steps ${job.failedSteps.join(", ")}`);
    }
  }

  const hasConcreteLocation = Boolean(primaryFile) && supportingEvidence.length >= 2;
  const reproduced = evidence.reproduction.attempted && evidence.reproduction.reproduced;

  let diagnosisStatus: DiagnosisStatus;
  let confidenceScore: number;

  if (reproduced && hasConcreteLocation && evidence.errorLines.length > 0) {
    diagnosisStatus = "confirmed_root_cause";
    confidenceScore = 0.9;
  } else if (reproduced && hasConcreteLocation) {
    diagnosisStatus = "confirmed_root_cause";
    confidenceScore = 0.78;
  } else if (!evidence.reproduction.attempted && hasConcreteLocation) {
    diagnosisStatus = "probable_root_cause";
    confidenceScore = 0.72;
  } else if (hasConcreteLocation && supportingEvidence.length >= 1) {
    diagnosisStatus = "probable_root_cause";
    confidenceScore = 0.66;
  } else if (supportingEvidence.length > 0) {
    diagnosisStatus = "unconfirmed_hypothesis";
    confidenceScore = 0.4;
  } else {
    diagnosisStatus = "cannot_reproduce";
    confidenceScore = 0.2;
  }

  if (evidence.warnings.some((w) => w.includes("No explicit error lines"))) {
    diagnosisStatus =
      diagnosisStatus === "confirmed_root_cause" ? "probable_root_cause" : diagnosisStatus;
    confidenceScore = Math.min(confidenceScore, 0.7);
  }

  const errorSummary = extractFailureReason(evidence);
  const problemDescription = `${task.title}: ${errorSummary}`;

  const recommendedFix = affectedFiles.length > 0
    ? `Inspect ${affectedFiles[0]} around the failing path and make the smallest targeted change that resolves: ${errorSummary}`
    : "Inspect the failing job logs to identify the affected source file before attempting changes";

  const blockingReasons: string[] = [];
  if (risk === "prohibited" || risk === "high") {
    blockingReasons.push(`Affected files require human review (risk=${risk})`);
  }
  if (!primaryFile) {
    blockingReasons.push("No actionable source file could be identified from logs");
  }
  if (diagnosisStatus === "cannot_reproduce" || diagnosisStatus === "unconfirmed_hypothesis") {
    blockingReasons.push(`Diagnosis is "${diagnosisStatus}", not confirmed enough for automated remediation`);
  }
  if (confidenceScore < 0.6) {
    blockingReasons.push(`Confidence ${confidenceScore.toFixed(2)} is below remediation threshold`);
  }

  const actionable = blockingReasons.length === 0;

  const verificationRequirements: VerificationCheck[] = ["test", "typecheck", "sonarqube"];
  if (evidence.affectedTestFiles.length > 0) {
    verificationRequirements.unshift("test");
  }

  return enforceDiagnosisConsistency({
    problemDescription,
    diagnosisStatus,
    confidenceScore,
    supportingEvidence,
    affectedFiles: allowedFiles,
    recommendedFix: testFile
      ? `${recommendedFix}. Verify with the failing test ${testFile}.`
      : recommendedFix,
    allowedFiles,
    riskClassification: risk,
    verificationRequirements: [...new Set(verificationRequirements)],
    actionable,
    ...(blockingReasons.length > 0 ? { blockingReason: blockingReasons.join("; ") } : {})
  });
}

export interface LlmInvestigationAnalyzer {
  analyze(input: {
    task: DiscoveredTask;
    evidence: EvidenceBundle;
  }): Promise<Partial<AnalysisDraft>>;
}

export interface BuildInvestigationReportInput {
  task: DiscoveredTask;
  evidence: EvidenceBundle;
  llmAnalyzer?: LlmInvestigationAnalyzer;
}

export async function buildInvestigationReport(
  input: BuildInvestigationReportInput
): Promise<InvestigationReport> {
  const deterministic = analyzeEvidenceDeterministically(input.task, input.evidence);

  let draft = deterministic;
  let analysisSource: "deterministic" | "llm_assisted" = "deterministic";

  if (input.llmAnalyzer) {
    try {
      const llm = await input.llmAnalyzer.analyze({ task: input.task, evidence: input.evidence });
      const parsed = AnalysisDraftSchema.safeParse({
        ...deterministic,
        ...llm,
        affectedFiles:
          llm.affectedFiles && llm.affectedFiles.length > 0
            ? llm.affectedFiles
            : deterministic.affectedFiles,
        allowedFiles:
          llm.allowedFiles && llm.allowedFiles.length > 0
            ? llm.allowedFiles
            : deterministic.allowedFiles
      });
      if (parsed.success) {
        const merged = enforceDiagnosisConsistency({
          ...parsed.data,
          // Deterministic risk floor: the LLM may not downgrade a high/prohibited risk.
          riskClassification: stricterRisk(deterministic.riskClassification, parsed.data.riskClassification),
          allowedFiles: parsed.data.allowedFiles.filter(
            (file) => !isForbiddenRepoPath(file)
          )
        });
        draft = merged;
        analysisSource = "llm_assisted";
      }
    } catch (error) {
      if (error instanceof DiagnosisConsistencyError) {
        // LLM returned an inconsistent diagnosis: fall back to deterministic analysis.
      } else {
        // LLM failure is non-fatal; deterministic analysis stands.
      }
    }
  }

  const report: InvestigationReport = InvestigationReportSchema.parse({
    ...draft,
    taskId: input.task.taskId,
    reproduction: {
      attempted: input.evidence.reproduction.attempted,
      reproduced: input.evidence.reproduction.reproduced,
      ...(input.evidence.reproduction.command
        ? { command: input.evidence.reproduction.command }
        : {}),
      ...(input.evidence.reproduction.exitCode !== undefined
        ? { exitCode: input.evidence.reproduction.exitCode }
        : {}),
      ...(input.evidence.reproduction.outputSnippet
        ? { outputSnippet: input.evidence.reproduction.outputSnippet }
        : {})
    }
  });

  // Attach analysis source metadata through a non-schema property is avoided; callers log it.
  void analysisSource;
  return report;
}

const RISK_ORDER: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  prohibited: 3
};

export function stricterRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}
