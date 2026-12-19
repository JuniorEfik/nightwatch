import { z } from "zod";

export const GitHubRepositoryMetadataSchema = z.object({
  id: z.number(),
  fullName: z.string(),
  defaultBranch: z.string(),
  private: z.boolean(),
  htmlUrl: z.string().url(),
  archived: z.boolean().optional(),
  disabled: z.boolean().optional()
});
export type GitHubRepositoryMetadata = z.infer<typeof GitHubRepositoryMetadataSchema>;

export const GitHubWorkflowRunSchema = z.object({
  id: z.number(),
  name: z.string().nullable().optional(),
  displayTitle: z.string().optional(),
  event: z.string().optional(),
  status: z.string(),
  conclusion: z.string().nullable().optional(),
  headBranch: z.string().nullable().optional(),
  headSha: z.string().optional(),
  htmlUrl: z.string().url(),
  createdAt: z.string(),
  updatedAt: z.string(),
  runAttempt: z.number().optional(),
  workflowId: z.number().optional()
});
export type GitHubWorkflowRun = z.infer<typeof GitHubWorkflowRunSchema>;

export const GitHubWorkflowJobSchema = z.object({
  id: z.number(),
  runId: z.number(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable().optional(),
  htmlUrl: z.string().url().optional(),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
  steps: z
    .array(
      z.object({
        number: z.number(),
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable().optional()
      })
    )
    .default([])
});
export type GitHubWorkflowJob = z.infer<typeof GitHubWorkflowJobSchema>;

export const GitHubBranchSchema = z.object({
  name: z.string(),
  commitSha: z.string(),
  protected: z.boolean().default(false)
});
export type GitHubBranch = z.infer<typeof GitHubBranchSchema>;

export const GitHubPullRequestSchema = z.object({
  id: z.number(),
  number: z.number().int(),
  htmlUrl: z.string().url(),
  state: z.string(),
  draft: z.boolean(),
  headRef: z.string(),
  baseRef: z.string(),
  title: z.string()
});
export type GitHubPullRequest = z.infer<typeof GitHubPullRequestSchema>;

export interface GitHubRateLimitInfo {
  remaining: number;
  resetAt: Date;
  retryAfterSeconds?: number;
}

export class GitHubApiError extends Error {
  readonly status: number;
  readonly operation: string;
  readonly rateLimit?: GitHubRateLimitInfo;
  readonly retryable: boolean;

  constructor(options: {
    message: string;
    status: number;
    operation: string;
    rateLimit?: GitHubRateLimitInfo;
    retryable: boolean;
  }) {
    super(options.message);
    this.name = "GitHubApiError";
    this.status = options.status;
    this.operation = options.operation;
    this.rateLimit = options.rateLimit;
    this.retryable = options.retryable;
  }
}
