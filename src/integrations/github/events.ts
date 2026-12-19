import { deterministicTaskId } from "../../agents/contracts.js";
import type { DiscoveredTask } from "../../shared/domain.js";
import type { GitHubWorkflowJob, GitHubWorkflowRun } from "./types.js";

const HIGH_RISK_JOB_PATTERN = /(deploy|release|publish|migrat|auth|secur|infra|provision)/i;

export interface NormalizeWorkflowFailureInput {
  repositoryId: string;
  repositoryFullName: string;
  defaultBranch: string;
  run: GitHubWorkflowRun;
  failedJobs: GitHubWorkflowJob[];
  detectedAt?: string;
}

export function classifyWorkflowSeverity(
  run: GitHubWorkflowRun,
  failedJobs: GitHubWorkflowJob[],
  defaultBranch: string
): "critical" | "high" | "medium" | "low" {
  const onDefaultBranch = run.headBranch === defaultBranch;
  if (run.conclusion === "startup_failure") return "critical";
  if (onDefaultBranch && run.conclusion === "failure") return "high";
  if (run.conclusion === "timed_out") return "high";
  if (failedJobs.some((job) => HIGH_RISK_JOB_PATTERN.test(job.name))) return "high";
  return "medium";
}

export function classifyWorkflowInitialRisk(
  run: GitHubWorkflowRun,
  failedJobs: GitHubWorkflowJob[]
): "low" | "medium" | "high" | "prohibited" {
  const names = [run.name ?? "", ...failedJobs.map((job) => job.name)].join(" ");
  if (/(production|prod-deploy|release-production)/i.test(names)) return "prohibited";
  if (HIGH_RISK_JOB_PATTERN.test(names)) return "high";
  return "low";
}

export function workflowFailureExternalReference(run: GitHubWorkflowRun, job?: GitHubWorkflowJob): string {
  const attempt = run.runAttempt ?? 1;
  return job ? `run:${run.id}:attempt:${attempt}:job:${job.id}` : `run:${run.id}:attempt:${attempt}`;
}

export interface ParsedWorkflowExternalReference {
  runId: number;
  attempt?: number;
  jobId?: number;
}

export function parseWorkflowExternalReference(
  externalReference: string
): ParsedWorkflowExternalReference | undefined {
  const match = /^run:(\d+)(?::attempt:(\d+))?(?::job:(\d+))?$/.exec(externalReference.trim());
  if (!match) return undefined;
  const runId = Number(match[1]);
  if (!Number.isFinite(runId)) return undefined;
  return {
    runId,
    ...(match[2] ? { attempt: Number(match[2]) } : {}),
    ...(match[3] ? { jobId: Number(match[3]) } : {})
  };
}

export function normalizeWorkflowFailure(
  input: NormalizeWorkflowFailureInput
): DiscoveredTask {
  const { run, failedJobs } = input;
  const failedSteps = failedJobs.flatMap((job) =>
    job.steps
      .filter((step) => step.conclusion === "failure" || step.conclusion === "timed_out")
      .map((step) => `${job.name} / ${step.name}`)
  );
  const primaryJob = failedJobs[0];
  const externalReference = workflowFailureExternalReference(run, primaryJob);
  const taskId = deterministicTaskId({
    repositoryFullName: input.repositoryFullName,
    source: "github_actions",
    externalReference
  });
  const workflowLabel = run.name ?? `workflow-${run.workflowId ?? "unknown"}`;
  const title = primaryJob
    ? `CI failure: ${workflowLabel} — ${primaryJob.name}`
    : `CI failure: ${workflowLabel}`;
  const failureSummary = [
    `Workflow run #${run.id} (attempt ${run.runAttempt ?? 1}) concluded "${run.conclusion ?? "unknown"}" on branch "${run.headBranch ?? "unknown"}".`,
    failedSteps.length > 0 ? `Failed steps: ${failedSteps.join("; ")}.` : "",
    failedJobs.length > 0
      ? `Failed jobs: ${failedJobs.map((job) => `${job.name} (${job.htmlUrl ?? job.id})`).join(", ")}.`
      : "No failed job metadata was available."
  ]
    .filter(Boolean)
    .join(" ");

  const evidenceRefs = [
    run.htmlUrl,
    ...failedJobs.map((job) => job.htmlUrl).filter((url): url is string => Boolean(url))
  ];

  return {
    taskId,
    repositoryId: input.repositoryId,
    source: "github_actions",
    externalReference,
    title,
    failureSummary,
    evidenceRefs,
    severity: classifyWorkflowSeverity(run, failedJobs, input.defaultBranch),
    initialRisk: classifyWorkflowInitialRisk(run, failedJobs),
    detectedAt: input.detectedAt ?? new Date().toISOString()
  };
}

export function normalizeWorkflowFailures(input: {
  repositoryId: string;
  repositoryFullName: string;
  defaultBranch: string;
  runs: GitHubWorkflowRun[];
  jobsByRunId: Record<number, GitHubWorkflowJob[]>;
  detectedAt?: string;
}): DiscoveredTask[] {
  const tasks: DiscoveredTask[] = [];
  for (const run of input.runs) {
    if (
      run.conclusion !== "failure" &&
      run.conclusion !== "timed_out" &&
      run.conclusion !== "startup_failure"
    ) {
      continue;
    }
    const jobs = input.jobsByRunId[run.id] ?? [];
    const failedJobs = jobs.filter(
      (job) => job.conclusion === "failure" || job.conclusion === "timed_out"
    );
    tasks.push(
      normalizeWorkflowFailure({
        repositoryId: input.repositoryId,
        repositoryFullName: input.repositoryFullName,
        defaultBranch: input.defaultBranch,
        run,
        failedJobs,
        ...(input.detectedAt ? { detectedAt: input.detectedAt } : {})
      })
    );
  }
  return tasks;
}
