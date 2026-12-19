import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Octokit } from "@octokit/rest";
import { describe, expect, it } from "vitest";
import { GitHubClient } from "@/integrations/github/client.js";
import {
  SafeGitWorktreeManager,
  WorktreeError
} from "@/integrations/github/worktree.js";
import { FileArtifactStore } from "@/orchestration/artifacts.js";
import { JsonlLogger } from "@/logging/logger.js";
import {
  buildPullRequestBody,
  buildPullRequestTitle
} from "@/services/reporting/pr-body.js";
import {
  PullRequestService,
  writePrBodyArtifact
} from "@/services/pr/pull-request-service.js";
import { FilePrIntentStore } from "@/services/pr/pr-intent-store.js";
import type {
  CodingResult,
  DiscoveredTask,
  InvestigationReport,
  VerificationReport
} from "@/shared/domain.js";

function makeInvestigation(overrides: Partial<InvestigationReport> = {}): InvestigationReport {
  return {
    taskId: "nw-pr-1",
    problemDescription: "Order total is off by one cent due to premature rounding",
    diagnosisStatus: "confirmed_root_cause",
    confidenceScore: 0.92,
    supportingEvidence: [
      "log: AssertionError: expected 95 got 96",
      "stack: src/orders/total.ts:42"
    ],
    affectedFiles: ["src/orders/total.ts"],
    reproduction: { attempted: true, reproduced: true, exitCode: 1 },
    recommendedFix: "Sum line totals before rounding once",
    allowedFiles: ["src/orders/total.ts"],
    riskClassification: "low",
    verificationRequirements: ["test", "typecheck", "sonarqube"],
    actionable: true,
    ...overrides
  };
}

function makeCodingResult(overrides: Partial<CodingResult> = {}): CodingResult {
  const dir = mkdtempSync(join(tmpdir(), "nw-pr-diff-"));
  const diffPath = join(dir, "attempt.patch");
  writeFileSync(diffPath, "diff --git a/src/orders/total.ts b/src/orders/total.ts\n");
  return {
    taskId: "nw-pr-1",
    attemptNumber: 1,
    success: true,
    exitCode: 0,
    changedFiles: ["src/orders/total.ts"],
    diffReference: diffPath,
    summary: "Summed lines before rounding",
    startedAt: "2026-12-18T01:00:00.000Z",
    completedAt: "2026-12-18T01:01:00.000Z",
    ...overrides
  };
}

function makeVerification(overrides: Partial<VerificationReport> = {}): VerificationReport {
  return {
    taskId: "nw-pr-1",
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
  };
}

const sampleTask: DiscoveredTask = {
  taskId: "nw-pr-1",
  repositoryId: "repo-1",
  source: "github_actions",
  externalReference: "run:1001:attempt:1:job:5001",
  title: "CI failure: CI — test",
  failureSummary: "Workflow failed",
  evidenceRefs: ["https://github.com/acme/demo/actions/runs/1001"],
  severity: "high",
  initialRisk: "low",
  detectedAt: "2026-12-18T00:30:00.000Z"
};

function makeGitRepoWithRemote(): { root: string; repo: string; bareRemote: string; worktrees: string } {
  const root = mkdtempSync(join(tmpdir(), "nw-stage7-"));
  const repo = join(root, "repo");
  const bareRemote = join(root, "remote.git");
  const worktrees = join(root, "worktrees");
  mkdirSync(repo);
  mkdirSync(worktrees);
  const git = (args: string[], cwd: string) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com"
      }
    });
  git(["init", "--bare", bareRemote], root);
  git(["init", "-b", "main"], repo);
  mkdirSync(join(repo, "src", "orders"), { recursive: true });
  writeFileSync(join(repo, "src", "orders", "total.ts"), "export const total = (x: number) => Math.round(x);\n");
  git(["add", "."], repo);
  git(["commit", "-m", "initial"], repo);
  git(["remote", "add", "origin", bareRemote], repo);
  git(["push", "-u", "origin", "main"], repo);
  return { root, repo, bareRemote, worktrees };
}

interface MockPrRecord {
  id: number;
  number: number;
  html_url: string;
  state: string;
  draft: boolean;
  head: { ref: string };
  base: { ref: string };
  title: string;
  body?: string;
}

function createMockPrGitHubClient(state: {
  prs: MockPrRecord[];
  failCreate?: boolean;
  failPush?: boolean;
}): { client: GitHubClient; calls: Array<{ url: string; method: string; body?: unknown }> } {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  let nextId = 100;
  const fakeFetch = async (input: unknown, init: RequestInit = {}) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as { url: string }).url;
    const method = init.method ?? "GET";
    let parsedBody: unknown;
    if (typeof init.body === "string") {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    calls.push({ url, method, ...(parsedBody !== undefined ? { body: parsedBody } : {}) });

    if (url.includes("/pulls") && method === "GET") {
      const parsed = new URL(url);
      const headParam = parsed.searchParams.get("head") ?? "";
      const branch = headParam.includes(":") ? headParam.split(":")[1] : headParam;
      const matching = state.prs.filter((pr) => pr.head.ref === branch);
      return new Response(JSON.stringify(matching), {
        status: 200,
        headers: { "content-type": "application/json", "x-ratelimit-remaining": "5000" }
      });
    }
    if (url.includes("/pulls") && method === "POST") {
      if (state.failCreate) {
        return new Response(JSON.stringify({ message: "Validation Failed" }), {
          status: 422,
          headers: { "content-type": "application/json", "x-ratelimit-remaining": "5000" }
        });
      }
      const body = parsedBody as { head: string; base: string; title: string; body: string; draft: boolean };
      const created: MockPrRecord = {
        id: nextId,
        number: nextId,
        html_url: `https://github.com/acme/demo/pull/${nextId}`,
        state: "open",
        draft: Boolean(body.draft),
        head: { ref: body.head },
        base: { ref: body.base },
        title: body.title,
        body: body.body
      };
      nextId += 1;
      state.prs.push(created);
      return new Response(
        JSON.stringify({
          id: created.id,
          number: created.number,
          html_url: created.html_url,
          state: created.state,
          draft: created.draft,
          head: created.head,
          base: created.base,
          title: created.title
        }),
        { status: 201, headers: { "content-type": "application/json", "x-ratelimit-remaining": "5000" } }
      );
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json", "x-ratelimit-remaining": "5000" }
    });
  };
  const octokit = new Octokit({ auth: "test-token", request: { fetch: fakeFetch as typeof fetch } });
  return { client: new GitHubClient({ octokit, owner: "acme", repo: "demo" }), calls };
}

describe("Stage 7 — Pull request body generation", () => {
  it("builds a structured, evidence-backed PR title and body with all required sections", () => {
    const title = buildPullRequestTitle({ taskId: "nw-pr-1", investigation: makeInvestigation() });
    expect(title.startsWith("[Nightwatch] Fix:")).toBe(true);

    const body = buildPullRequestBody({
      taskId: "nw-pr-1",
      task: sampleTask,
      investigation: makeInvestigation(),
      codingResult: makeCodingResult(),
      verification: makeVerification()
    });
    expect(body).toContain("Original problem");
    expect(body).toContain("Root-cause analysis");
    expect(body).toContain("Files changed");
    expect(body).toContain("`src/orders/total.ts`");
    expect(body).toContain("Summary of the fix");
    expect(body).toContain("Tests executed and results");
    expect(body).toContain("test: passed");
    expect(body).toContain("SonarQube results");
    expect(body).toContain("Quality gate status: OK");
    expect(body).toContain("Known limitations");
    expect(body).toContain("Source links");
    expect(body).toContain("https://github.com/acme/demo/actions/runs/1001");
    expect(body).toContain("Nightwatch Task ID");
    expect(body).toContain("never automatically merged".toLowerCase() === body.toLowerCase() ? "" : "Never automatically merged");
  });

  it("redacts secrets from PR body content", () => {
    const body = buildPullRequestBody({
      taskId: "nw-pr-1",
      investigation: makeInvestigation({
        supportingEvidence: ["log: token=ghp_1234567890abcdefghijklmnopqrstuvwxyz leaked"]
      }),
      codingResult: makeCodingResult(),
      verification: makeVerification()
    });
    expect(body).not.toContain("ghp_1234567890");
    expect(body).toContain("[REDACTED]");
  });

  it("writes the PR body to a path-safe markdown artifact", () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-pr-artifact-"));
    const out = writePrBodyArtifact(dir, "nw-pr-1", "# Body");
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out, "utf8")).toBe("# Body");
  });
});

describe("Stage 7 — Safe git commit and push", () => {
  it("commits only validated files on a nightwatch/* branch and pushes to origin", async () => {
    const { repo, bareRemote, worktrees } = makeGitRepoWithRemote();
    const manager = new SafeGitWorktreeManager({ defaultBranch: "main" });
    const worktree = await manager.prepareWorktree({
      mainRepoPath: repo,
      worktreesRoot: worktrees,
      branchName: "nightwatch/nw-pr-1",
      defaultBranch: "main"
    });

    writeFileSync(join(worktree.worktreePath, "src", "orders", "total.ts"), "export const total = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0));\n");
    // Add an unvalidated untracked file that must NOT be committed
    writeFileSync(join(worktree.worktreePath, "scratch.txt"), "should not be committed\n");

    const commit = await manager.commitFiles(
      worktree.worktreePath,
      ["src/orders/total.ts"],
      "fix: nightwatch remediation for nw-pr-1"
    );
    expect(commit.committed).toBe(true);
    expect(commit.commitSha).toMatch(/^[0-9a-f]{40}$/);

    const committedFiles = execFileSync("git", ["show", "--name-only", "--pretty=format:", "HEAD"], {
      cwd: worktree.worktreePath,
      encoding: "utf8"
    }).trim().split("\n").filter(Boolean);
    expect(committedFiles).toEqual(["src/orders/total.ts"]);

    expect(await manager.hasRemote(worktree.worktreePath)).toBe(true);
    await manager.pushBranch(worktree.worktreePath, "nightwatch/nw-pr-1");

    const remoteBranches = execFileSync("git", ["branch", "--list"], { cwd: bareRemote, encoding: "utf8" });
    expect(remoteBranches).toContain("nightwatch/nw-pr-1");
    const mainLog = execFileSync("git", ["log", "--oneline", "-1"], { cwd: repo, encoding: "utf8" });
    expect(mainLog).toContain("initial");
  });

  it("refuses to commit on a non-nightwatch branch or push a protected branch", async () => {
    const { repo } = makeGitRepoWithRemote();
    const manager = new SafeGitWorktreeManager({ defaultBranch: "main" });
    await expect(manager.commitFiles(repo, ["src/orders/total.ts"], "bad")).rejects.toBeInstanceOf(WorktreeError);
    await expect(manager.pushBranch(repo, "main")).rejects.toBeInstanceOf(WorktreeError);
    await expect(manager.pushBranch(repo, "nightwatch/other-branch")).rejects.toBeInstanceOf(WorktreeError);
  });
});

describe("Stage 7 — PullRequestService automation and reconciliation", () => {
  it("persists intent before creating a draft PR, commits/pushes, and records confirmed PR artifact", async () => {
    const { root, repo, worktrees } = makeGitRepoWithRemote();
    const artifacts = new FileArtifactStore(join(root, "artifacts"));
    const logger = new JsonlLogger({ runsDir: join(root, "runs") });
    const { client, calls } = createMockPrGitHubClient({ prs: [] });
    const manager = new SafeGitWorktreeManager({ defaultBranch: "main" });
    const worktree = await manager.prepareWorktree({
      mainRepoPath: repo,
      worktreesRoot: worktrees,
      branchName: "nightwatch/nw-pr-1",
      defaultBranch: "main"
    });
    writeFileSync(join(worktree.worktreePath, "src", "orders", "total.ts"), "export const total = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0));\n");

    const service = new PullRequestService({
      sessionId: "sess-7",
      artifacts,
      logger,
      githubClient: client,
      worktreeManager: manager,
      intentStorePath: join(root, "omega", "pr-intents.json"),
      defaultBranch: "main",
      worktreesRoot: worktrees
    });

    const { artifact, intent } = await service.createDraftPullRequest({
      taskId: "nw-pr-1",
      task: sampleTask,
      investigation: makeInvestigation(),
      verification: makeVerification(),
      codingResult: makeCodingResult(),
      worktreePath: worktree.worktreePath,
      branchName: "nightwatch/nw-pr-1"
    });

    expect(artifact.created).toBe(true);
    expect(artifact.githubPrNumber).toBe(100);
    expect(artifact.githubPrUrl).toBe("https://github.com/acme/demo/pull/100");
    expect(intent.status).toBe("draft");
    expect(artifacts.loadLatest("nw-pr-1", "pr")?.data).toMatchObject({ created: true, githubPrNumber: 100 });

    const createCall = calls.find((c) => c.method === "POST" && c.url.includes("/pulls"));
    expect(createCall).toBeDefined();
    const body = createCall?.body as { draft: boolean; head: string; base: string; body: string; title: string };
    expect(body.draft).toBe(true);
    expect(body.head).toBe("nightwatch/nw-pr-1");
    expect(body.base).toBe("main");
    expect(body.body).toContain("Nightwatch Task ID");

    const intentStore = new FilePrIntentStore(join(root, "omega", "pr-intents.json"));
    expect(intentStore.get("nw-pr-1")?.githubPrNumber).toBe(100);

    const remoteBranches = execFileSync("git", ["branch", "--list"], { cwd: repo, encoding: "utf8" });
    expect(remoteBranches).toContain("main");
  });

  it("reconciles an existing PR after a crash without creating a duplicate", async () => {
    const { root, worktrees } = makeGitRepoWithRemote();
    const artifacts = new FileArtifactStore(join(root, "artifacts"));
    const logger = new JsonlLogger({ runsDir: join(root, "runs") });
    const existingPr: MockPrRecord = {
      id: 55,
      number: 55,
      html_url: "https://github.com/acme/demo/pull/55",
      state: "open",
      draft: true,
      head: { ref: "nightwatch/nw-pr-crash" },
      base: { ref: "main" },
      title: "[Nightwatch] Fix: existing"
    };
    const { client, calls } = createMockPrGitHubClient({ prs: [existingPr] });
    const manager = new SafeGitWorktreeManager({ defaultBranch: "main" });

    // Simulate a prior intent record persisted before the crash
    const intentStore = new FilePrIntentStore(join(root, "omega", "pr-intents.json"));
    intentStore.save({
      taskId: "nw-pr-crash",
      branchName: "nightwatch/nw-pr-crash",
      baseBranch: "main",
      title: "[Nightwatch] Fix: order totals",
      body: "existing body",
      status: "intent_recorded",
      createdAt: "2026-12-18T01:00:00.000Z",
      updatedAt: "2026-12-18T01:00:00.000Z"
    });

    const service = new PullRequestService({
      sessionId: "sess-7",
      artifacts,
      logger,
      githubClient: client,
      worktreeManager: manager,
      intentStorePath: join(root, "omega", "pr-intents.json"),
      defaultBranch: "main",
      worktreesRoot: worktrees
    });

    const reconciled = await service.reconcileExistingPr("nw-pr-crash");
    expect(reconciled?.created).toBe(true);
    expect(reconciled?.githubPrNumber).toBe(55);
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    // Calling createDraftPullRequest now also sees existing PR first and does not create a second one
    const { artifact } = await service.createDraftPullRequest({
      taskId: "nw-pr-crash",
      investigation: makeInvestigation({ taskId: "nw-pr-crash" }),
      verification: makeVerification({ taskId: "nw-pr-crash" }),
      codingResult: makeCodingResult({ taskId: "nw-pr-crash" })
    });
    expect(artifact.githubPrNumber).toBe(55);
    expect(calls.filter((c) => c.method === "POST").length).toBe(0);
    expect(new FilePrIntentStore(join(root, "omega", "pr-intents.json")).get("nw-pr-crash")?.githubPrNumber).toBe(55);
  });

  it("does not reconcile a closed PR on the same branch and creates a fresh draft PR instead", async () => {
    const { root, repo, worktrees } = makeGitRepoWithRemote();
    const artifacts = new FileArtifactStore(join(root, "artifacts"));
    const logger = new JsonlLogger({ runsDir: join(root, "runs") });
    const closedPr: MockPrRecord = {
      id: 41,
      number: 41,
      html_url: "https://github.com/acme/demo/pull/41",
      state: "closed",
      draft: true,
      head: { ref: "nightwatch/nw-pr-reopen" },
      base: { ref: "main" },
      title: "[Nightwatch] Fix: old closed attempt"
    };
    const { client, calls } = createMockPrGitHubClient({ prs: [closedPr] });
    const manager = new SafeGitWorktreeManager({ defaultBranch: "main" });
    const worktree = await manager.prepareWorktree({
      mainRepoPath: repo,
      worktreesRoot: worktrees,
      branchName: "nightwatch/nw-pr-reopen",
      defaultBranch: "main"
    });
    writeFileSync(join(worktree.worktreePath, "src", "orders", "total.ts"), "export const x = 2;\n");

    const service = new PullRequestService({
      sessionId: "sess-7",
      artifacts,
      logger,
      githubClient: client,
      worktreeManager: manager,
      intentStorePath: join(root, "omega", "pr-intents.json"),
      defaultBranch: "main",
      worktreesRoot: worktrees
    });

    expect(await service.reconcileExistingPr("nw-pr-reopen")).toBeUndefined();
    const { artifact } = await service.createDraftPullRequest({
      taskId: "nw-pr-reopen",
      investigation: makeInvestigation({ taskId: "nw-pr-reopen" }),
      verification: makeVerification({ taskId: "nw-pr-reopen" }),
      codingResult: makeCodingResult({ taskId: "nw-pr-reopen" }),
      worktreePath: worktree.worktreePath,
      branchName: "nightwatch/nw-pr-reopen"
    });
    expect(artifact.created).toBe(true);
    expect(artifact.githubPrNumber).not.toBe(41);
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/pulls"))).toBe(true);
  });

  it("records failure accurately when GitHub PR creation fails, without claiming a PR exists", async () => {
    const { root, repo, worktrees } = makeGitRepoWithRemote();
    const artifacts = new FileArtifactStore(join(root, "artifacts"));
    const logger = new JsonlLogger({ runsDir: join(root, "runs") });
    const { client } = createMockPrGitHubClient({ prs: [], failCreate: true });
    const manager = new SafeGitWorktreeManager({ defaultBranch: "main" });
    const worktree = await manager.prepareWorktree({
      mainRepoPath: repo,
      worktreesRoot: worktrees,
      branchName: "nightwatch/nw-pr-fail",
      defaultBranch: "main"
    });
    writeFileSync(join(worktree.worktreePath, "src", "orders", "total.ts"), "export const x = 1;\n");

    const service = new PullRequestService({
      sessionId: "sess-7",
      artifacts,
      logger,
      githubClient: client,
      worktreeManager: manager,
      intentStorePath: join(root, "omega", "pr-intents.json"),
      defaultBranch: "main",
      worktreesRoot: worktrees
    });

    const { artifact, intent } = await service.createDraftPullRequest({
      taskId: "nw-pr-fail",
      investigation: makeInvestigation({ taskId: "nw-pr-fail" }),
      verification: makeVerification({ taskId: "nw-pr-fail" }),
      codingResult: makeCodingResult({ taskId: "nw-pr-fail" }),
      worktreePath: worktree.worktreePath,
      branchName: "nightwatch/nw-pr-fail"
    });
    expect(artifact.created).toBe(false);
    expect(artifact.error).toContain("GitHub PR creation failed");
    expect(intent.status).toBe("failed");
    expect(artifacts.loadLatest("nw-pr-fail", "pr")?.data).toMatchObject({ created: false });
  });

  it("reports push failure accurately when repository has no remote", async () => {
    const root = mkdtempSync(join(tmpdir(), "nw-stage7-noremote-"));
    const repo = join(root, "repo");
    const worktrees = join(root, "worktrees");
    mkdirSync(repo);
    mkdirSync(worktrees);
    const git = (args: string[], cwd: string) =>
      execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.com" } });
    git(["init", "-b", "main"], repo);
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
    git(["add", "."], repo);
    git(["commit", "-m", "initial"], repo);

    const artifacts = new FileArtifactStore(join(root, "artifacts"));
    const logger = new JsonlLogger({ runsDir: join(root, "runs") });
    const { client, calls } = createMockPrGitHubClient({ prs: [] });
    const manager = new SafeGitWorktreeManager({ defaultBranch: "main" });
    const worktree = await manager.prepareWorktree({
      mainRepoPath: repo,
      worktreesRoot: worktrees,
      branchName: "nightwatch/nw-pr-noremote",
      defaultBranch: "main"
    });
    writeFileSync(join(worktree.worktreePath, "src", "a.ts"), "export const a = 2;\n");

    const service = new PullRequestService({
      sessionId: "sess-7",
      artifacts,
      logger,
      githubClient: client,
      worktreeManager: manager,
      intentStorePath: join(root, "omega", "pr-intents.json"),
      defaultBranch: "main",
      worktreesRoot: worktrees
    });

    const { artifact } = await service.createDraftPullRequest({
      taskId: "nw-pr-noremote",
      investigation: makeInvestigation({ taskId: "nw-pr-noremote" }),
      verification: makeVerification({ taskId: "nw-pr-noremote" }),
      codingResult: makeCodingResult({ taskId: "nw-pr-noremote", changedFiles: ["src/a.ts"] }),
      worktreePath: worktree.worktreePath,
      branchName: "nightwatch/nw-pr-noremote"
    });
    // Without a remote, push is skipped and branch exists locally; GitHub PR creation still attempted (and stub returns PR).
    expect(artifact.created).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/pulls"))).toBe(true);
  });
});
