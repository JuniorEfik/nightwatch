import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Octokit } from "@octokit/rest";
import { describe, expect, it } from "vitest";
import { createGitHubClient, GitHubAuthError, authConfigFromEnv } from "@/integrations/github/auth.js";
import { GitHubClient, parseRateLimitFromError } from "@/integrations/github/client.js";
import {
  classifyWorkflowInitialRisk,
  classifyWorkflowSeverity,
  normalizeWorkflowFailure,
  normalizeWorkflowFailures
} from "@/integrations/github/events.js";
import { GitHubEventPoller } from "@/integrations/github/poller.js";
import {
  SafeGitWorktreeManager,
  WorktreeError,
  assertSafeRemediationBranchName,
  branchNameForTask
} from "@/integrations/github/worktree.js";
import { FileTaskDedupeStore, PostgresTaskDedupeStore } from "@/services/task/task-store.js";
import { GitHubApiError, type GitHubWorkflowJob, type GitHubWorkflowRun } from "@/integrations/github/types.js";
import { deterministicTaskId } from "@/agents/contracts.js";

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function createMockOctokit(handler: (url: string, init: RequestInit) => Response | Promise<Response>, calls: FetchCall[]) {
  const fakeFetch = async (input: unknown, init: RequestInit = {}) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as { url: string }).url;
    calls.push({
      url,
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers).entries())
    });
    return handler(url, init);
  };
  return new Octokit({ auth: "test-token", request: { fetch: fakeFetch as typeof fetch } });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-ratelimit-remaining": "5000", ...headers }
  });
}

const sampleRun: GitHubWorkflowRun = {
  id: 1001,
  name: "CI",
  displayTitle: "Fix order total",
  event: "push",
  status: "completed",
  conclusion: "failure",
  headBranch: "main",
  headSha: "abc123",
  htmlUrl: "https://github.com/acme/demo/actions/runs/1001",
  createdAt: "2026-12-18T01:00:00Z",
  updatedAt: "2026-12-18T01:02:00Z",
  runAttempt: 1,
  workflowId: 42
};

const sampleJob: GitHubWorkflowJob = {
  id: 5001,
  runId: 1001,
  name: "test",
  status: "completed",
  conclusion: "failure",
  htmlUrl: "https://github.com/acme/demo/actions/runs/1001/job/5001",
  steps: [
    { number: 1, name: "Checkout", status: "completed", conclusion: "success" },
    { number: 2, name: "Run unit tests", status: "completed", conclusion: "failure" }
  ]
};

describe("Stage 3 — GitHub authentication and client", () => {
  it("validates auth configuration and creates a client from a PAT or GitHub App config", () => {
    expect(() => createGitHubClient({ auth: {} })).toThrow(GitHubAuthError);
    const patClient = createGitHubClient({ auth: { token: "ghp_test_token" } });
    expect(patClient.rest.repos.get).toBeTypeOf("function");

    const appClient = createGitHubClient({
      auth: {
        appId: "123",
        installationId: "456",
        privateKey: "-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----"
      }
    });
    expect(appClient.rest.actions.listWorkflowRunsForRepo).toBeTypeOf("function");

    const fromEnv = authConfigFromEnv({
      GITHUB_TOKEN: "ghp_abc",
      GITHUB_APP_ID: "1",
      GITHUB_APP_INSTALLATION_ID: "2",
      GITHUB_APP_PRIVATE_KEY: "key"
    });
    expect(fromEnv.token).toBe("ghp_abc");
    expect(fromEnv.appId).toBe("1");
  });

  it("retrieves repository metadata, branches, workflow runs, failed jobs, and logs via Octokit", async () => {
    const calls: FetchCall[] = [];
    const octokit = createMockOctokit((url) => {
      if (url.includes("/repos/acme/demo/branches")) {
        return jsonResponse([{ name: "main", commit: { sha: "abc123" }, protected: true }]);
      }
      if (url.includes("/actions/runs/1001/jobs")) {
        return jsonResponse({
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
        });
      }
      if (url.includes("/actions/runs")) {
        return jsonResponse({
          workflow_runs: [
            {
              id: 1001,
              name: "CI",
              display_title: "Fix order total",
              event: "push",
              status: "completed",
              conclusion: "failure",
              head_branch: "main",
              head_sha: "abc123",
              html_url: "https://github.com/acme/demo/actions/runs/1001",
              created_at: "2026-12-18T01:00:00Z",
              updated_at: "2026-12-18T01:02:00Z",
              run_attempt: 1,
              workflow_id: 42
            }
          ]
        });
      }
      if (url.includes("/actions/jobs/5001/logs")) {
        return new Response("line1\nError: expected 95 got 96\n", {
          status: 200,
          headers: { "content-type": "text/plain" }
        });
      }
      return jsonResponse({ id: 99, full_name: "acme/demo", default_branch: "main", private: false, html_url: "https://github.com/acme/demo", archived: false });
    }, calls);

    const client = new GitHubClient({ octokit, owner: "acme", repo: "demo" });
    const metadata = await client.getRepositoryMetadata();
    expect(metadata.fullName).toBe("acme/demo");
    expect(metadata.defaultBranch).toBe("main");

    const branches = await client.listRepositoryBranches();
    expect(branches).toEqual([{ name: "main", commitSha: "abc123", protected: true }]);

    const failed = await client.listFailedWorkflowRuns();
    expect(failed).toHaveLength(1);
    expect(failed[0]?.id).toBe(1001);

    const jobs = await client.getFailedJobsForRun(1001);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.name).toBe("test");

    const logs = await client.downloadJobLogs(5001);
    expect(logs).toContain("expected 95 got 96");
    expect(calls.some((c) => c.url.includes("/repos/acme/demo/actions/runs"))).toBe(true);
  });

  it("retries rate-limited requests with backoff and raises structured GitHubApiError when exhausted", async () => {
    const calls: FetchCall[] = [];
    const sleeps: number[] = [];
    let attempt = 0;
    const octokit = createMockOctokit(() => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse(
          { message: "API rate limit exceeded" },
          403,
          { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 30) }
        );
      }
      return jsonResponse({ id: 99, full_name: "acme/demo", default_branch: "main", private: false, html_url: "https://github.com/acme/demo" });
    }, calls);

    const client = new GitHubClient({
      octokit,
      owner: "acme",
      repo: "demo",
      baseBackoffMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      }
    });
    const metadata = await client.getRepositoryMetadata();
    expect(metadata.fullName).toBe("acme/demo");
    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBeGreaterThan(0);

    const failingCalls: FetchCall[] = [];
    const failingOctokit = createMockOctokit(
      () =>
        jsonResponse(
          { message: "API rate limit exceeded" },
          403,
          { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 30) }
        ),
      failingCalls
    );
    const failingClient = new GitHubClient({
      octokit: failingOctokit,
      owner: "acme",
      repo: "demo",
      maxRetries: 1,
      baseBackoffMs: 1,
      sleep: async () => undefined
    });
    await expect(failingClient.getRepositoryMetadata()).rejects.toBeInstanceOf(GitHubApiError);
    expect(parseRateLimitFromError({ response: { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "100" } } })?.remaining).toBe(0);
  });

  it("refuses to create pull requests from the default branch and reuses existing open PRs", async () => {
    const calls: FetchCall[] = [];
    let listReturnsExisting = false;
    const octokit = createMockOctokit((url, init) => {
      if (url.includes("/pulls") && (init.method ?? "GET") === "GET") {
        return jsonResponse(
          listReturnsExisting
            ? [
                {
                  id: 7,
                  number: 12,
                  html_url: "https://github.com/acme/demo/pull/12",
                  state: "open",
                  draft: true,
                  head: { ref: "nightwatch/task-1" },
                  base: { ref: "main" },
                  title: "Nightwatch fix"
                }
              ]
            : []
        );
      }
      if (url.includes("/pulls") && init.method === "POST") {
        return jsonResponse(
          {
            id: 8,
            number: 13,
            html_url: "https://github.com/acme/demo/pull/13",
            state: "open",
            draft: true,
            head: { ref: "nightwatch/task-2" },
            base: { ref: "main" },
            title: "Nightwatch fix"
          },
          201
        );
      }
      return jsonResponse([]);
    }, calls);

    const client = new GitHubClient({ octokit, owner: "acme", repo: "demo" });
    await expect(
      client.createDraftPullRequest({ title: "Bad", head: "main", base: "main", body: "x" })
    ).rejects.toBeInstanceOf(GitHubApiError);

    const created = await client.createDraftPullRequest({
      title: "Nightwatch fix",
      head: "nightwatch/task-2",
      base: "main",
      body: "Evidence"
    });
    expect(created.draft).toBe(true);
    expect(created.number).toBe(13);

    listReturnsExisting = true;
    const reused = await client.createDraftPullRequest({
      title: "Nightwatch fix",
      head: "nightwatch/task-1",
      base: "main",
      body: "Evidence"
    });
    expect(reused.number).toBe(12);
  });
});

describe("Stage 3 — Event normalization and deduplication", () => {
  it("normalizes a failed workflow run into a deterministic engineering task", () => {
    const task = normalizeWorkflowFailure({
      repositoryId: "repo-uuid",
      repositoryFullName: "acme/demo",
      defaultBranch: "main",
      run: sampleRun,
      failedJobs: [sampleJob],
      detectedAt: "2026-12-18T02:00:00.000Z"
    });
    expect(task.taskId).toBe(
      deterministicTaskId({
        repositoryFullName: "acme/demo",
        source: "github_actions",
        externalReference: "run:1001:attempt:1:job:5001"
      })
    );
    expect(task.source).toBe("github_actions");
    expect(task.severity).toBe("high");
    expect(task.initialRisk).toBe("low");
    expect(task.title).toContain("CI");
    expect(task.failureSummary).toContain("Run unit tests");
    expect(task.evidenceRefs).toContain(sampleRun.htmlUrl);

    const second = normalizeWorkflowFailure({
      repositoryId: "repo-uuid",
      repositoryFullName: "acme/demo",
      defaultBranch: "main",
      run: { ...sampleRun, runAttempt: 2 },
      failedJobs: [sampleJob]
    });
    expect(second.taskId).not.toBe(task.taskId);
  });

  it("classifies severity and initial risk for protected/high-risk workflows", () => {
    expect(classifyWorkflowSeverity({ ...sampleRun, conclusion: "startup_failure" }, [], "main")).toBe("critical");
    expect(classifyWorkflowSeverity({ ...sampleRun, headBranch: "feature/x", conclusion: "failure" }, [], "main")).toBe("medium");
    expect(
      classifyWorkflowInitialRisk(sampleRun, [{ ...sampleJob, name: "deploy-production" }])
    ).toBe("prohibited");
    expect(
      classifyWorkflowInitialRisk(sampleRun, [{ ...sampleJob, name: "lint" }])
    ).toBe("low");
  });

  it("normalizes multiple runs and skips non-failure conclusions", () => {
    const tasks = normalizeWorkflowFailures({
      repositoryId: "repo-uuid",
      repositoryFullName: "acme/demo",
      defaultBranch: "main",
      runs: [sampleRun, { ...sampleRun, id: 1002, conclusion: "success", htmlUrl: "https://github.com/acme/demo/actions/runs/1002" }],
      jobsByRunId: { 1001: [sampleJob] }
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.externalReference).toContain("run:1001");
  });

  it("polls GitHub and deduplicates already-discovered failures", async () => {
    const calls: FetchCall[] = [];
    const octokit = createMockOctokit((url) => {
      if (url.includes("/actions/runs") && !url.includes("/jobs")) {
        return jsonResponse({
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
        });
      }
      if (url.includes("/jobs")) {
        return jsonResponse({
          jobs: [{ id: 5001, run_id: 1001, name: "test", status: "completed", conclusion: "failure", steps: [] }]
        });
      }
      return jsonResponse({});
    }, calls);

    const client = new GitHubClient({ octokit, owner: "acme", repo: "demo" });
    const dedupePath = join(mkdtempSync(join(tmpdir(), "nw-dedupe-")), "dedupe.json");
    const dedupeStore = new FileTaskDedupeStore(dedupePath);
    const poller = new GitHubEventPoller({
      client,
      dedupeStore,
      repositoryId: "repo-uuid",
      repositoryFullName: "acme/demo",
      defaultBranch: "main"
    });

    const first = await poller.poll();
    expect(first.discoveredTasks).toHaveLength(1);
    expect(first.skippedDuplicates).toBe(0);

    const second = await poller.poll();
    expect(second.discoveredTasks).toHaveLength(0);
    expect(second.skippedDuplicates).toBe(1);
    expect(PostgresTaskDedupeStore).toBeTypeOf("function");
  });
});

describe("Stage 3 — Safe git worktree and branch management", () => {
  it("enforces nightwatch/* branch naming and rejects protected refs", () => {
    expect(branchNameForTask("nw-abc123")).toBe("nightwatch/nw-abc123");
    expect(() => assertSafeRemediationBranchName("nightwatch/task-1")).not.toThrow();
    expect(() => assertSafeRemediationBranchName("main")).toThrow(WorktreeError);
    expect(() => assertSafeRemediationBranchName("master")).toThrow(WorktreeError);
    expect(() => assertSafeRemediationBranchName("refs/heads/main")).toThrow(WorktreeError);
    expect(() => assertSafeRemediationBranchName("nightwatch/a..b")).toThrow(WorktreeError);
    expect(() => assertSafeRemediationBranchName("feature/task-1")).toThrow(WorktreeError);
    expect(() => assertSafeRemediationBranchName("nightwatch/a;rm -rf")).toThrow(WorktreeError);
  });

  it("creates an isolated git worktree on a nightwatch/* branch and never modifies the main checkout branch", async () => {
    const root = mkdtempSync(join(tmpdir(), "nw-git-"));
    const repo = join(root, "repo");
    const worktrees = join(root, "worktrees");
    mkdirSync(repo);
    mkdirSync(worktrees);

    const git = (args: string[], cwd: string) =>
      execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" } });

    git(["init", "-b", "main"], repo);
    writeFileSync(join(repo, "README.md"), "# Demo\n");
    git(["add", "README.md"], repo);
    git(["commit", "-m", "initial"], repo);

    const manager = new SafeGitWorktreeManager({ defaultBranch: "main" });
    const context = await manager.prepareWorktree({
      mainRepoPath: repo,
      worktreesRoot: worktrees,
      branchName: "nightwatch/nw-abc123",
      defaultBranch: "main"
    });
    expect(context.branchName).toBe("nightwatch/nw-abc123");
    expect(context.baseRef).toBe("main");

    writeFileSync(join(context.worktreePath, "fix.ts"), "export const fixed = true;\n");
    const changed = await manager.listChangedFiles(context.worktreePath);
    expect(changed).toContain("fix.ts");

    const mainBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], repo).trim();
    expect(mainBranch).toBe("main");
    const mainStatus = git(["status", "--porcelain"], repo).trim();
    expect(mainStatus).toBe("");

    await expect(
      manager.prepareWorktree({
        mainRepoPath: repo,
        worktreesRoot: worktrees,
        branchName: "main",
        defaultBranch: "main"
      })
    ).rejects.toThrow(WorktreeError);
  });
});
