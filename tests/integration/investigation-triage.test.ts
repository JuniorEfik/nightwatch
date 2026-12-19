import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Octokit } from "@octokit/rest";
import { describe, expect, it } from "vitest";
import { GitHubClient } from "@/integrations/github/client.js";
import { GitHubEventPoller } from "@/integrations/github/poller.js";
import { FileArtifactStore, type ArtifactStore } from "@/orchestration/artifacts.js";
import { JsonlLogger } from "@/logging/logger.js";
import { FileTaskDedupeStore } from "@/services/task/task-store.js";
import { NightwatchMemory } from "@/orchestration/memory.js";
import {
  extractLogEvidence,
  filterForbiddenCandidates,
  normalizeCandidateFilePath,
  readSourceExcerpts
} from "@/services/investigation/evidence.js";
import {
  DiagnosisConsistencyError,
  analyzeEvidenceDeterministically,
  buildInvestigationReport,
  classifyFileRisk,
  enforceDiagnosisConsistency,
  stricterRisk,
  type LlmInvestigationAnalyzer
} from "@/services/investigation/analyzer.js";
import { deriveReproductionCommand, reproduceFailure } from "@/services/investigation/reproduce.js";
import { computeTaskPriorityScore, prioritizeTasks } from "@/services/investigation/triage.js";
import { SentinelMonitor } from "@/services/investigation/sentinel-monitor.js";
import { InvestigationService } from "@/services/investigation/investigation-service.js";
import type { DiscoveredTask } from "@/shared/domain.js";
import type { EvidenceBundle } from "@/services/investigation/evidence.js";

function makeTask(overrides: Partial<DiscoveredTask> = {}): DiscoveredTask {
  return {
    taskId: "nw-test-1",
    repositoryId: "repo-1",
    source: "github_actions",
    externalReference: "run:1001:attempt:1:job:5001",
    title: "CI failure: CI — test",
    failureSummary: "Workflow failed",
    evidenceRefs: ["https://github.com/acme/demo/actions/runs/1001"],
    severity: "high",
    initialRisk: "low",
    detectedAt: "2026-12-18T01:00:00.000Z",
    ...overrides
  };
}

const FAILING_LOG = `
2026-12-18T01:00:01Z ##[group]Run unit tests
FAIL src/orders/total.test.ts > totals > rounds once after summing
AssertionError: expected 96 to be 95
    at src/orders/total.test.ts:14:5
    at src/orders/total.ts:42:11
Error: assert failed
##[error]Process completed with exit code 1.
`;

function makeArtifacts(): { artifacts: ArtifactStore; logger: JsonlLogger; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "nw-stage4-"));
  return {
    dir,
    artifacts: new FileArtifactStore(join(dir, "artifacts")),
    logger: new JsonlLogger({ runsDir: join(dir, "runs") })
  };
}

function createMockGitHubClient(logText: string): GitHubClient {
  const fakeFetch = async (input: unknown) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as { url: string }).url;
    if (url.includes("/actions/runs/1001/jobs")) {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 5001,
              run_id: 1001,
              name: "test",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/demo/actions/runs/1001/job/5001",
              steps: [
                { number: 1, name: "Checkout", status: "completed", conclusion: "success" },
                { number: 2, name: "Run unit tests", status: "completed", conclusion: "failure" }
              ]
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json", "x-ratelimit-remaining": "5000" } }
      );
    }
    if (url.includes("/actions/jobs/5001/logs")) {
      return new Response(logText, { status: 200, headers: { "content-type": "text/plain" } });
    }
    return new Response(JSON.stringify({ workflow_runs: [] }), {
      status: 200,
      headers: { "content-type": "application/json", "x-ratelimit-remaining": "5000" }
    });
  };
  const octokit = new Octokit({ auth: "test-token", request: { fetch: fakeFetch as typeof fetch } });
  return new GitHubClient({ octokit, owner: "acme", repo: "demo" });
}

describe("Stage 4 — Evidence extraction", () => {
  it("extracts error lines, stack frames, and candidate source/test files from a CI log", () => {
    const evidence = extractLogEvidence(FAILING_LOG);
    expect(evidence.errorLines.length).toBeGreaterThan(0);
    expect(evidence.errorLines.some((line) => line.includes("expected 96 to be 95"))).toBe(true);
    expect(evidence.affectedTestFiles).toContain("src/orders/total.test.ts");
    expect(evidence.candidateFiles).toContain("src/orders/total.ts");
    expect(evidence.stackFrames.some((frame) => frame.file === "src/orders/total.ts" && frame.line === 42)).toBe(true);
  });

  it("redacts secrets embedded in CI logs", () => {
    const evidence = extractLogEvidence(
      "Error: auth failed using ghp_1234567890abcdefghijklmnopqrstuvwxyz at src/auth/client.ts:10"
    );
    const combined = evidence.errorLines.join("\n");
    expect(combined).not.toContain("ghp_1234567890");
    expect(combined).toContain("[REDACTED]");
  });

  it("normalizes candidate paths and rejects traversal or node_modules noise", () => {
    expect(normalizeCandidateFilePath("./src/app.ts:12:4")).toBe("src/app.ts");
    expect(normalizeCandidateFilePath("node_modules/pkg/index.js")).toBeUndefined();
    expect(normalizeCandidateFilePath("node:internal/modules/run.js")).toBeUndefined();
    expect(normalizeCandidateFilePath("../../etc/passwd.ts")).toBeUndefined();
  });

  it("does not treat bare runtime mentions like Node.js as candidate repository files", () => {
    const evidence = extractLogEvidence(
      "##[warning]Node.js 20 is deprecated. The following actions target Node.js 20 but are being forced to run on Node.js 24.\nFAIL test/format.test.js\n    at file:///home/runner/work/demo/demo/test/format.test.js:6:10\nError: assert failed"
    );
    expect(evidence.candidateFiles).not.toContain("Node.js");
    expect(evidence.candidateFiles).toContain("test/format.test.js");
  });

  it("filters forbidden candidate paths", () => {
    const result = filterForbiddenCandidates([
      "src/app.ts",
      ".github/workflows/ci.yml",
      ".env.local",
      "src/auth/session.ts"
    ]);
    expect(result.allowed).toEqual(["src/app.ts"]);
    expect(result.forbidden).toEqual([".github/workflows/ci.yml", ".env.local", "src/auth/session.ts"]);
  });

  it("reads source excerpts only from inside the repository root", () => {
    const root = mkdtempSync(join(tmpdir(), "nw-repo-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "app.ts"), "export const x = 1;\n");
    const result = readSourceExcerpts(root, ["src/app.ts", "../outside.ts", "src/missing.ts"]);
    expect(Object.keys(result.excerpts)).toEqual(["src/app.ts"]);
    expect(result.excerpts["src/app.ts"]).toContain("export const x = 1");
    expect(result.warnings.some((w) => w.includes("outside repository root") || w.includes("missing"))).toBe(true);
  });
});

describe("Stage 4 — Sandboxed reproduction", () => {
  it("derives safe reproduction commands for affected test files", () => {
    expect(deriveReproductionCommand(["src/orders/orders.test.ts"])).toEqual({
      binary: "npx",
      args: ["vitest", "run", "src/orders/orders.test.ts"]
    });
    expect(deriveReproductionCommand(["src/orders/orders.py"])).toBeUndefined();
    expect(deriveReproductionCommand([])).toBeUndefined();
  });

  it("runs allowlisted reproduction commands and detects reproduced failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-repro-"));
    const failing = await reproduceFailure({
      cwd: dir,
      command: { binary: "node", args: ["-e", "console.error('boom'); process.exit(1)"] },
      timeoutMs: 10_000
    });
    expect(failing.attempted).toBe(true);
    expect(failing.reproduced).toBe(true);
    expect(failing.exitCode).toBe(1);
    expect(failing.outputSnippet).toContain("boom");

    const passing = await reproduceFailure({
      cwd: dir,
      command: { binary: "node", args: ["-e", "process.exit(0)"] },
      timeoutMs: 10_000
    });
    expect(passing.attempted).toBe(true);
    expect(passing.reproduced).toBe(false);
    expect(passing.exitCode).toBe(0);
  });

  it("rejects commands outside the allowlist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-repro-"));
    const result = await reproduceFailure({
      cwd: dir,
      command: { binary: "pnpm", args: ["publish"] }
    });
    expect(result.attempted).toBe(false);
    expect(result.reproduced).toBe(false);
    expect(result.outputSnippet).toContain("allowlist");
  });
});

describe("Stage 4 — Triage and prioritization", () => {
  it("scores higher severity higher and penalizes prohibited/high risk and age", () => {
    const now = new Date("2026-12-18T02:00:00.000Z");
    const critical = computeTaskPriorityScore(
      makeTask({ severity: "critical", detectedAt: "2026-12-18T01:55:00.000Z" }),
      now
    );
    const low = computeTaskPriorityScore(
      makeTask({ severity: "low", detectedAt: "2026-12-18T01:55:00.000Z" }),
      now
    );
    const prohibited = computeTaskPriorityScore(
      makeTask({ severity: "critical", initialRisk: "prohibited", detectedAt: "2026-12-18T01:55:00.000Z" }),
      now
    );
    const stale = computeTaskPriorityScore(
      makeTask({ severity: "critical", detectedAt: "2026-12-16T01:00:00.000Z" }),
      now
    );
    expect(critical).toBeGreaterThan(low);
    expect(prohibited).toBe(0);
    expect(critical).toBeGreaterThan(stale);
  });

  it("sorts by priority and excludes prohibited/stale tasks from recommended investigation", () => {
    const now = new Date("2026-12-18T02:00:00.000Z");
    const prioritized = prioritizeTasks(
      [
        makeTask({ taskId: "low", severity: "low" }),
        makeTask({ taskId: "high", severity: "high" }),
        makeTask({ taskId: "prohibited", severity: "critical", initialRisk: "prohibited" }),
        makeTask({ taskId: "stale", severity: "critical", detectedAt: "2026-12-10T00:00:00.000Z" })
      ],
      { maxPerCycle: 2, now: () => now }
    );
    // Prohibited tasks are clamped to score 0; stale critical tasks decay but still rank high numerically.
    expect(prioritized.at(-1)?.task.taskId).toBe("prohibited");
    expect(prioritized[0]?.task.taskId).toBe("stale");
    const recommendedIds = prioritized.filter((p) => p.recommendedForInvestigation).map((p) => p.task.taskId);
    expect(recommendedIds).not.toContain("prohibited");
    expect(recommendedIds).not.toContain("stale");
    expect(recommendedIds.length).toBeLessThanOrEqual(2);
    expect(recommendedIds).toEqual(["high"]);
  });
});

describe("Stage 4 — Investigation analyzer and consistency", () => {
  it("classifies file risk levels and computes stricter risk combine", () => {
    expect(classifyFileRisk(["src/utils/math.ts"])).toBe("low");
    expect(classifyFileRisk([])).toBe("medium");
    expect(classifyFileRisk(["src/auth/session.ts"])).toBe("high");
    expect(classifyFileRisk([".github/workflows/ci.yml"])).toBe("prohibited");
    expect(stricterRisk("low", "high")).toBe("high");
    expect(stricterRisk("prohibited", "low")).toBe("prohibited");
  });

  it("enforces diagnosis consistency rules", () => {
    expect(() =>
      enforceDiagnosisConsistency({
        problemDescription: "x",
        diagnosisStatus: "confirmed_root_cause",
        confidenceScore: 0.9,
        supportingEvidence: ["only one"],
        affectedFiles: ["src/a.ts"],
        recommendedFix: "fix",
        allowedFiles: ["src/a.ts"],
        riskClassification: "low",
        verificationRequirements: ["test"],
        actionable: true
      })
    ).toThrow(DiagnosisConsistencyError);

    expect(() =>
      enforceDiagnosisConsistency({
        problemDescription: "x",
        diagnosisStatus: "cannot_reproduce",
        confidenceScore: 0.8,
        supportingEvidence: [],
        affectedFiles: [],
        recommendedFix: "",
        allowedFiles: [],
        riskClassification: "medium",
        verificationRequirements: [],
        actionable: false
      })
    ).toThrow(DiagnosisConsistencyError);

    expect(() =>
      enforceDiagnosisConsistency({
        problemDescription: "x",
        diagnosisStatus: "unconfirmed_hypothesis",
        confidenceScore: 0.9,
        supportingEvidence: [],
        affectedFiles: [],
        recommendedFix: "",
        allowedFiles: [],
        riskClassification: "medium",
        verificationRequirements: [],
        actionable: false
      })
    ).toThrow(DiagnosisConsistencyError);
  });

  it("produces an actionable confirmed report from deterministic evidence and never allows forbidden files", () => {
    const logEvidence = extractLogEvidence(FAILING_LOG);
    const evidence: EvidenceBundle = {
      taskId: "nw-test-1",
      collectedAt: "2026-12-18T02:00:00.000Z",
      jobMetadata: [
        { jobId: 5001, name: "test", conclusion: "failure", failedSteps: ["Run unit tests"] }
      ],
      logExcerpts: [FAILING_LOG],
      errorLines: logEvidence.errorLines,
      stackFrames: logEvidence.stackFrames,
      candidateFiles: [...logEvidence.candidateFiles, ".github/workflows/ci.yml"],
      affectedTestFiles: logEvidence.affectedTestFiles,
      sourceExcerpts: {},
      reproduction: { attempted: true, reproduced: true, command: "npx vitest run src/orders/total.test.ts", exitCode: 1 },
      memoryMatches: [],
      warnings: []
    };

    const draft = analyzeEvidenceDeterministically(makeTask(), evidence);
    expect(draft.diagnosisStatus).toBe("confirmed_root_cause");
    expect(draft.confidenceScore).toBeGreaterThanOrEqual(0.6);
    expect(draft.affectedFiles).toContain("src/orders/total.ts");
    expect(draft.affectedFiles).not.toContain(".github/workflows/ci.yml");
    expect(draft.allowedFiles.every((file) => !file.startsWith(".github/"))).toBe(true);
    expect(draft.actionable).toBe(true);
  });

  it("allows remediation across multiple implicated non-test source files", () => {
    const evidence: EvidenceBundle = {
      taskId: "nw-test-1",
      collectedAt: "2026-12-18T02:00:00.000Z",
      jobMetadata: [{ jobId: 5001, name: "test", conclusion: "failure", failedSteps: ["Run tests"] }],
      logExcerpts: ["x"],
      errorLines: ["not ok 1 - a", "not ok 2 - b"],
      stackFrames: [
        { file: "test/format.test.js", line: 6, raw: "at ..." },
        { file: "test/total.test.js", line: 7, raw: "at ..." }
      ],
      candidateFiles: ["src/format.js", "src/total.js", "test/format.test.js", "test/total.test.js"],
      affectedTestFiles: ["test/format.test.js", "test/total.test.js"],
      sourceExcerpts: {},
      reproduction: { attempted: true, reproduced: true, exitCode: 1 },
      memoryMatches: [],
      warnings: []
    };
    const draft = analyzeEvidenceDeterministically(makeTask(), evidence);
    expect(draft.allowedFiles).toEqual(["src/format.js", "src/total.js"]);
    expect(draft.actionable).toBe(true);
  });

  it("blocks when diagnosis is unconfirmed or no source file is identified", () => {
    const evidence: EvidenceBundle = {
      taskId: "nw-test-1",
      collectedAt: "2026-12-18T02:00:00.000Z",
      jobMetadata: [],
      logExcerpts: [],
      errorLines: [],
      stackFrames: [],
      candidateFiles: [],
      affectedTestFiles: [],
      sourceExcerpts: {},
      reproduction: { attempted: false, reproduced: false },
      memoryMatches: [],
      warnings: ["Log content was empty"]
    };
    const draft = analyzeEvidenceDeterministically(makeTask(), evidence);
    expect(draft.diagnosisStatus).toBe("cannot_reproduce");
    expect(draft.actionable).toBe(false);
    expect(draft.blockingReason).toBeTruthy();
  });

  it("merges LLM analyzer output while enforcing deterministic risk floor and consistency", async () => {
    const logEvidence = extractLogEvidence(FAILING_LOG);
    const evidence: EvidenceBundle = {
      taskId: "nw-test-1",
      collectedAt: "2026-12-18T02:00:00.000Z",
      jobMetadata: [{ jobId: 5001, name: "test", conclusion: "failure", failedSteps: ["Run unit tests"] }],
      logExcerpts: [FAILING_LOG],
      errorLines: logEvidence.errorLines,
      stackFrames: logEvidence.stackFrames,
      candidateFiles: logEvidence.candidateFiles,
      affectedTestFiles: logEvidence.affectedTestFiles,
      sourceExcerpts: {},
      reproduction: { attempted: true, reproduced: true, exitCode: 1 },
      memoryMatches: [],
      warnings: []
    };

    const llmAnalyzer: LlmInvestigationAnalyzer = {
      async analyze() {
        return {
          diagnosisStatus: "probable_root_cause",
          confidenceScore: 0.75,
          recommendedFix: "Round once after summing line totals",
          allowedFiles: ["src/orders/total.ts", ".env"],
          riskClassification: "low"
        };
      }
    };
    const report = await buildInvestigationReport({ task: makeTask(), evidence, llmAnalyzer });
    expect(report.diagnosisStatus).toBe("probable_root_cause");
    expect(report.recommendedFix).toContain("Round once after summing");
    expect(report.allowedFiles).toEqual(["src/orders/total.ts"]);

    const badLlm: LlmInvestigationAnalyzer = {
      async analyze() {
        return {
          diagnosisStatus: "confirmed_root_cause",
          supportingEvidence: ["one"],
          affectedFiles: ["src/orders/total.ts"],
          confidenceScore: 0.8
        };
      }
    };
    // Inconsistent LLM diagnosis falls back to deterministic analysis without throwing.
    const fallback = await buildInvestigationReport({ task: makeTask(), evidence, llmAnalyzer: badLlm });
    expect(fallback.diagnosisStatus).toBe("confirmed_root_cause");
    expect(fallback.supportingEvidence.length).toBeGreaterThanOrEqual(2);
  });
});

describe("Stage 4 — SentinelMonitor and InvestigationService", () => {
  it("runs a Sentinel monitoring cycle, persists normalized tasks, and prioritizes them", async () => {
    const { artifacts, logger } = makeArtifacts();
    const fakeFetch = async (input: unknown) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as { url: string }).url;
      if (url.includes("/actions/runs/1001/jobs")) {
        return new Response(
          JSON.stringify({
            jobs: [{ id: 5001, run_id: 1001, name: "test", status: "completed", conclusion: "failure", steps: [] }]
          }),
          { status: 200, headers: { "content-type": "application/json", "x-ratelimit-remaining": "5000" } }
        );
      }
      if (url.includes("/actions/runs")) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 1001,
                name: "CI",
                status: "completed",
                conclusion: "failure",
                head_branch: "main",
                html_url: "https://github.com/acme/demo/actions/runs/1001",
                created_at: "2026-12-18T01:00:00Z",
                updated_at: "2026-12-18T01:02:00Z",
                run_attempt: 1
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json", "x-ratelimit-remaining": "5000" } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    };
    const octokit = new Octokit({ auth: "test-token", request: { fetch: fakeFetch as typeof fetch } });
    const client = new GitHubClient({ octokit, owner: "acme", repo: "demo" });
    const dedupeStore = new FileTaskDedupeStore(join(mkdtempSync(join(tmpdir(), "nw-dedupe-")), "d.json"));
    const poller = new GitHubEventPoller({
      client,
      dedupeStore,
      repositoryId: "repo-1",
      repositoryFullName: "acme/demo",
      defaultBranch: "main"
    });
    const monitor = new SentinelMonitor({
      sessionId: "sess-1",
      poller,
      artifacts,
      logger,
      maxPerCycle: 3
    });

    const cycle = await monitor.runCycle();
    expect(cycle.discoveredTasks).toHaveLength(1);
    expect(cycle.recommendedTasks).toHaveLength(1);
    expect(artifacts.loadLatest(cycle.discoveredTasks[0]!.taskId, "task")?.data).toBeTruthy();

    const second = await monitor.runCycle();
    expect(second.discoveredTasks).toHaveLength(0);
    expect(second.skippedDuplicates).toBe(1);
  });

  it("investigates a task end-to-end using GitHub logs, local source, Omega memory, and persists evidence + report", async () => {
    const { artifacts, logger, dir } = makeArtifacts();
    const localRepo = join(dir, "repo");
    mkdirSync(join(localRepo, "src", "orders"), { recursive: true });
    writeFileSync(
      join(localRepo, "src", "orders", "total.ts"),
      "export function total(lines: number[]) { return lines.map(l => Math.round(l)).reduce((a, b) => a + b, 0); }\n"
    );
    const client = createMockGitHubClient(FAILING_LOG);
    const memory = new NightwatchMemory({ dataDir: join(dir, "omega"), repositoryFullName: "acme/demo" });
    const service = new InvestigationService({
      sessionId: "sess-1",
      artifacts,
      logger,
      githubClient: client,
      localRepoPath: localRepo,
      memory,
      allowReproduction: false
    });

    const task = makeTask();
    const { report } = await service.investigate(task);
    expect(report.taskId).toBe(task.taskId);
    expect(report.problemDescription).toContain("CI failure: CI — test");
    expect(report.affectedFiles).toContain("src/orders/total.ts");
    expect(report.diagnosisStatus).toBe("probable_root_cause");
    expect(report.actionable).toBe(true);

    const evidence = artifacts.loadLatest<EvidenceBundle>(task.taskId, "evidence");
    expect(evidence?.data.errorLines.some((l) => l.includes("expected 96 to be 95"))).toBe(true);
    expect(evidence?.data.sourceExcerpts["src/orders/total.ts"]).toContain("export function total");
    expect(artifacts.loadLatest(task.taskId, "investigation")?.data).toMatchObject({
      taskId: task.taskId,
      diagnosisStatus: "probable_root_cause"
    });

    const recalled = await memory.recall("CI failure CI test", ["investigation"]);
    expect(recalled.length).toBeGreaterThan(0);
  });
});
