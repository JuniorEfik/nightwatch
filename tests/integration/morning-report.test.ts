import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileArtifactStore } from "@/orchestration/artifacts.js";
import {
  aggregateMorningReportFromArtifacts,
  exportMorningReport,
  MorningReportSchema,
  readRecoveryEventsFromRuns,
  renderMorningReportMarkdown
} from "@/services/reporting/morning-report.js";
import type {
  CodingResult,
  InvestigationReport,
  VerificationReport
} from "@/shared/domain.js";

function makeArtifacts() {
  const dir = mkdtempSync(join(tmpdir(), "nw-stage8-"));
  return { dir, artifacts: new FileArtifactStore(join(dir, "artifacts")) };
}

const baseInvestigation = (taskId: string): InvestigationReport => ({
  taskId,
  problemDescription: "Order total off by one cent",
  diagnosisStatus: "confirmed_root_cause",
  confidenceScore: 0.9,
  supportingEvidence: ["log", "stack"],
  affectedFiles: ["src/orders/total.ts"],
  reproduction: { attempted: true, reproduced: true },
  recommendedFix: "Round once",
  allowedFiles: ["src/orders/total.ts"],
  riskClassification: "low",
  verificationRequirements: ["test", "sonarqube"],
  actionable: true
});

const baseCoding = (taskId: string, attempt = 1): CodingResult => ({
  taskId,
  attemptNumber: attempt,
  success: true,
  exitCode: 0,
  changedFiles: ["src/orders/total.ts"],
  summary: "Rounded once after summing",
  startedAt: "2026-12-18T01:00:00.000Z",
  completedAt: "2026-12-18T01:01:00.000Z"
});

const baseVerification = (taskId: string, overrides: Partial<VerificationReport> = {}): VerificationReport => ({
  taskId,
  attemptNumber: 1,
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
  verifiedAt: "2026-12-18T01:02:00.000Z",
  ...overrides
});

describe("Stage 8 — Morning Report aggregation", () => {
  it("produces an honest evidence-backed report from persisted artifacts without fabricating counts", () => {
    const { artifacts } = makeArtifacts();

    // Task 1: verified fix + created draft PR
    artifacts.save("nw-1", "investigation", baseInvestigation("nw-1"));
    artifacts.save("nw-1", "coding", baseCoding("nw-1"), 1);
    artifacts.save("nw-1", "verification", baseVerification("nw-1"), 1);
    artifacts.save("nw-1", "pr", {
      taskId: "nw-1",
      created: true,
      githubPrNumber: 12,
      githubPrUrl: "https://github.com/acme/demo/pull/12",
      branchName: "nightwatch/nw-1"
    });

    // Task 2: blocked
    artifacts.save("nw-2", "investigation", baseInvestigation("nw-2"));
    artifacts.save("nw-2", "blocked", { taskId: "nw-2", outcome: "blocked", reasons: ["Risk too high"] });

    // Task 3: failed verification (attempted but not accepted) — must NOT count as verified
    artifacts.save("nw-3", "investigation", baseInvestigation("nw-3"));
    artifacts.save("nw-3", "coding", baseCoding("nw-3", 1), 1);
    artifacts.save(
      "nw-3",
      "verification",
      baseVerification("nw-3", {
        accepted: false,
        retryRecommended: false,
        failureEvidence: ["test failed"],
        qualityGateStatus: "ERROR",
        checks: {
          diffPolicy: "passed",
          test: "failed",
          lint: "passed",
          typecheck: "passed",
          build: "passed",
          sonarqube: "failed"
        }
      }),
      1
    );
    artifacts.save("nw-3", "failed", { taskId: "nw-3", outcome: "failed", reason: "Verification rejected", attempts: 1, failureEvidence: ["test failed"] });

    const report = aggregateMorningReportFromArtifacts(artifacts, {
      session: {
        id: "sess-1",
        repositoryFullName: "acme/demo",
        status: "completed",
        startedAt: "2026-12-18T00:00:00.000Z",
        endedAt: "2026-12-18T06:00:00.000Z",
        recoveryCount: 1
      },
      tasks: [
        { taskId: "nw-1", title: "Fix order total", status: "pr_created" },
        { taskId: "nw-2", title: "Risky auth change", status: "blocked" },
        { taskId: "nw-3", title: "Lint issue", status: "failed" }
      ],
      recoveries: [{ timestamp: "2026-12-18T03:00:00.000Z", operation: "resumed", result: "recovered" }]
    });

    expect(() => MorningReportSchema.parse(report)).not.toThrow();
    expect(report.counts.tasksInvestigated).toBe(3);
    expect(report.counts.fixesVerified).toBe(1);
    expect(report.counts.pullRequestsCreated).toBe(1);
    expect(report.counts.blockedTasks).toBe(1);
    expect(report.counts.failedTasks).toBe(1);
    expect(report.counts.unresolvedProblems).toBe(2);
    expect(report.session.durationMinutes).toBe(360);
    expect(report.workCompleted).toHaveLength(1);
    expect(report.workCompleted[0]?.taskId).toBe("nw-1");
    expect(report.pullRequests[0]?.number).toBe(12);
    expect(report.quality.qualityGatesPassed).toBe(1);
    expect(report.quality.qualityGatesTotal).toBe(2);
    expect(report.quality.tests).toBe("failed");
    expect(report.recovery.interruptions).toBeGreaterThanOrEqual(1);
    expect(report.executiveSummary).toContain("acme/demo");
    expect(report.recommendedNextActions.length).toBeGreaterThan(0);
  });

  it("handles an empty session honestly", () => {
    const { artifacts } = makeArtifacts();
    const report = aggregateMorningReportFromArtifacts(artifacts, {
      session: {
        id: "sess-empty",
        repositoryFullName: "acme/empty",
        status: "completed",
        startedAt: "2026-12-18T00:00:00.000Z",
        endedAt: "2026-12-18T01:00:00.000Z",
        recoveryCount: 0
      },
      tasks: []
    });
    expect(report.counts.fixesVerified).toBe(0);
    expect(report.counts.pullRequestsCreated).toBe(0);
    expect(report.workCompleted).toHaveLength(0);
    expect(report.pullRequests).toHaveLength(0);
    expect(report.unresolvedProblems).toHaveLength(0);
    expect(report.executiveSummary).toContain("No repository issues");
    expect(report.recommendedNextActions[0]).toContain("No human actions");
  });

  it("renders markdown and exports both markdown and JSON copies", () => {
    const { artifacts, dir } = makeArtifacts();
    artifacts.save("nw-1", "investigation", baseInvestigation("nw-1"));
    artifacts.save("nw-1", "coding", baseCoding("nw-1"), 1);
    artifacts.save("nw-1", "verification", baseVerification("nw-1"), 1);
    artifacts.save("nw-1", "pr", {
      taskId: "nw-1",
      created: true,
      githubPrNumber: 12,
      githubPrUrl: "https://github.com/acme/demo/pull/12",
      branchName: "nightwatch/nw-1"
    });
    const report = aggregateMorningReportFromArtifacts(artifacts, {
      session: {
        id: "sess-1",
        repositoryFullName: "acme/demo",
        status: "completed",
        startedAt: "2026-12-18T00:00:00.000Z",
        endedAt: "2026-12-18T06:00:00.000Z",
        recoveryCount: 0
      },
      tasks: [{ taskId: "nw-1", title: "Fix order total", status: "pr_created" }]
    });

    const md = renderMorningReportMarkdown(report);
    expect(md).toContain("NIGHTWATCH");
    expect(md).toContain("OVERNIGHT ENGINEERING REPORT");
    expect(md).toContain("## Executive summary");
    expect(md).toContain("## Quality report");
    expect(md).toContain("## Recovery report");
    expect(md).toContain("## Recommended next actions");
    expect(md).toContain("Your final approval is still required.");

    const exported = exportMorningReport(report, { outputDir: join(dir, "exports"), baseName: "night" });
    expect(readFileSync(exported.markdownPath, "utf8")).toContain("OVERNIGHT ENGINEERING REPORT");
    expect(JSON.parse(readFileSync(exported.jsonPath, "utf8")).counts.fixesVerified).toBe(1);
  });

  it("reads recovery events from timestamped runs JSONL files", () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-runs-"));
    writeFileSync(
      join(dir, "2026-12-18-recovery-events.jsonl"),
      [
        JSON.stringify({ timestamp: "2026-12-18T03:00:00.000Z", taskId: "nw-1", operation: "resumed", result: "recovered" }),
        JSON.stringify({ timestamp: "2026-12-18T04:00:00.000Z", operation: "reconciled PR", result: "recovered" }),
        "not json"
      ].join("\n")
    );
    const events = readRecoveryEventsFromRuns(dir);
    expect(events).toHaveLength(2);
    expect(events[0]?.taskId).toBe("nw-1");
  });
});
