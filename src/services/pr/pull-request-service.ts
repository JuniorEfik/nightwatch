import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GitHubClient } from "../../integrations/github/client.js";
import { branchNameForTask, SafeGitWorktreeManager } from "../../integrations/github/worktree.js";
import type { ArtifactStore, PullRequestArtifact } from "../../orchestration/artifacts.js";
import type { JsonlLogger } from "../../logging/logger.js";
import type {
  CodingResult,
  DiscoveredTask,
  InvestigationReport,
  VerificationReport
} from "../../shared/domain.js";
import { FilePrIntentStore, type PrIntentRecord } from "./pr-intent-store.js";
import { buildPullRequestBody, buildPullRequestTitle } from "../reporting/pr-body.js";

export interface PullRequestServiceOptions {
  sessionId: string;
  artifacts: ArtifactStore;
  logger: JsonlLogger;
  githubClient: GitHubClient;
  worktreeManager: SafeGitWorktreeManager;
  intentStorePath: string;
  defaultBranch: string;
  worktreesRoot: string;
  baseBranch?: string;
  now?: () => Date;
}

export interface CreateDraftPrInput {
  taskId: string;
  task?: DiscoveredTask;
  investigation: InvestigationReport;
  verification: VerificationReport;
  codingResult: CodingResult;
  worktreePath?: string;
  branchName?: string;
}

export interface PullRequestExecutionResult {
  artifact: PullRequestArtifact;
  intent: PrIntentRecord;
}

export class PullRequestService {
  private readonly options: PullRequestServiceOptions;
  private readonly intentStore: FilePrIntentStore;
  private readonly now: () => Date;

  constructor(options: PullRequestServiceOptions) {
    this.options = options;
    this.intentStore = new FilePrIntentStore(options.intentStorePath);
    this.now = options.now ?? (() => new Date());
  }

  private logEvent(
    taskId: string,
    eventType: string,
    operation: string,
    result: "started" | "succeeded" | "failed" | "blocked" | "recovered",
    extra: Record<string, unknown> = {}
  ): void {
    this.options.logger.logEvent({
      sessionId: this.options.sessionId,
      taskId,
      agent: "orchestrator",
      eventType,
      operation,
      result,
      ...extra
    });
  }

  /**
   * Reconcile an existing PR on GitHub for a task's branch (used after crashes during PR creation,
   * and by the workflow's reconcile_pr_intent step).
   */
  async reconcileExistingPr(taskId: string, branchName?: string): Promise<PullRequestArtifact | undefined> {
    const intent = this.intentStore.get(taskId);
    const resolvedBranch = branchName ?? intent?.branchName ?? branchNameForTask(taskId);
    let existingPrs;
    try {
      existingPrs = await this.options.githubClient.listPullRequestsForBranch(resolvedBranch);
    } catch (error) {
      this.logEvent(
        taskId,
        "pr.reconcile_failed",
        `Reconciling PRs for branch ${resolvedBranch}`,
        "failed",
        { error: error instanceof Error ? error.message : String(error) }
      );
      return undefined;
    }
    // Only an OPEN PR counts as an existing PR to reconcile; a closed/merged PR on the same
    // branch must not block creating a fresh draft PR for a new remediation attempt.
    const pr = existingPrs.find((p) => p.state === "open");
    if (!pr) return undefined;

    const artifact: PullRequestArtifact = {
      taskId,
      created: true,
      githubPrId: String(pr.id),
      githubPrNumber: pr.number,
      githubPrUrl: pr.htmlUrl,
      branchName: resolvedBranch
    };
    this.options.artifacts.save(taskId, "pr", artifact);
    if (intent) {
      this.intentStore.save({
        ...intent,
        status: "draft",
        githubPrId: artifact.githubPrId,
        githubPrNumber: pr.number,
        githubPrUrl: pr.htmlUrl,
        updatedAt: this.now().toISOString(),
        error: undefined
      });
    }
    this.logEvent(
      taskId,
      "pr.reconciled",
      `Confirmed existing PR #${pr.number} for branch ${resolvedBranch}`,
      "recovered",
      { metadata: { githubPrNumber: pr.number, githubPrUrl: pr.htmlUrl } }
    );
    return artifact;
  }

  async createDraftPullRequest(input: CreateDraftPrInput): Promise<PullRequestExecutionResult> {
    const taskId = input.taskId;
    const branchName = input.branchName ?? branchNameForTask(taskId);
    const baseBranch = this.options.baseBranch ?? this.options.defaultBranch;
    const startedAt = Date.now();

    // 1. Reconcile first: never duplicate a PR if one already exists on GitHub for this branch.
    const existing = await this.reconcileExistingPr(taskId, branchName);
    if (existing) {
      const intent = this.intentStore.get(taskId) ?? this.buildIntent(input, branchName, baseBranch);
      return { artifact: existing, intent };
    }

    // 2. Persist intent BEFORE any external GitHub call.
    const title = buildPullRequestTitle({ taskId, investigation: input.investigation });
    const body = buildPullRequestBody({
      taskId,
      ...(input.task ? { task: input.task } : {}),
      investigation: input.investigation,
      codingResult: input.codingResult,
      verification: input.verification
    });
    const intent = this.buildIntent(input, branchName, baseBranch, title, body);
    this.intentStore.save(intent);
    this.logEvent(taskId, "pr.intent_recorded", `Recorded PR intent for branch ${branchName}`, "started", {
      metadata: { branchName, baseBranch }
    });

    // 3. Ensure commit + push on the isolated branch.
    try {
      const worktreePath = input.worktreePath;
      if (worktreePath) {
        const commitMessage = `fix: nightwatch remediation for ${taskId}`;
        const commit = await this.options.worktreeManager.commitFiles(
          worktreePath,
          input.codingResult.changedFiles,
          commitMessage
        );
        this.logEvent(
          taskId,
          "pr.commit",
          commit.committed ? `Committed ${input.codingResult.changedFiles.length} file(s) (${commit.commitSha.slice(0, 12)})` : "Changes already committed; reusing HEAD",
          "succeeded",
          { metadata: { commitSha: commit.commitSha, committed: commit.committed } }
        );
        const hasRemote = await this.options.worktreeManager.hasRemote(worktreePath);
        if (hasRemote) {
          await this.options.worktreeManager.pushBranch(worktreePath, branchName);
          this.logEvent(taskId, "pr.push", `Pushed branch ${branchName} to origin`, "succeeded");
        } else {
          this.logEvent(
            taskId,
            "pr.push_skipped",
            "No git remote configured; branch remains committed locally",
            "blocked"
          );
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedIntent: PrIntentRecord = {
        ...intent,
        status: "failed",
        error: `Git commit/push failed: ${message}`,
        updatedAt: this.now().toISOString()
      };
      this.intentStore.save(failedIntent);
      const artifact: PullRequestArtifact = { taskId, created: false, error: failedIntent.error, branchName };
      this.options.artifacts.save(taskId, "pr", artifact);
      this.logEvent(taskId, "pr.failed", "Commit/push failed", "failed", { error: message });
      return { artifact, intent: failedIntent };
    }

    // 4. Create the draft PR (GitHub client is idempotent: reuses an open PR on the branch).
    try {
      const pr = await this.options.githubClient.createDraftPullRequest({
        title,
        head: branchName,
        base: baseBranch,
        body
      });

      const artifact: PullRequestArtifact = {
        taskId,
        created: true,
        githubPrId: String(pr.id),
        githubPrNumber: pr.number,
        githubPrUrl: pr.htmlUrl,
        branchName
      };
      this.options.artifacts.save(taskId, "pr", artifact);
      const confirmedIntent: PrIntentRecord = {
        ...intent,
        status: "draft",
        githubPrId: artifact.githubPrId,
        githubPrNumber: pr.number,
        githubPrUrl: pr.htmlUrl,
        updatedAt: this.now().toISOString()
      };
      this.intentStore.save(confirmedIntent);
      this.logEvent(
        taskId,
        "pr.created",
        `Created draft PR #${pr.number}: ${pr.htmlUrl}`,
        "succeeded",
        {
          durationMs: Date.now() - startedAt,
          metadata: { githubPrNumber: pr.number, githubPrUrl: pr.htmlUrl, draft: pr.draft }
        }
      );
      return { artifact, intent: confirmedIntent };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedIntent: PrIntentRecord = {
        ...intent,
        status: "failed",
        error: `GitHub PR creation failed: ${message}`,
        updatedAt: this.now().toISOString()
      };
      this.intentStore.save(failedIntent);
      const artifact: PullRequestArtifact = { taskId, created: false, error: failedIntent.error, branchName };
      this.options.artifacts.save(taskId, "pr", artifact);
      this.logEvent(taskId, "pr.failed", "GitHub PR creation failed", "failed", { error: message });
      return { artifact, intent: failedIntent };
    }
  }

  private buildIntent(
    input: CreateDraftPrInput,
    branchName: string,
    baseBranch: string,
    title?: string,
    body?: string
  ): PrIntentRecord {
    const resolvedTitle = title ?? buildPullRequestTitle({ taskId: input.taskId, investigation: input.investigation });
    const resolvedBody =
      body ??
      buildPullRequestBody({
        taskId: input.taskId,
        ...(input.task ? { task: input.task } : {}),
        investigation: input.investigation,
        codingResult: input.codingResult,
        verification: input.verification
      });
    const timestamp = this.now().toISOString();
    return {
      taskId: input.taskId,
      branchName,
      baseBranch,
      title: resolvedTitle,
      body: resolvedBody,
      status: "intent_recorded",
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }
}

export function writePrBodyArtifact(baseDir: string, taskId: string, body: string): string {
  const filePath = join(baseDir, "pr", `${sanitizeSegment(taskId)}.md`);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, body, "utf8");
  return filePath;
}

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid artifact path segment: "${value}"`);
  }
  return cleaned;
}
