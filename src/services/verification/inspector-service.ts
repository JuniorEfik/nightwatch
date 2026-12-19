import { existsSync } from "node:fs";
import type { ArtifactStore } from "../../orchestration/artifacts.js";
import type { JsonlLogger } from "../../logging/logger.js";
import { evaluateDiffPolicy } from "../../integrations/tirion/guard.js";
import type { SonarQubeClient } from "../../integrations/sonarqube/client.js";
import {
  SonarQubeApiError,
  SonarQubeUnavailableError,
  type SonarIssue,
  type SonarQualityGateResult
} from "../../integrations/sonarqube/types.js";
import {
  VerificationReportSchema,
  type CheckOutcome,
  type CodingResult,
  type InvestigationReport,
  type QualityGateStatus,
  type VerificationReport
} from "../../shared/domain.js";
import { detectCheckCommands, runVerificationChecks, type CheckExecutionResult } from "./checks.js";

export interface InspectorServiceOptions {
  sessionId: string;
  artifacts: ArtifactStore;
  logger: JsonlLogger;
  worktreePath: string;
  sonarClient?: SonarQubeClient;
  requireSonarQube?: boolean;
  sonarBranch?: string;
  checkTimeoutMs?: number;
  now?: () => Date;
}

export interface InspectorVerificationInput {
  taskId: string;
  attemptNumber: number;
  investigation: InvestigationReport;
  codingResult: CodingResult;
  allowedFiles?: string[];
  forbiddenPaths?: string[];
}

export interface InspectorVerificationOutput {
  report: VerificationReport;
  checkDetails: Partial<Record<"test" | "lint" | "typecheck" | "build", CheckExecutionResult>>;
  sonarQualityGate?: SonarQualityGateResult;
  sonarIssues?: SonarIssue[];
}

export class InspectorService {
  private readonly options: InspectorServiceOptions;
  private readonly now: () => Date;

  constructor(options: InspectorServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  async verify(input: InspectorVerificationInput): Promise<InspectorVerificationOutput> {
    const startedAt = Date.now();
    const logger = this.options.logger;
    const sessionId = this.options.sessionId;
    logger.logEvent({
      sessionId,
      taskId: input.taskId,
      agent: "inspector",
      eventType: "verification.started",
      operation: `Verifying attempt ${input.attemptNumber} (${input.codingResult.changedFiles.length} changed file(s))`,
      result: "started"
    });

    const failureEvidence: string[] = [];
    const requiredChecks = input.investigation.verificationRequirements;
    const forbiddenPaths = input.forbiddenPaths ?? [
      ".git",
      ".env",
      ".env.*",
      ".github/workflows",
      "sonar-project.properties"
    ];

    // 1. Diff policy
    const diffPolicy = evaluateDiffPolicy({
      changedFiles: input.codingResult.changedFiles,
      allowedFiles: input.allowedFiles ?? input.investigation.allowedFiles,
      forbiddenPaths
    });
    if (!diffPolicy.passed) {
      failureEvidence.push(...diffPolicy.violations.map((v) => `diffPolicy: ${v}`));
    }
    if (!input.codingResult.success) {
      failureEvidence.push(
        `coding: Tirion attempt was unsuccessful (${input.codingResult.error ?? input.codingResult.summary})`
      );
    }
    if (!input.codingResult.diffReference || !existsSync(input.codingResult.diffReference)) {
      failureEvidence.push("diffPolicy: Missing captured diff reference");
    }

    // 2. Repo checks (test/lint/typecheck/build), only when worktree exists and diff policy passed
    const availableChecks = existsSync(this.options.worktreePath)
      ? detectCheckCommands(this.options.worktreePath).map((c) => c.name)
      : [];

    let testStatus: CheckOutcome = "skipped";
    let lintStatus: CheckOutcome = "skipped";
    let typecheckStatus: CheckOutcome = "skipped";
    let buildStatus: CheckOutcome = "skipped";
    const checkDetails: InspectorVerificationOutput["checkDetails"] = {};

    const needsLocalChecks =
      diffPolicy.passed &&
      input.codingResult.success &&
      (requiredChecks.includes("test") ||
        requiredChecks.includes("lint") ||
        requiredChecks.includes("typecheck") ||
        requiredChecks.includes("build") ||
        availableChecks.length > 0);

    if (needsLocalChecks && availableChecks.length > 0) {
      const checkResult = await runVerificationChecks({
        worktreePath: this.options.worktreePath,
        ...(requiredChecks.length > 0 ? { requiredChecks } : {}),
        ...(this.options.checkTimeoutMs ? { timeoutMs: this.options.checkTimeoutMs } : {})
      });

      const outcomeOf = (name: "test" | "lint" | "typecheck" | "build"): CheckOutcome => {
        const entry = checkResult[name];
        if (!entry || entry.status === "skipped") return "skipped";
        if (entry.status === "passed") return "passed";
        if ("error" in entry && entry.error) failureEvidence.push(`${name}: ${entry.error}`);
        if ("outputTail" in entry && entry.outputTail) {
          failureEvidence.push(`${name} output: ${entry.outputTail.slice(-500)}`);
        }
        return "failed";
      };

      testStatus = outcomeOf("test");
      lintStatus = outcomeOf("lint");
      typecheckStatus = outcomeOf("typecheck");
      buildStatus = outcomeOf("build");

      for (const name of ["test", "lint", "typecheck", "build"] as const) {
        const entry = checkResult[name];
        if (entry && entry.status !== "skipped") {
          checkDetails[name] = entry as CheckExecutionResult;
        }
      }
    } else if (requiredChecks.includes("test") && !availableChecks.includes("test")) {
      // No local script to run the required check: don't falsely mark passed.
      testStatus = "skipped";
    }

    // 3. SonarQube quality gate + issues
    const sonarRequired =
      this.options.requireSonarQube !== false &&
      (requiredChecks.length === 0 || requiredChecks.includes("sonarqube"));
    let sonarStatus: CheckOutcome = "skipped";
    let qualityGateStatus: QualityGateStatus = "NONE";
    let sonarQualityGate: SonarQualityGateResult | undefined;
    let sonarIssues: SonarIssue[] | undefined;

    if (sonarRequired) {
      if (!this.options.sonarClient) {
        sonarStatus = "unavailable";
        qualityGateStatus = "UNAVAILABLE";
        failureEvidence.push("sonarqube: No SonarQube client configured; quality gate cannot be verified");
      } else {
        try {
          sonarQualityGate = await this.options.sonarClient.getQualityGateStatus({
            ...(this.options.sonarBranch ? { branch: this.options.sonarBranch } : {})
          });
          qualityGateStatus = sonarQualityGate.status;
          if (sonarQualityGate.status === "OK") {
            sonarStatus = "passed";
          } else if (sonarQualityGate.status === "ERROR") {
            sonarStatus = "failed";
            const failingConditions = sonarQualityGate.conditions
              .filter((condition) => condition.status === "ERROR")
              .map((condition) => `${condition.metricKey} (${condition.actualValue ?? "?"} vs ${condition.errorThreshold ?? "?"})`);
            failureEvidence.push(
              `sonarqube: Quality gate failed${failingConditions.length > 0 ? `: ${failingConditions.join(", ")}` : ""}`
            );
          } else if (sonarQualityGate.status === "NONE") {
            sonarStatus = "unavailable";
            failureEvidence.push("sonarqube: No quality gate is configured for this project");
          } else {
            sonarStatus = "unavailable";
            failureEvidence.push("sonarqube: Quality gate status is unavailable");
          }

          try {
            const issueResult = await this.options.sonarClient.listOpenIssues({
              types: ["BUG", "VULNERABILITY"],
              pageSize: 50
            });
            sonarIssues = issueResult.issues;
            const severeOpen = sonarIssues.filter(
              (issue) => issue.severity === "BLOCKER" || issue.severity === "CRITICAL"
            );
            if (severeOpen.length > 0) {
              sonarStatus = "failed";
              failureEvidence.push(
                `sonarqube: ${severeOpen.length} open blocker/critical issue(s): ${severeOpen
                  .slice(0, 3)
                  .map((issue) => `${issue.rule} in ${issue.filePath ?? issue.component}`)
                  .join("; ")}`
              );
            }
          } catch (error) {
            // Issue listing failure does not invalidate a passing quality gate, but record it.
            const message = error instanceof Error ? error.message : String(error);
            failureEvidence.push(`sonarqube issues: ${message}`);
            if (qualityGateStatus === "OK") {
              sonarStatus = "unavailable";
            }
          }
        } catch (error) {
          sonarStatus = "unavailable";
          qualityGateStatus = "UNAVAILABLE";
          const message = error instanceof Error ? error.message : String(error);
          const code =
            error instanceof SonarQubeUnavailableError || error instanceof SonarQubeApiError
              ? error.statusCode
              : undefined;
          failureEvidence.push(`sonarqube: ${message}${code ? ` (status ${code})` : ""}`);
        }
      }
    }

    // 4. Deterministic acceptance decision
    const diffPolicyPassed = diffPolicy.passed && input.codingResult.success;
    const consoleChecksFailed =
      testStatus === "failed" ||
      lintStatus === "failed" ||
      typecheckStatus === "failed" ||
      buildStatus === "failed";
    const requiredConsoleCheckSkipped =
      (requiredChecks.includes("test") && testStatus === "skipped") ||
      (requiredChecks.includes("lint") && lintStatus === "skipped") ||
      (requiredChecks.includes("typecheck") && typecheckStatus === "skipped") ||
      (requiredChecks.includes("build") && buildStatus === "skipped");
    const sonarUnavailable = sonarStatus === "unavailable" || qualityGateStatus === "UNAVAILABLE";
    const sonarFailed = sonarStatus === "failed" || qualityGateStatus === "ERROR";

    if (requiredConsoleCheckSkipped) {
      failureEvidence.push("checks: One or more required repository checks had no runnable script");
    }

    const accepted =
      diffPolicyPassed &&
      !consoleChecksFailed &&
      !requiredConsoleCheckSkipped &&
      !sonarFailed &&
      !sonarUnavailable &&
      sonarStatus !== "failed";

    const policyViolation = failureEvidence.some((item) =>
      /forbidden path modified|outside allowedFiles|Missing captured diff/i.test(item)
    );
    // A coding worker failure with no diff-policy violation (e.g. Tirion timed out or the model
    // provider was rate-limited) is transient and may be retried within the bounded attempt budget.
    const transientCodingFailure = !input.codingResult.success && !policyViolation;

    const retryRecommended =
      !accepted &&
      !sonarUnavailable &&
      (transientCodingFailure ||
        (diffPolicyPassed &&
          !failureEvidence.some((item) =>
            /forbidden path modified|outside allowedFiles|Missing captured diff|unsuccessful/i.test(item)
          )));

    const verifiedAt = this.now().toISOString();
    const report = VerificationReportSchema.parse({
      taskId: input.taskId,
      attemptNumber: input.attemptNumber,
      accepted,
      checks: {
        diffPolicy: diffPolicyPassed ? "passed" : "failed",
        test: testStatus,
        lint: lintStatus,
        typecheck: typecheckStatus,
        build: buildStatus,
        sonarqube: sonarStatus
      },
      qualityGateStatus,
      failureEvidence,
      retryRecommended,
      verifiedAt
    });

    this.options.artifacts.save(input.taskId, "verification", report, input.attemptNumber);

    logger.logEvent({
      sessionId,
      taskId: input.taskId,
      agent: "inspector",
      eventType: "verification.completed",
      operation: `accepted=${report.accepted} diffPolicy=${report.checks.diffPolicy} test=${report.checks.test} lint=${report.checks.lint} typecheck=${report.checks.typecheck} build=${report.checks.build} sonarqube=${report.checks.sonarqube} qualityGate=${report.qualityGateStatus}`,
      result: report.accepted ? "succeeded" : sonarUnavailable ? "blocked" : "failed",
      durationMs: Date.now() - startedAt,
      metadata: {
        failureEvidence: report.failureEvidence,
        retryRecommended: report.retryRecommended
      }
    });

    return {
      report,
      checkDetails,
      ...(sonarQualityGate ? { sonarQualityGate } : {}),
      ...(sonarIssues ? { sonarIssues } : {})
    };
  }
}
