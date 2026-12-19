import { eq } from "drizzle-orm";
import type { Database } from "../../database/client.js";
import { pullRequests } from "../../database/schema/index.js";
import type { PullRequestArtifact } from "../../orchestration/artifacts.js";

export type PullRequestDbStatus = "intent_recorded" | "draft" | "open" | "closed" | "merged" | "failed";

export class PullRequestRecordStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async recordIntent(input: { taskId: string; branchName: string }): Promise<void> {
    await this.db
      .insert(pullRequests)
      .values({
        taskId: input.taskId,
        branchName: input.branchName,
        status: "intent_recorded"
      })
      .onConflictDoUpdate({
        target: pullRequests.taskId,
        set: { branchName: input.branchName, status: "intent_recorded" }
      });
  }

  async recordDraft(artifact: PullRequestArtifact): Promise<void> {
    const values = {
      taskId: artifact.taskId,
      branchName: artifact.branchName ?? "",
      status: "draft" as PullRequestDbStatus,
      githubPrId: artifact.githubPrId ?? null,
      githubPrNumber: artifact.githubPrNumber ?? null,
      githubPrUrl: artifact.githubPrUrl ?? null
    };
    await this.db
      .insert(pullRequests)
      .values(values)
      .onConflictDoUpdate({
        target: pullRequests.taskId,
        set: {
          branchName: values.branchName,
          status: values.status,
          githubPrId: values.githubPrId,
          githubPrNumber: values.githubPrNumber,
          githubPrUrl: values.githubPrUrl
        }
      });
  }

  async recordFailure(taskId: string, branchName: string): Promise<void> {
    await this.db
      .insert(pullRequests)
      .values({ taskId, branchName, status: "failed" })
      .onConflictDoUpdate({
        target: pullRequests.taskId,
        set: { branchName, status: "failed" }
      });
  }

  async getByTask(taskId: string) {
    const rows = await this.db
      .select()
      .from(pullRequests)
      .where(eq(pullRequests.taskId, taskId))
      .limit(1);
    return rows[0];
  }
}
