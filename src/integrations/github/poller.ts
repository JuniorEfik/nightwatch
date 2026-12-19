import type { DiscoveredTask, SentinelOutput } from "../../shared/domain.js";
import type { GitHubClient } from "./client.js";
import { normalizeWorkflowFailures } from "./events.js";
import type { GitHubWorkflowJob } from "./types.js";

export interface TaskDedupeStore {
  hasProcessed(repositoryId: string, source: string, externalReference: string): Promise<boolean>;
  recordDiscovered(task: DiscoveredTask): Promise<void>;
}

export interface GitHubPollerOptions {
  client: GitHubClient;
  dedupeStore: TaskDedupeStore;
  repositoryId: string;
  repositoryFullName: string;
  defaultBranch: string;
  lookbackLimit?: number;
  now?: () => Date;
}

export class GitHubEventPoller {
  private readonly client: GitHubClient;
  private readonly dedupeStore: TaskDedupeStore;
  private readonly repositoryId: string;
  private readonly repositoryFullName: string;
  private readonly defaultBranch: string;
  private readonly lookbackLimit: number;
  private readonly now: () => Date;

  constructor(options: GitHubPollerOptions) {
    this.client = options.client;
    this.dedupeStore = options.dedupeStore;
    this.repositoryId = options.repositoryId;
    this.repositoryFullName = options.repositoryFullName;
    this.defaultBranch = options.defaultBranch;
    this.lookbackLimit = options.lookbackLimit ?? 20;
    this.now = options.now ?? (() => new Date());
  }

  async poll(): Promise<SentinelOutput> {
    const polledAt = this.now().toISOString();
    const runs = await this.client.listFailedWorkflowRuns({ perPage: this.lookbackLimit });
    const selected = runs.slice(0, this.lookbackLimit);

    const jobsByRunId: Record<number, GitHubWorkflowJob[]> = {};
    for (const run of selected) {
      jobsByRunId[run.id] = await this.client.getFailedJobsForRun(run.id);
    }

    const normalized = normalizeWorkflowFailures({
      repositoryId: this.repositoryId,
      repositoryFullName: this.repositoryFullName,
      defaultBranch: this.defaultBranch,
      runs: selected,
      jobsByRunId,
      detectedAt: polledAt
    });

    const discoveredTasks: DiscoveredTask[] = [];
    let skippedDuplicates = 0;

    for (const task of normalized) {
      const alreadyProcessed = await this.dedupeStore.hasProcessed(
        task.repositoryId,
        task.source,
        task.externalReference
      );
      if (alreadyProcessed) {
        skippedDuplicates += 1;
        continue;
      }
      await this.dedupeStore.recordDiscovered(task);
      discoveredTasks.push(task);
    }

    return { polledAt, discoveredTasks, skippedDuplicates };
  }
}
