import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SonarQubeClient,
  createSonarQubeClientFromEnv
} from "@/integrations/sonarqube/client.js";
import {
  normalizeSonarIssue,
  SonarQubeEventPoller,
  sonarIssueInitialRisk,
  sonarSeverityToTaskSeverity
} from "@/integrations/sonarqube/events.js";
import {
  SonarQubeApiError,
  SonarQubeUnavailableError,
  type SonarIssue
} from "@/integrations/sonarqube/types.js";
import { FileTaskDedupeStore } from "@/services/task/task-store.js";
import { FileArtifactStore } from "@/orchestration/artifacts.js";
import { JsonlLogger } from "@/logging/logger.js";
import {
  detectCheckCommands,
  runVerificationChecks
} from "@/services/verification/checks.js";
import { InspectorService } from "@/services/verification/inspector-service.js";
import type {
  CodingResult,
  InvestigationReport,
  VerificationReport
} from "@/shared/domain.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

const SAMPLE_ISSUES_RESPONSE = {
  total: 2,
  components: [
    { key: "acme_demo:src/orders/total.ts", path: "src/orders/total.ts", name: "total.ts" }
  ],
  issues: [
    {
      key: "AYxIssue1",
      rule: "typescript:S1128",
      severity: "CRITICAL",
      type: "BUG",
      component: "acme_demo:src/orders/total.ts",
      project: "acme_demo",
      message: "Remove this unused import",
      status: "OPEN",
      line: 3,
      creationDate: "2026-12-18T01:00:00+0000",
      tags: ["unused"]
    },
    {
      key: "AYxIssue2",
      rule: "typescript:S2068",
      severity: "BLOCKER",
      type: "VULNERABILITY",
      component: "acme_demo:src/orders/total.ts",
      project: "acme_demo",
      message: "Hard-coded credential",
      status: "OPEN",
      textRange: { startLine: 10 },
      tags: []
    }
  ]
};

const SAMPLE_QG_OK = {
  projectStatus: {
    status: "OK",
    conditions: [
      { status: "OK", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "0" }
    ]
  }
};

const SAMPLE_QG_ERROR = {
  projectStatus: {
    status: "ERROR",
    conditions: [
      { status: "ERROR", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "2" }
    ]
  }
};

function makeFetch(handler: (url: string) => Response | Promise<Response>): typeof fetch {
  return (async (input: unknown) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as { url: string }).url;
    return handler(url);
  }) as typeof fetch;
}

describe("Stage 6 — SonarQube Cloud client", () => {
  it("normalizes open issues with severity ordering, component paths, and line numbers", async () => {
    const requested: string[] = [];
    const client = new SonarQubeClient({
      hostUrl: "https://sonarcloud.io",
      token: "squ_test_token",
      organization: "acme",
      projectKey: "acme_demo",
      fetch: makeFetch((url) => {
        requested.push(url);
        return jsonResponse(SAMPLE_ISSUES_RESPONSE);
      })
    });

    const result = await client.listOpenIssues({ types: ["BUG", "VULNERABILITY", "CODE_SMELL"] });
    expect(result.total).toBe(2);
    expect(result.issues).toHaveLength(2);
    // BLOCKER vulnerability sorted before CRITICAL bug
    expect(result.issues[0]?.key).toBe("AYxIssue2");
    expect(result.issues[0]?.line).toBe(10);
    expect(result.issues[0]?.filePath).toBe("src/orders/total.ts");
    expect(result.issues[1]?.line).toBe(3);
    expect(result.issues[1]?.tags).toEqual(["unused"]);
    expect(requested[0]).toContain("/api/issues/search?");
    expect(requested[0]).toContain("componentKeys=acme_demo");
    expect(requested[0]).toContain("organization=acme");
    expect(requested[0]).toContain("resolved=false");
  });

  it("sends Bearer auth and retrieves quality gate status, measures, and CE status", async () => {
    const authHeaders: string[] = [];
    const client = new SonarQubeClient({
      token: "squ_token_123",
      organization: "acme",
      projectKey: "acme_demo",
      fetch: (async (input: unknown, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url: string }).url;
        authHeaders.push(new Headers(init?.headers).get("authorization") ?? "");
        if (url.includes("/api/qualitygates/project_status")) return jsonResponse(SAMPLE_QG_OK);
        if (url.includes("/api/measures/component")) {
          return jsonResponse({
            component: {
              key: "acme_demo",
              measures: [
                { metric: "bugs", value: "0" },
                { metric: "vulnerabilities", value: "1" }
              ]
            }
          });
        }
        if (url.includes("/api/ce/component")) {
          return jsonResponse({ current: { id: "task1", status: "SUCCESS", executedAt: "2026-12-18T01:05:00Z" } });
        }
        return jsonResponse({});
      }) as typeof fetch
    });

    const qg = await client.getQualityGateStatus();
    expect(qg.status).toBe("OK");
    expect(qg.conditions).toHaveLength(1);

    const measures = await client.getComponentMeasures();
    expect(measures.measures.bugs).toBe("0");
    expect(measures.measures.vulnerabilities).toBe("1");

    const ce = await client.getCeComponentStatus();
    expect(ce.status).toBe("SUCCESS");
    expect(ce.taskId).toBe("task1");

    expect(authHeaders.every((h) => h === "Bearer squ_token_123")).toBe(true);
  });

  it("retries transient 5xx failures and converts exhausted network failures into SonarQubeUnavailableError", async () => {
    let calls = 0;
    const client = new SonarQubeClient({
      projectKey: "acme_demo",
      maxRetries: 1,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      fetch: makeFetch(() => {
        calls += 1;
        if (calls === 1) return jsonResponse({ message: "temporary" }, 503);
        return jsonResponse(SAMPLE_QG_OK);
      })
    });
    const qg = await client.getQualityGateStatus();
    expect(qg.status).toBe("OK");
    expect(calls).toBe(2);

    const unavailable = new SonarQubeClient({
      projectKey: "acme_demo",
      maxRetries: 0,
      fetch: makeFetch(() => {
        throw new Error("ECONNREFUSED");
      })
    });
    await expect(unavailable.getQualityGateStatus()).rejects.toBeInstanceOf(SonarQubeUnavailableError);

    const unauthorized = new SonarQubeClient({
      projectKey: "acme_demo",
      maxRetries: 0,
      fetch: makeFetch(() => jsonResponse({ errors: [{ msg: "Authentication is required" }] }, 401))
    });
    await expect(unauthorized.listOpenIssues()).rejects.toBeInstanceOf(SonarQubeApiError);
  });

  it("reports NONE quality gate when project has no gate configured and handles missing project key", async () => {
    const noneClient = new SonarQubeClient({
      projectKey: "acme_demo",
      fetch: makeFetch(() => jsonResponse({ projectStatus: { status: "NONE", conditions: [] } }))
    });
    const result = await noneClient.getQualityGateStatus();
    expect(result.status).toBe("NONE");

    const noKeyClient = createSonarQubeClientFromEnv({ SONAR_HOST_URL: "https://sonarcloud.io" });
    await expect(noKeyClient.getQualityGateStatus()).rejects.toBeInstanceOf(SonarQubeUnavailableError);
  });
});

describe("Stage 6 — SonarQube issue normalization and polling", () => {
  const baseIssue: SonarIssue = {
    key: "AYxIssue1",
    rule: "typescript:S1128",
    severity: "CRITICAL",
    type: "BUG",
    component: "acme_demo:src/orders/total.ts",
    project: "acme_demo",
    message: "Remove this unused import",
    status: "OPEN",
    line: 3,
    filePath: "src/orders/total.ts",
    tags: []
  };

  it("maps SonarQube severities and risk levels", () => {
    expect(sonarSeverityToTaskSeverity("BLOCKER")).toBe("critical");
    expect(sonarSeverityToTaskSeverity("CRITICAL")).toBe("high");
    expect(sonarSeverityToTaskSeverity("MAJOR")).toBe("medium");
    expect(sonarSeverityToTaskSeverity("MINOR")).toBe("low");
    expect(sonarIssueInitialRisk(baseIssue)).toBe("medium");
    expect(sonarIssueInitialRisk({ ...baseIssue, type: "VULNERABILITY" })).toBe("high");
    expect(sonarIssueInitialRisk({ ...baseIssue, filePath: ".github/workflows/ci.yml" })).toBe("high");
  });

  it("normalizes a SonarQube issue into a deterministic engineering task", () => {
    const task = normalizeSonarIssue({
      repositoryId: "repo-1",
      repositoryFullName: "acme/demo",
      issue: baseIssue,
      detectedAt: "2026-12-18T02:00:00.000Z"
    });
    expect(task.source).toBe("sonarqube");
    expect(task.externalReference).toBe("sonar:AYxIssue1");
    expect(task.taskId.startsWith("nw-")).toBe(true);
    expect(task.title).toContain("typescript:S1128");
    expect(task.failureSummary).toContain("Remove this unused import");
    expect(task.severity).toBe("high");
    expect(task.initialRisk).toBe("medium");
  });

  it("polls SonarQube issues and deduplicates already-recorded tasks", async () => {
    const client = new SonarQubeClient({
      projectKey: "acme_demo",
      fetch: makeFetch(() => jsonResponse(SAMPLE_ISSUES_RESPONSE))
    });
    const dedupeStore = new FileTaskDedupeStore(
      join(mkdtempSync(join(tmpdir(), "nw-sq-dedupe-")), "dedupe.json")
    );
    const poller = new SonarQubeEventPoller({
      client,
      dedupeStore,
      repositoryId: "repo-1",
      repositoryFullName: "acme/demo"
    });
    const first = await poller.poll();
    expect(first.discoveredTasks).toHaveLength(2);
    expect(first.skippedDuplicates).toBe(0);
    const second = await poller.poll();
    expect(second.discoveredTasks).toHaveLength(0);
    expect(second.skippedDuplicates).toBe(2);
  });
});

function makeWorktreeWithScripts(): string {
  const dir = mkdtempSync(join(tmpdir(), "nw-verify-wt-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: "fixture",
    scripts: {
      test: "node -e \"process.exit(0)\"",
      lint: "node -e \"process.exit(0)\"",
      typecheck: "node -e \"process.exit(0)\"",
      build: "node -e \"process.exit(0)\""
    }
  }));
  return dir;
}

function makeInvestigation(overrides: Partial<InvestigationReport> = {}): InvestigationReport {
  return {
    taskId: "nw-verify-1",
    problemDescription: "Order total off by one cent",
    diagnosisStatus: "confirmed_root_cause",
    confidenceScore: 0.9,
    supportingEvidence: ["log", "stack"],
    affectedFiles: ["src/orders/total.ts"],
    reproduction: { attempted: true, reproduced: true },
    recommendedFix: "Round once after summing",
    allowedFiles: ["src/orders/total.ts"],
    riskClassification: "low",
    verificationRequirements: ["test", "lint", "typecheck", "build", "sonarqube"],
    actionable: true,
    ...overrides
  };
}

function makeCodingResult(overrides: Partial<CodingResult> = {}): CodingResult {
  const dir = mkdtempSync(join(tmpdir(), "nw-diff-"));
  const diffPath = join(dir, "attempt.patch");
  writeFileSync(diffPath, "diff --git a/src/orders/total.ts b/src/orders/total.ts\n");
  return {
    taskId: "nw-verify-1",
    attemptNumber: 1,
    success: true,
    exitCode: 0,
    changedFiles: ["src/orders/total.ts"],
    diffReference: diffPath,
    summary: "Fixed rounding",
    startedAt: "2026-12-18T01:00:00.000Z",
    completedAt: "2026-12-18T01:01:00.000Z",
    ...overrides
  };
}

function makeInspectorEnv(sonarHandler?: (url: string) => Response) {
  const dir = mkdtempSync(join(tmpdir(), "nw-stage6-"));
  const artifacts = new FileArtifactStore(join(dir, "artifacts"));
  const logger = new JsonlLogger({ runsDir: join(dir, "runs") });
  const sonarClient = new SonarQubeClient({
    projectKey: "acme_demo",
    maxRetries: 0,
    fetch: makeFetch((url) => (sonarHandler ? sonarHandler(url) : jsonResponse(SAMPLE_QG_OK)))
  });
  return { dir, artifacts, logger, sonarClient };
}

describe("Stage 6 — Repository checks and InspectorService verification decisions", () => {
  it("detects available package scripts and runs allowlisted checks in a worktree", async () => {
    const worktree = makeWorktreeWithScripts();
    const commands = detectCheckCommands(worktree);
    expect(commands.map((c) => c.name)).toEqual(["test", "lint", "typecheck", "build"]);

    const results = await runVerificationChecks({ worktreePath: worktree, timeoutMs: 30_000 });
    expect(results.test.status).toBe("passed");
    expect(results.lint.status).toBe("passed");
    expect(results.typecheck.status).toBe("passed");
    expect(results.build.status).toBe("passed");
  });

  it("marks a failing script as failed and reports output tail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-verify-fail-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      scripts: { test: "node -e \"console.error('AssertionError: expected 95 got 96'); process.exit(1)\"" }
    }));
    const results = await runVerificationChecks({ worktreePath: dir, requiredChecks: ["test"], timeoutMs: 30_000 });
    expect(results.test.status).toBe("failed");
    expect(results.test.exitCode).toBe(1);
    expect(results.test.outputTail).toContain("expected 95 got 96");
  });

  it("accepts a verified change only when diff policy, all local checks, and SonarQube quality gate pass", async () => {
    const worktree = makeWorktreeWithScripts();
    const { artifacts, logger, sonarClient } = makeInspectorEnv();
    const service = new InspectorService({
      sessionId: "sess-6",
      artifacts,
      logger,
      worktreePath: worktree,
      sonarClient
    });
    const { report } = await service.verify({
      taskId: "nw-verify-1",
      attemptNumber: 1,
      investigation: makeInvestigation(),
      codingResult: makeCodingResult()
    });
    expect(report.accepted).toBe(true);
    expect(report.checks).toEqual({
      diffPolicy: "passed",
      test: "passed",
      lint: "passed",
      typecheck: "passed",
      build: "passed",
      sonarqube: "passed"
    });
    expect(report.qualityGateStatus).toBe("OK");
    expect(report.retryRecommended).toBe(false);
    expect(artifacts.loadLatest<VerificationReport>("nw-verify-1", "verification")?.data.accepted).toBe(true);
  });

  it("rejects when differential policy fails (forbidden or out-of-scope file) and never recommends retry", async () => {
    const worktree = makeWorktreeWithScripts();
    const { artifacts, logger, sonarClient } = makeInspectorEnv();
    const service = new InspectorService({
      sessionId: "sess-6",
      artifacts,
      logger,
      worktreePath: worktree,
      sonarClient
    });
    const { report } = await service.verify({
      taskId: "nw-verify-2",
      attemptNumber: 1,
      investigation: makeInvestigation({ taskId: "nw-verify-2" }),
      codingResult: makeCodingResult({
        taskId: "nw-verify-2",
        changedFiles: [".github/workflows/ci.yml"]
      })
    });
    expect(report.accepted).toBe(false);
    expect(report.checks.diffPolicy).toBe("failed");
    expect(report.failureEvidence.join(" ")).toContain("Forbidden path");
    expect(report.retryRecommended).toBe(false);
  });

  it("recommends a bounded retry when the coding worker failed transiently (timeout or provider error)", async () => {
    const worktree = makeWorktreeWithScripts();
    const { artifacts, logger, sonarClient } = makeInspectorEnv();
    const service = new InspectorService({
      sessionId: "sess-6",
      artifacts,
      logger,
      worktreePath: worktree,
      sonarClient
    });
    const { report } = await service.verify({
      taskId: "nw-verify-6",
      attemptNumber: 1,
      investigation: makeInvestigation({ taskId: "nw-verify-6" }),
      codingResult: makeCodingResult({
        taskId: "nw-verify-6",
        success: false,
        exitCode: 1,
        changedFiles: [],
        summary: "Tirion exited with status=timed_out code=1 (timed out)",
        error: "provider retry 1, rate limited (code 503)"
      })
    });
    expect(report.accepted).toBe(false);
    expect(report.checks.diffPolicy).toBe("failed");
    expect(report.retryRecommended).toBe(true);
  });

  it("rejects when a local test fails and recommends a bounded retry", async () => {
    const worktree = mkdtempSync(join(tmpdir(), "nw-verify-testfail-"));
    writeFileSync(join(worktree, "package.json"), JSON.stringify({
      scripts: {
        test: "node -e \"console.error('expected 95 got 96'); process.exit(1)\"",
        lint: "node -e \"process.exit(0)\"",
        typecheck: "node -e \"process.exit(0)\"",
        build: "node -e \"process.exit(0)\""
      }
    }));
    const { artifacts, logger, sonarClient } = makeInspectorEnv();
    const service = new InspectorService({
      sessionId: "sess-6",
      artifacts,
      logger,
      worktreePath: worktree,
      sonarClient
    });
    const { report } = await service.verify({
      taskId: "nw-verify-3",
      attemptNumber: 1,
      investigation: makeInvestigation({ taskId: "nw-verify-3" }),
      codingResult: makeCodingResult({ taskId: "nw-verify-3" })
    });
    expect(report.accepted).toBe(false);
    expect(report.checks.test).toBe("failed");
    expect(report.checks.diffPolicy).toBe("passed");
    expect(report.retryRecommended).toBe(true);
    expect(report.failureEvidence.join(" ")).toContain("expected 95 got 96");
  });

  it("rejects when SonarQube quality gate is ERROR and includes failing conditions", async () => {
    const worktree = makeWorktreeWithScripts();
    const { artifacts, logger, sonarClient } = makeInspectorEnv((url) => {
      if (url.includes("/api/qualitygates/project_status")) return jsonResponse(SAMPLE_QG_ERROR);
      return jsonResponse({ total: 0, issues: [], components: [] });
    });
    const service = new InspectorService({
      sessionId: "sess-6",
      artifacts,
      logger,
      worktreePath: worktree,
      sonarClient
    });
    const { report } = await service.verify({
      taskId: "nw-verify-4",
      attemptNumber: 1,
      investigation: makeInvestigation({ taskId: "nw-verify-4" }),
      codingResult: makeCodingResult({ taskId: "nw-verify-4" })
    });
    expect(report.accepted).toBe(false);
    expect(report.checks.sonarqube).toBe("failed");
    expect(report.qualityGateStatus).toBe("ERROR");
    expect(report.failureEvidence.join(" ")).toContain("new_bugs");
  });

  it("never treats an unavailable SonarQube service as passed, and does not recommend retry", async () => {
    const worktree = makeWorktreeWithScripts();
    const { artifacts, logger, sonarClient } = makeInspectorEnv(() => {
      throw new Error("connect ETIMEDOUT");
    });
    const service = new InspectorService({
      sessionId: "sess-6",
      artifacts,
      logger,
      worktreePath: worktree,
      sonarClient
    });
    const { report } = await service.verify({
      taskId: "nw-verify-5",
      attemptNumber: 1,
      investigation: makeInvestigation({ taskId: "nw-verify-5" }),
      codingResult: makeCodingResult({ taskId: "nw-verify-5" })
    });
    expect(report.accepted).toBe(false);
    expect(report.checks.sonarqube).toBe("unavailable");
    expect(report.qualityGateStatus).toBe("UNAVAILABLE");
    expect(report.retryRecommended).toBe(false);
    expect(report.failureEvidence.join(" ")).toContain("unavailable");
  });
});
