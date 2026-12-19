import { deterministicTaskId } from "../../agents/contracts.js";
import type { DiscoveredTask, RiskLevel, Severity } from "../../shared/domain.js";
import { isForbiddenRepoPath } from "../../security/path-validator.js";
import type { TaskDedupeStore } from "../github/poller.js";
import type { SonarQubeClient } from "./client.js";
import type { SonarIssue } from "./types.js";

export interface SonarQubePollerOptions {
  client: SonarQubeClient;
  dedupeStore: TaskDedupeStore;
  repositoryId: string;
  repositoryFullName: string;
  maxIssues?: number;
  now?: () => Date;
}

export function sonarSeverityToTaskSeverity(severity: SonarIssue["severity"]): Severity {
  switch (severity) {
    case "BLOCKER":
      return "critical";
    case "CRITICAL":
      return "high";
    case "MAJOR":
      return "medium";
    case "MINOR":
    case "INFO":
      return "low";
  }
}

export function sonarIssueInitialRisk(issue: SonarIssue): RiskLevel {
  if (issue.type === "VULNERABILITY" || issue.type === "SECURITY_HOTSPOT") {
    return "high";
  }
  if (issue.filePath && isForbiddenRepoPath(issue.filePath)) {
    return "high";
  }
  if (issue.type === "BUG" && (issue.severity === "BLOCKER" || issue.severity === "CRITICAL")) {
    return "medium";
  }
  return "low";
}

export function normalizeSonarIssue(input: {
  repositoryId: string;
  repositoryFullName: string;
  issue: SonarIssue;
  detectedAt?: string;
}): DiscoveredTask {
  const { issue } = input;
  const externalReference = `sonar:${issue.key}`;
  const taskId = deterministicTaskId({
    repositoryFullName: input.repositoryFullName,
    source: "sonarqube",
    externalReference
  });
  const location = issue.filePath
    ? `${issue.filePath}${issue.line ? `:${issue.line}` : ""}`
    : issue.component;
  const title = `SonarQube ${issue.type.toLowerCase().replace("_", " ")}: ${issue.rule} in ${location}`;
  const failureSummary = [
    `${issue.severity} ${issue.type} (${issue.rule}): ${issue.message}`,
    `Location: ${location}`,
    `Status: ${issue.status}`
  ].join(" ");
  const evidenceRefs = [`${input.repositoryFullName}@${issue.key}`, ...(issue.htmlUrl ? [issue.htmlUrl] : [])];

  return {
    taskId,
    repositoryId: input.repositoryId,
    source: "sonarqube",
    externalReference,
    title,
    failureSummary,
    evidenceRefs,
    severity: sonarSeverityToTaskSeverity(issue.severity),
    initialRisk: sonarIssueInitialRisk(issue),
    detectedAt: input.detectedAt ?? new Date().toISOString()
  };
}

export class SonarQubeEventPoller {
  private readonly client: SonarQubeClient;
  private readonly dedupeStore: TaskDedupeStore;
  private readonly repositoryId: string;
  private readonly repositoryFullName: string;
  private readonly maxIssues: number;
  private readonly now: () => Date;

  constructor(options: SonarQubePollerOptions) {
    this.client = options.client;
    this.dedupeStore = options.dedupeStore;
    this.repositoryId = options.repositoryId;
    this.repositoryFullName = options.repositoryFullName;
    this.maxIssues = options.maxIssues ?? 20;
    this.now = options.now ?? (() => new Date());
  }

  async poll(): Promise<{ polledAt: string; discoveredTasks: DiscoveredTask[]; skippedDuplicates: number }> {
    const polledAt = this.now().toISOString();
    const { issues } = await this.client.listOpenIssues({
      types: ["BUG", "VULNERABILITY", "CODE_SMELL"],
      pageSize: this.maxIssues
    });

    const discoveredTasks: DiscoveredTask[] = [];
    let skippedDuplicates = 0;
    for (const issue of issues.slice(0, this.maxIssues)) {
      const task = normalizeSonarIssue({
        repositoryId: this.repositoryId,
        repositoryFullName: this.repositoryFullName,
        issue,
        detectedAt: polledAt
      });
      const processed = await this.dedupeStore.hasProcessed(
        task.repositoryId,
        task.source,
        task.externalReference
      );
      if (processed) {
        skippedDuplicates += 1;
        continue;
      }
      await this.dedupeStore.recordDiscovered(task);
      discoveredTasks.push(task);
    }

    return { polledAt, discoveredTasks, skippedDuplicates };
  }
}
