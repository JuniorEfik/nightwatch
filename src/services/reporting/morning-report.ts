import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ArtifactStore } from "../../orchestration/artifacts.js";
import type {
  BlockedArtifact,
  FailedArtifact,
  PullRequestArtifact
} from "../../orchestration/artifacts.js";
import type {
  CodingResult,
  InvestigationReport,
  VerificationReport
} from "../../shared/domain.js";

export const MorningReportSchema = z.object({
  session: z.object({
    id: z.string(),
    repositoryFullName: z.string(),
    status: z.string(),
    startedAt: z.string(),
    endedAt: z.string().nullable(),
    durationMinutes: z.number().int().nonnegative(),
    recoveryCount: z.number().int().nonnegative()
  }),
  executiveSummary: z.string(),
  counts: z.object({
    tasksInvestigated: z.number().int().nonnegative(),
    fixesVerified: z.number().int().nonnegative(),
    pullRequestsCreated: z.number().int().nonnegative(),
    unresolvedProblems: z.number().int().nonnegative(),
    blockedTasks: z.number().int().nonnegative(),
    failedTasks: z.number().int().nonnegative(),
    recoveryEvents: z.number().int().nonnegative()
  }),
  workCompleted: z.array(
    z.object({
      taskId: z.string(),
      title: z.string(),
      problemDescription: z.string(),
      filesChanged: z.array(z.string()),
      summary: z.string(),
      verifiedAt: z.string()
    })
  ),
  pullRequests: z.array(
    z.object({
      taskId: z.string(),
      number: z.number().int(),
      url: z.string(),
      branchName: z.string(),
      title: z.string().optional()
    })
  ),
  unresolvedProblems: z.array(
    z.object({
      taskId: z.string(),
      title: z.string(),
      status: z.enum(["blocked", "failed"]),
      reason: z.string(),
      attempts: z.number().int().nonnegative()
    })
  ),
  quality: z.object({
    tests: z.enum(["passed", "failed", "skipped", "unavailable", "mixed"]),
    lint: z.enum(["passed", "failed", "skipped", "unavailable", "mixed"]),
    typecheck: z.enum(["passed", "failed", "skipped", "unavailable", "mixed"]),
    build: z.enum(["passed", "failed", "skipped", "unavailable", "mixed"]),
    sonarqube: z.enum(["passed", "failed", "skipped", "unavailable", "mixed"]),
    qualityGatesPassed: z.number().int().nonnegative(),
    qualityGatesTotal: z.number().int().nonnegative()
  }),
  recovery: z.object({
    interruptions: z.number().int().nonnegative(),
    events: z.array(
      z.object({
        timestamp: z.string(),
        taskId: z.string().optional(),
        operation: z.string(),
        result: z.string()
      })
    )
  }),
  recommendedNextActions: z.array(z.string())
});
export type MorningReport = z.infer<typeof MorningReportSchema>;

export interface TaskSummaryRecord {
  taskId: string;
  title: string;
  status: string;
}

export interface MorningReportInput {
  session: {
    id: string;
    repositoryFullName: string;
    status: string;
    startedAt: string;
    endedAt: string | null;
    recoveryCount: number;
  };
  tasks: TaskSummaryRecord[];
  recoveries?: Array<{ timestamp: string; taskId?: string; operation: string; result: string }>;
}

function aggregateQualityOutcome(outcomes: string[]): "passed" | "failed" | "skipped" | "unavailable" | "mixed" {
  const filtered = outcomes.filter((o) => o !== "skipped");
  if (filtered.length === 0) return "skipped";
  if (filtered.some((o) => o === "failed")) return "failed";
  if (filtered.some((o) => o === "unavailable")) return "unavailable";
  if (new Set(filtered).size > 1) return "mixed";
  return "passed";
}

function buildExecutiveSummary(input: {
  counts: MorningReport["counts"];
  repositoryFullName: string;
}): string {
  const { counts } = input;
  if (
    counts.tasksInvestigated === 0 &&
    counts.fixesVerified === 0 &&
    counts.pullRequestsCreated === 0
  ) {
    return `No repository issues were detected or processed for ${input.repositoryFullName} during this session.`;
  }
  const parts = [
    `${counts.tasksInvestigated} issue(s) investigated for ${input.repositoryFullName}`,
    `${counts.fixesVerified} fix(es) verified`,
    `${counts.pullRequestsCreated} draft pull request(s) prepared for human approval`
  ];
  if (counts.unresolvedProblems > 0) {
    parts.push(`${counts.unresolvedProblems} issue(s) remain unresolved or blocked`);
  }
  return `${parts.join("; ")}.`;
}

function buildRecommendedActions(counts: MorningReport["counts"]): string[] {
  const actions: string[] = [];
  if (counts.pullRequestsCreated > 0) {
    actions.push(
      `Review ${counts.pullRequestsCreated} draft pull request(s) and approve or request changes.`
    );
  }
  if (counts.blockedTasks > 0) {
    actions.push(
      `Inspect ${counts.blockedTasks} blocked task(s) that require human judgment (unconfirmed diagnosis, high risk, or unavailable verification service).`
    );
  }
  if (counts.failedTasks > 0) {
    actions.push(
      `Investigate ${counts.failedTasks} failed task(s) whose remediation attempts did not pass verification.`
    );
  }
  if (actions.length === 0) {
    actions.push("No human actions are required from this session.");
  }
  return actions;
}

export function aggregateMorningReportFromArtifacts(
  artifacts: ArtifactStore,
  input: MorningReportInput & { tasks?: TaskSummaryRecord[] }
): MorningReport {
  const taskIds = input.tasks?.length
    ? input.tasks.map((t) => t.taskId)
    : artifacts.listTaskIds();

  const taskById = new Map<string, TaskSummaryRecord>();
  for (const task of input.tasks ?? []) taskById.set(task.taskId, task);

  const workCompleted: MorningReport["workCompleted"] = [];
  const pullRequests: MorningReport["pullRequests"] = [];
  const unresolvedProblems: MorningReport["unresolvedProblems"] = [];

  const verificationReports: VerificationReport[] = [];
  const testOutcomes: string[] = [];
  const lintOutcomes: string[] = [];
  const typecheckOutcomes: string[] = [];
  const buildOutcomes: string[] = [];
  const sonarOutcomes: string[] = [];
  let qualityGatesPassed = 0;

  let tasksInvestigated = 0;
  let fixesVerified = 0;
  let blockedCount = 0;
  let failedCount = 0;

  for (const taskId of taskIds) {
    const taskRecord = taskById.get(taskId);
    const title = taskRecord?.title ?? taskId;

    const investigation = artifacts.loadLatest<InvestigationReport>(taskId, "investigation")?.data;
    if (investigation) tasksInvestigated += 1;

    const verification = artifacts.loadLatest<VerificationReport>(taskId, "verification")?.data;
    if (verification) {
      verificationReports.push(verification);
      testOutcomes.push(verification.checks.test);
      lintOutcomes.push(verification.checks.lint);
      typecheckOutcomes.push(verification.checks.typecheck);
      buildOutcomes.push(verification.checks.build);
      sonarOutcomes.push(verification.checks.sonarqube);
      if (verification.qualityGateStatus === "OK") qualityGatesPassed += 1;
    }

    const coding = artifacts.loadLatest<CodingResult>(taskId, "coding")?.data;
    const pr = artifacts.loadLatest<PullRequestArtifact>(taskId, "pr")?.data;
    const blocked = artifacts.loadLatest<BlockedArtifact>(taskId, "blocked")?.data;
    const failed = artifacts.loadLatest<FailedArtifact>(taskId, "failed")?.data;

    if (verification?.accepted) {
      fixesVerified += 1;
      workCompleted.push({
        taskId,
        title,
        problemDescription: investigation?.problemDescription ?? "",
        filesChanged: coding?.changedFiles ?? [],
        summary: coding?.summary ?? "",
        verifiedAt: verification.verifiedAt
      });
    }

    if (pr?.created && pr.githubPrNumber !== undefined && pr.githubPrUrl) {
      pullRequests.push({
        taskId,
        number: pr.githubPrNumber,
        url: pr.githubPrUrl,
        branchName: pr.branchName ?? `nightwatch/${taskId}`,
        title
      });
    }

    if (blocked) {
      blockedCount += 1;
      unresolvedProblems.push({
        taskId,
        title,
        status: "blocked",
        reason: blocked.reasons.join("; ") || "Blocked by policy",
        attempts: artifacts.count(taskId, "coding")
      });
    } else if (failed || (verification && !verification.accepted && !pr?.created)) {
      failedCount += 1;
      unresolvedProblems.push({
        taskId,
        title,
        status: "failed",
        reason:
          failed?.reason ??
          verification?.failureEvidence.join("; ") ??
          "Verification failed",
        attempts: failed?.attempts ?? verification?.attemptNumber ?? artifacts.count(taskId, "coding")
      });
    }
  }

  const recoveryEvents = input.recoveries ?? [];
  const startedAtMs = Date.parse(input.session.startedAt);
  const endedMs = input.session.endedAt ? Date.parse(input.session.endedAt) : Date.now();
  const durationMinutes = Number.isFinite(startedAtMs) && Number.isFinite(endedMs)
    ? Math.max(0, Math.floor((endedMs - startedAtMs) / 60_000))
    : 0;

  const counts: MorningReport["counts"] = {
    tasksInvestigated,
    fixesVerified,
    pullRequestsCreated: pullRequests.length,
    unresolvedProblems: unresolvedProblems.length,
    blockedTasks: blockedCount,
    failedTasks: failedCount,
    recoveryEvents: recoveryEvents.length
  };

  return MorningReportSchema.parse({
    session: {
      id: input.session.id,
      repositoryFullName: input.session.repositoryFullName,
      status: input.session.status,
      startedAt: input.session.startedAt,
      endedAt: input.session.endedAt,
      durationMinutes,
      recoveryCount: input.session.recoveryCount
    },
    executiveSummary: buildExecutiveSummary({
      counts,
      repositoryFullName: input.session.repositoryFullName
    }),
    counts,
    workCompleted,
    pullRequests,
    unresolvedProblems,
    quality: {
      tests: aggregateQualityOutcome(testOutcomes),
      lint: aggregateQualityOutcome(lintOutcomes),
      typecheck: aggregateQualityOutcome(typecheckOutcomes),
      build: aggregateQualityOutcome(buildOutcomes),
      sonarqube: aggregateQualityOutcome(sonarOutcomes),
      qualityGatesPassed,
      qualityGatesTotal: verificationReports.length
    },
    recovery: {
      interruptions: Math.max(input.session.recoveryCount, new Set(recoveryEvents.map((e) => e.timestamp)).size),
      events: recoveryEvents
    },
    recommendedNextActions: buildRecommendedActions(counts)
  });
}

export function readRecoveryEventsFromRuns(runsDir: string): Array<{
  timestamp: string;
  taskId?: string;
  operation: string;
  result: string;
}> {
  if (!existsSync(runsDir)) return [];
  const files = readdirSync(runsDir)
    .filter((name) => name.endsWith("-recovery-events.jsonl"))
    .sort((a, b) => a.localeCompare(b));
  const events: Array<{ timestamp: string; taskId?: string; operation: string; result: string }> = [];
  for (const file of files) {
    const content = readFileSync(join(runsDir, file), "utf8");
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as {
          timestamp?: string;
          taskId?: string;
          operation?: string;
          result?: string;
        };
        if (parsed.timestamp && parsed.operation) {
          events.push({
            timestamp: parsed.timestamp,
            ...(parsed.taskId ? { taskId: parsed.taskId } : {}),
            operation: parsed.operation,
            result: parsed.result ?? "recovered"
          });
        }
      } catch {
        // skip malformed line
      }
    }
  }
  return events;
}

export function renderMorningReportMarkdown(report: MorningReport): string {
  const lines: string[] = [];
  lines.push("# NIGHTWATCH");
  lines.push("# OVERNIGHT ENGINEERING REPORT");
  lines.push("");
  lines.push(`Repository: ${report.session.repositoryFullName}`);
  lines.push("");
  lines.push("## Executive summary");
  lines.push(report.executiveSummary);
  lines.push("");
  lines.push("## Session");
  lines.push(`- Status: ${report.session.status}`);
  lines.push(`- Started: ${report.session.startedAt}`);
  lines.push(`- Ended: ${report.session.endedAt ?? "still running"}`);
  lines.push(`- Duration: ${report.session.durationMinutes} min`);
  lines.push(`- Recoveries: ${report.session.recoveryCount}`);
  lines.push("");
  lines.push("## Overnight activity");
  lines.push(`- ${report.counts.tasksInvestigated} issues investigated`);
  lines.push(`- ${report.counts.fixesVerified} fixes verified`);
  lines.push(`- ${report.counts.pullRequestsCreated} draft pull requests created`);
  lines.push(`- ${report.counts.blockedTasks} blocked tasks`);
  lines.push(`- ${report.counts.failedTasks} failed tasks`);
  lines.push("");
  lines.push("## Work completed (verified fixes)");
  if (report.workCompleted.length === 0) {
    lines.push("- No fixes were verified in this session.");
  } else {
    for (const item of report.workCompleted) {
      lines.push(`- **${item.taskId}** — ${item.title}`);
      lines.push(`  - Problem: ${item.problemDescription}`);
      lines.push(`  - Files changed: ${item.filesChanged.join(", ") || "(none)"}`);
      lines.push(`  - Summary: ${item.summary}`);
    }
  }
  lines.push("");
  lines.push("## Draft pull requests");
  if (report.pullRequests.length === 0) {
    lines.push("- No pull requests were created.");
  } else {
    for (const pr of report.pullRequests) {
      lines.push(`- #${pr.number} — ${pr.url} (branch \`${pr.branchName}\`, task ${pr.taskId})`);
    }
  }
  lines.push("");
  lines.push("## Unresolved problems");
  if (report.unresolvedProblems.length === 0) {
    lines.push("- None.");
  } else {
    for (const item of report.unresolvedProblems) {
      lines.push(`- **${item.taskId}** [${item.status}] — ${item.title}`);
      lines.push(`  - Reason: ${item.reason}`);
      lines.push(`  - Attempts: ${item.attempts}`);
    }
  }
  lines.push("");
  lines.push("## Quality report");
  lines.push(`- Tests: ${report.quality.tests}`);
  lines.push(`- Lint: ${report.quality.lint}`);
  lines.push(`- Typecheck: ${report.quality.typecheck}`);
  lines.push(`- Build: ${report.quality.build}`);
  lines.push(`- SonarQube: ${report.quality.sonarqube}`);
  lines.push(`- Quality gates passed: ${report.quality.qualityGatesPassed}/${report.quality.qualityGatesTotal}`);
  lines.push("");
  lines.push("## Recovery report");
  lines.push(`- Interruptions / recovery events: ${report.recovery.interruptions}`);
  for (const event of report.recovery.events.slice(-10)) {
    lines.push(`- ${event.timestamp} — ${event.operation} (${event.result})`);
  }
  lines.push("");
  lines.push("## Recommended next actions");
  for (const action of report.recommendedNextActions) {
    lines.push(`- ${action}`);
  }
  lines.push("");
  lines.push("## NIGHTWATCH SIGN-OFF");
  lines.push("");
  lines.push("Your repository is in better shape.");
  lines.push("Your final approval is still required.");
  return lines.join("\n");
}

export function exportMorningReport(
  report: MorningReport,
  options: { outputDir: string; baseName?: string }
): { markdownPath: string; jsonPath: string } {
  mkdirSync(options.outputDir, { recursive: true });
  const baseName = options.baseName ?? `${report.session.id}-morning-report`;
  const markdownPath = join(options.outputDir, `${baseName}.md`);
  const jsonPath = join(options.outputDir, `${baseName}.json`);
  writeFileSync(markdownPath, renderMorningReportMarkdown(report), "utf8");
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  return { markdownPath, jsonPath };
}
