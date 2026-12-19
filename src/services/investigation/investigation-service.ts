import type { GitHubClient } from "../../integrations/github/client.js";
import { parseWorkflowExternalReference } from "../../integrations/github/events.js";
import type { GitHubWorkflowJob } from "../../integrations/github/types.js";
import type { ArtifactStore } from "../../orchestration/artifacts.js";
import type { NightwatchMemory } from "../../orchestration/memory.js";
import type { JsonlLogger } from "../../logging/logger.js";
import type { DiscoveredTask, InvestigationReport } from "../../shared/domain.js";
import {
  buildInvestigationReport,
  type LlmInvestigationAnalyzer
} from "./analyzer.js";
import {
  discoverImportedSourceFiles,
  extractLogEvidence,
  filterForbiddenCandidates,
  readSourceExcerpts,
  type EvidenceBundle
} from "./evidence.js";
import { deriveReproductionCommand, reproduceFailure } from "./reproduce.js";

export interface InvestigationServiceOptions {
  sessionId: string;
  artifacts: ArtifactStore;
  logger: JsonlLogger;
  githubClient?: GitHubClient;
  localRepoPath?: string;
  memory?: NightwatchMemory;
  llmAnalyzer?: LlmInvestigationAnalyzer;
  maxLogFiles?: number;
  maxLogBytes?: number;
  allowReproduction?: boolean;
  now?: () => Date;
}

export class InvestigationService {
  private readonly options: InvestigationServiceOptions;

  constructor(options: InvestigationServiceOptions) {
    this.options = options;
  }

  private async collectGithubLogs(task: DiscoveredTask): Promise<{
    jobMetadata: EvidenceBundle["jobMetadata"];
    logExcerpts: string[];
  }> {
    const client = this.options.githubClient;
    const parsed = parseWorkflowExternalReference(task.externalReference);
    if (!client || !parsed) {
      return { jobMetadata: [], logExcerpts: [] };
    }

    const maxLogFiles = this.options.maxLogFiles ?? 3;
    const maxLogBytes = this.options.maxLogBytes ?? 32_000;
    const jobMetadata: EvidenceBundle["jobMetadata"] = [];
    const logExcerpts: string[] = [];

    let jobs: GitHubWorkflowJob[] = [];
    try {
      const allJobs = await client.listWorkflowRunJobs(parsed.runId);
      jobs = allJobs.filter((job) => job.conclusion === "failure" || job.conclusion === "timed_out");
      if (jobs.length === 0) {
        jobs = allJobs.slice(0, maxLogFiles);
      }
      if (parsed.jobId) {
        const matching = jobs.filter((job) => job.id === parsed.jobId);
        if (matching.length > 0) jobs = matching;
      }
    } catch (error) {
      this.options.logger.logEvent({
        sessionId: this.options.sessionId,
        taskId: task.taskId,
        agent: "investigator",
        eventType: "investigation.job_lookup_failed",
        operation: "Listing workflow run jobs",
        result: "failed",
        error: error instanceof Error ? error.message : String(error)
      });
      return { jobMetadata, logExcerpts };
    }

    for (const job of jobs.slice(0, maxLogFiles)) {
      const failedSteps = job.steps
        .filter((step) => step.conclusion === "failure" || step.conclusion === "timed_out")
        .map((step) => step.name);
      jobMetadata.push({
        jobId: job.id,
        name: job.name,
        conclusion: job.conclusion,
        ...(job.htmlUrl ? { htmlUrl: job.htmlUrl } : {}),
        failedSteps
      });

      try {
        const raw = await client.downloadJobLogs(job.id);
        logExcerpts.push(raw.slice(-maxLogBytes));
      } catch (error) {
        logExcerpts.push(
          `[log unavailable for job ${job.id} (${job.name}): ${
            error instanceof Error ? error.message : String(error)
          }]`
        );
      }
    }

    return { jobMetadata, logExcerpts };
  }

  async investigate(task: DiscoveredTask): Promise<{
    report: InvestigationReport;
    evidence: EvidenceBundle;
  }> {
    const startedAt = Date.now();
    this.options.logger.logEvent({
      sessionId: this.options.sessionId,
      taskId: task.taskId,
      agent: "investigator",
      eventType: "investigation.started",
      operation: `Investigating ${task.externalReference}: ${task.title}`,
      result: "started"
    });

    const { jobMetadata, logExcerpts } = await this.collectGithubLogs(task);
    const combinedLog = logExcerpts.join("\n");
    const repoPath = this.options.localRepoPath;
    const logEvidence = extractLogEvidence(combinedLog, repoPath ? { repoRoot: repoPath } : {});
    const { allowed: candidateFiles, forbidden } = filterForbiddenCandidates(
      logEvidence.candidateFiles
    );

    const warnings = [...logEvidence.warnings];
    if (forbidden.length > 0) {
      warnings.push(`Forbidden candidate paths ignored: ${forbidden.join(", ")}`);
    }

    // If logs only name a test file (common with node --test assertions), find the source
    // module(s) it imports so the diagnosis points at the code under test.
    const nonTestCandidates = candidateFiles.filter((file) => !/\.(test|spec)\.[a-z]+$/i.test(file));
    if (repoPath && nonTestCandidates.length === 0 && logEvidence.affectedTestFiles.length > 0) {
      const imported = discoverImportedSourceFiles(repoPath, logEvidence.affectedTestFiles);
      const { allowed: allowedImported, forbidden: forbiddenImported } = filterForbiddenCandidates(imported);
      if (forbiddenImported.length > 0) {
        warnings.push(`Forbidden imported paths ignored: ${forbiddenImported.join(", ")}`);
      }
      candidateFiles.unshift(...allowedImported);
    }

    let sourceExcerpts: Record<string, string> = {};
    if (repoPath) {
      const readResult = readSourceExcerpts(repoPath, candidateFiles);
      sourceExcerpts = readResult.excerpts;
      warnings.push(...readResult.warnings);
    } else if (candidateFiles.length > 0) {
      warnings.push("No local clone configured; skipped reading source excerpts");
    }

    const memoryMatches =
      (await this.options.memory?.recall(`${task.title} ${logEvidence.errorLines[0] ?? ""}`, [
        "investigation"
      ])) ?? [];

    const reproduction =
      this.options.allowReproduction !== false && repoPath && logEvidence.affectedTestFiles.length > 0
        ? await reproduceFailure({
            cwd: repoPath,
            command: deriveReproductionCommand(logEvidence.affectedTestFiles, repoPath)
          })
        : {
            attempted: false,
            reproduced: false,
            outputSnippet: "Reproduction skipped (no local test file or reproduction disabled)"
          };

    const evidence: EvidenceBundle = {
      taskId: task.taskId,
      collectedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      jobMetadata,
      logExcerpts,
      errorLines: logEvidence.errorLines,
      stackFrames: logEvidence.stackFrames,
      candidateFiles,
      affectedTestFiles: logEvidence.affectedTestFiles,
      sourceExcerpts,
      reproduction,
      memoryMatches,
      warnings
    };

    this.options.artifacts.save(task.taskId, "evidence", evidence);

    const report = await buildInvestigationReport({
      task,
      evidence,
      ...(this.options.llmAnalyzer ? { llmAnalyzer: this.options.llmAnalyzer } : {})
    });

    this.options.artifacts.save(task.taskId, "investigation", report);

    if (this.options.memory) {
      await this.options.memory.remember({
        kind: "semantic",
        content: `Investigation for ${task.title}: status=${report.diagnosisStatus}, confidence=${report.confidenceScore.toFixed(2)}, root cause=${report.problemDescription}, files=${report.affectedFiles.join(", ") || "none"}`,
        tags: ["investigation", `task:${task.taskId}`],
        importance: report.confidenceScore >= 0.7 ? 0.8 : 0.5
      });
    }

    this.options.logger.logEvent({
      sessionId: this.options.sessionId,
      taskId: task.taskId,
      agent: "investigator",
      eventType: "investigation.completed",
      operation: `Diagnosis=${report.diagnosisStatus} confidence=${report.confidenceScore.toFixed(2)} actionable=${report.actionable} risk=${report.riskClassification}`,
      result: "succeeded",
      durationMs: Date.now() - startedAt,
      metadata: {
        affectedFiles: report.affectedFiles,
        reproduction: report.reproduction
      }
    });

    return { report, evidence };
  }
}
