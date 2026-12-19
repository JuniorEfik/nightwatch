import type { DiscoveredTask, SentinelOutput } from "../../shared/domain.js";
import type { GitHubEventPoller } from "../../integrations/github/poller.js";
import type { SonarQubeEventPoller } from "../../integrations/sonarqube/events.js";
import type { ArtifactStore } from "../../orchestration/artifacts.js";
import type { JsonlLogger } from "../../logging/logger.js";
import { prioritizeTasks, type PrioritizedTask } from "./triage.js";

export interface SentinelMonitorOptions {
  sessionId: string;
  poller: GitHubEventPoller;
  sonarPoller?: SonarQubeEventPoller;
  artifacts: ArtifactStore;
  logger: JsonlLogger;
  maxPerCycle?: number;
  now?: () => Date;
}

export interface SentinelMonitorResult {
  polledAt: string;
  discoveredTasks: DiscoveredTask[];
  skippedDuplicates: number;
  prioritizedTasks: PrioritizedTask[];
  recommendedTasks: DiscoveredTask[];
}

export class SentinelMonitor {
  private readonly sessionId: string;
  private readonly poller: GitHubEventPoller;
  private readonly sonarPoller?: SonarQubeEventPoller;
  private readonly artifacts: ArtifactStore;
  private readonly logger: JsonlLogger;
  private readonly maxPerCycle: number;
  private readonly now: () => Date;

  constructor(options: SentinelMonitorOptions) {
    this.sessionId = options.sessionId;
    this.poller = options.poller;
    this.sonarPoller = options.sonarPoller;
    this.artifacts = options.artifacts;
    this.logger = options.logger;
    this.maxPerCycle = options.maxPerCycle ?? 5;
    this.now = options.now ?? (() => new Date());
  }

  async runCycle(): Promise<SentinelMonitorResult> {
    const startedAt = Date.now();
    const output: SentinelOutput = await this.poller.poll();

    let discoveredTasks: DiscoveredTask[] = [...output.discoveredTasks];
    let skippedDuplicates = output.skippedDuplicates;

    if (this.sonarPoller) {
      try {
        const sonarResult = await this.sonarPoller.poll();
        discoveredTasks = [...discoveredTasks, ...sonarResult.discoveredTasks];
        skippedDuplicates += sonarResult.skippedDuplicates;
      } catch (error) {
        this.logger.logEvent({
          sessionId: this.sessionId,
          agent: "sentinel",
          eventType: "sentinel.sonar_poll_failed",
          operation: "SonarQube issue polling failed; continuing with GitHub results",
          result: "failed",
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    this.logger.logEvent({
      sessionId: this.sessionId,
      agent: "sentinel",
      eventType: "sentinel.poll",
      operation: `Polled repository: discovered=${discoveredTasks.length}, skippedDuplicates=${skippedDuplicates}`,
      result: "succeeded",
      durationMs: Date.now() - startedAt
    });

    for (const task of discoveredTasks) {
      this.artifacts.save(task.taskId, "task", task);
      this.logger.logEvent({
        sessionId: this.sessionId,
        taskId: task.taskId,
        agent: "sentinel",
        eventType: "task.detected",
        operation: `${task.source} ${task.externalReference}: ${task.title}`,
        result: "succeeded",
        metadata: {
          severity: task.severity,
          initialRisk: task.initialRisk,
          evidenceRefs: task.evidenceRefs
        }
      });
    }

    const prioritizedTasks = prioritizeTasks(discoveredTasks, {
      maxPerCycle: this.maxPerCycle,
      now: this.now
    });

    return {
      polledAt: output.polledAt,
      discoveredTasks,
      skippedDuplicates,
      prioritizedTasks,
      recommendedTasks: prioritizedTasks
        .filter((entry) => entry.recommendedForInvestigation)
        .map((entry) => entry.task)
    };
  }
}
