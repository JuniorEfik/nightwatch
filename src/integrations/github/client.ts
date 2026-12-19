import type { Octokit } from "@octokit/rest";
import {
  GitHubApiError,
  GitHubBranchSchema,
  GitHubPullRequestSchema,
  GitHubRepositoryMetadataSchema,
  GitHubWorkflowJobSchema,
  GitHubWorkflowRunSchema,
  type GitHubBranch,
  type GitHubPullRequest,
  type GitHubRateLimitInfo,
  type GitHubRepositoryMetadata,
  type GitHubWorkflowJob,
  type GitHubWorkflowRun
} from "./types.js";

export interface GitHubClientOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  maxRetries?: number;
  baseBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxLogBytes?: number;
}

export interface WorkflowRunListOptions {
  branch?: string;
  event?: string;
  perPage?: number;
  page?: number;
  createdSince?: string;
}

export interface CreateDraftPullRequestInput {
  title: string;
  head: string;
  base: string;
  body: string;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const record = headers as Record<string, unknown>;
  const direct = record[name] ?? record[name.toLowerCase()];
  if (typeof direct === "string") return direct;
  if (typeof direct === "number") return String(direct);
  return undefined;
}

export function parseRateLimitFromError(error: unknown): GitHubRateLimitInfo | undefined {
  if (!error || typeof error !== "object") return undefined;
  const headers = (error as { response?: { headers?: unknown } }).response?.headers;
  const remainingRaw = getHeader(headers, "x-ratelimit-remaining");
  const resetRaw = getHeader(headers, "x-ratelimit-reset");
  const retryAfterRaw = getHeader(headers, "retry-after");
  if (remainingRaw === undefined && resetRaw === undefined && retryAfterRaw === undefined) {
    return undefined;
  }
  const remaining = remainingRaw !== undefined ? Number(remainingRaw) : 0;
  const resetSeconds = resetRaw !== undefined ? Number(resetRaw) : Math.floor(Date.now() / 1000) + 60;
  const retryAfterSeconds = retryAfterRaw !== undefined ? Number(retryAfterRaw) : undefined;
  return {
    remaining: Number.isFinite(remaining) ? remaining : 0,
    resetAt: new Date((Number.isFinite(resetSeconds) ? resetSeconds : Math.floor(Date.now() / 1000) + 60) * 1000),
    ...(retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)
      ? { retryAfterSeconds }
      : {})
  };
}

export class GitHubClient {
  private readonly octokit: Octokit;
  readonly owner: string;
  readonly repo: string;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly maxLogBytes: number;
  lastRateLimit?: GitHubRateLimitInfo;

  constructor(options: GitHubClientOptions) {
    if (!options.owner || !options.repo) {
      throw new Error("GitHubClient requires non-empty owner and repo");
    }
    this.octokit = options.octokit;
    this.owner = options.owner;
    this.repo = options.repo;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 1000;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.maxLogBytes = options.maxLogBytes ?? 512 * 1024;
  }

  private async withRetry<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        return await fn();
      } catch (error) {
        lastError = error;
        const status = (error as { status?: number }).status ?? 0;
        const rateLimit = parseRateLimitFromError(error);
        if (rateLimit) {
          this.lastRateLimit = rateLimit;
        }
        const retryable = status === 403 || status === 429 || status >= 500 || status === 0;
        if (!retryable || attempt === this.maxRetries) {
          throw this.normalizeError(error, operation, status, rateLimit);
        }
        let waitMs = this.baseBackoffMs * 2 ** attempt;
        if (rateLimit?.retryAfterSeconds !== undefined) {
          waitMs = rateLimit.retryAfterSeconds * 1000;
        } else if (rateLimit && rateLimit.remaining === 0) {
          waitMs = Math.max(1000, Math.min(60_000, rateLimit.resetAt.getTime() - this.now()));
        }
        await this.sleep(waitMs);
      }
    }
    throw this.normalizeError(lastError, operation, 0, undefined);
  }

  private normalizeError(
    error: unknown,
    operation: string,
    status: number,
    rateLimit: GitHubRateLimitInfo | undefined
  ): GitHubApiError {
    if (error instanceof GitHubApiError) return error;
    const message =
      error instanceof Error ? error.message : `Unknown GitHub API failure during ${operation}`;
    const retryable = status === 403 || status === 429 || status >= 500 || status === 0;
    return new GitHubApiError({
      message: `${operation} failed (${status || "network"}): ${message}`,
      status,
      operation,
      ...(rateLimit ? { rateLimit } : {}),
      retryable
    });
  }

  async getRepositoryMetadata(): Promise<GitHubRepositoryMetadata> {
    const response = await this.withRetry("getRepositoryMetadata", () =>
      this.octokit.rest.repos.get({ owner: this.owner, repo: this.repo })
    );
    return GitHubRepositoryMetadataSchema.parse({
      id: response.data.id,
      fullName: response.data.full_name,
      defaultBranch: response.data.default_branch,
      private: response.data.private,
      htmlUrl: response.data.html_url,
      archived: response.data.archived,
      disabled: response.data.disabled
    });
  }

  async listRepositoryBranches(perPage = 100): Promise<GitHubBranch[]> {
    const response = await this.withRetry("listRepositoryBranches", () =>
      this.octokit.rest.repos.listBranches({
        owner: this.owner,
        repo: this.repo,
        per_page: perPage
      })
    );
    return response.data.map((branch) =>
      GitHubBranchSchema.parse({
        name: branch.name,
        commitSha: branch.commit.sha,
        protected: Boolean(branch.protected)
      })
    );
  }

  async listWorkflowRuns(options: WorkflowRunListOptions = {}): Promise<GitHubWorkflowRun[]> {
    const response = await this.withRetry("listWorkflowRuns", () =>
      this.octokit.rest.actions.listWorkflowRunsForRepo({
        owner: this.owner,
        repo: this.repo,
        per_page: options.perPage ?? 30,
        page: options.page ?? 1,
        ...(options.branch ? { branch: options.branch } : {}),
        ...(options.event ? { event: options.event } : {}),
        ...(options.createdSince ? { created: `>=${options.createdSince}` } : {})
      })
    );
    return (response.data.workflow_runs ?? []).map((run) =>
      GitHubWorkflowRunSchema.parse({
        id: run.id,
        name: run.name ?? undefined,
        displayTitle: run.display_title ?? undefined,
        event: run.event ?? undefined,
        status: run.status ?? "unknown",
        conclusion: run.conclusion ?? null,
        headBranch: run.head_branch ?? null,
        headSha: run.head_sha ?? undefined,
        htmlUrl: run.html_url,
        createdAt: run.created_at,
        updatedAt: run.updated_at,
        runAttempt: run.run_attempt ?? undefined,
        workflowId: run.workflow_id ?? undefined
      })
    );
  }

  async listFailedWorkflowRuns(options: WorkflowRunListOptions = {}): Promise<GitHubWorkflowRun[]> {
    const runs = await this.listWorkflowRuns(options);
    return runs.filter((run) => run.conclusion === "failure" || run.conclusion === "timed_out" || run.conclusion === "startup_failure");
  }

  async listWorkflowRunJobs(runId: number): Promise<GitHubWorkflowJob[]> {
    const response = await this.withRetry("listWorkflowRunJobs", () =>
      this.octokit.rest.actions.listJobsForWorkflowRun({
        owner: this.owner,
        repo: this.repo,
        run_id: runId,
        per_page: 100
      })
    );
    return (response.data.jobs ?? []).map((job) =>
      GitHubWorkflowJobSchema.parse({
        id: job.id,
        runId: job.run_id,
        name: job.name,
        status: job.status,
        conclusion: job.conclusion ?? null,
        htmlUrl: job.html_url ?? undefined,
        startedAt: job.started_at ?? undefined,
        completedAt: job.completed_at ?? undefined,
        steps: (job.steps ?? []).map((step) => ({
          number: step.number,
          name: step.name,
          status: step.status,
          conclusion: step.conclusion ?? null
        }))
      })
    );
  }

  async getFailedJobsForRun(runId: number): Promise<GitHubWorkflowJob[]> {
    const jobs = await this.listWorkflowRunJobs(runId);
    return jobs.filter((job) => job.conclusion === "failure" || job.conclusion === "timed_out");
  }

  async downloadJobLogs(jobId: number): Promise<string> {
    const response = await this.withRetry("downloadJobLogs", () =>
      this.octokit.rest.actions.downloadJobLogsForWorkflowRun({
        owner: this.owner,
        repo: this.repo,
        job_id: jobId
      })
    );
    const raw = typeof response.data === "string" ? response.data : JSON.stringify(response.data);
    if (raw.length <= this.maxLogBytes) return raw;
    return `${raw.slice(0, this.maxLogBytes)}\n...[truncated ${raw.length - this.maxLogBytes} bytes]`;
  }

  async listPullRequestsForBranch(headBranch: string): Promise<GitHubPullRequest[]> {
    const response = await this.withRetry("listPullRequestsForBranch", () =>
      this.octokit.rest.pulls.list({
        owner: this.owner,
        repo: this.repo,
        head: `${this.owner}:${headBranch}`,
        state: "all",
        per_page: 30
      })
    );
    return response.data.map((pr) =>
      GitHubPullRequestSchema.parse({
        id: pr.id,
        number: pr.number,
        htmlUrl: pr.html_url,
        state: pr.state,
        draft: Boolean(pr.draft),
        headRef: pr.head.ref,
        baseRef: pr.base.ref,
        title: pr.title
      })
    );
  }

  async createDraftPullRequest(input: CreateDraftPullRequestInput): Promise<GitHubPullRequest> {
    if (input.head === this.repo || input.head === "main" || input.head === "master") {
      throw new GitHubApiError({
        message: `Refusing to create a pull request from default/protected branch "${input.head}"`,
        status: 422,
        operation: "createDraftPullRequest",
        retryable: false
      });
    }
    const existing = await this.listPullRequestsForBranch(input.head);
    const openPr = existing.find((pr) => pr.state === "open");
    if (openPr) {
      return openPr;
    }
    const response = await this.withRetry("createDraftPullRequest", () =>
      this.octokit.rest.pulls.create({
        owner: this.owner,
        repo: this.repo,
        title: input.title,
        head: input.head,
        base: input.base,
        body: input.body,
        draft: true
      })
    );
    return GitHubPullRequestSchema.parse({
      id: response.data.id,
      number: response.data.number,
      htmlUrl: response.data.html_url,
      state: response.data.state,
      draft: Boolean(response.data.draft),
      headRef: response.data.head.ref,
      baseRef: response.data.base.ref,
      title: response.data.title
    });
  }
}
