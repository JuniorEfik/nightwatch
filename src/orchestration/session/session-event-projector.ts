import { eq, sql } from "drizzle-orm";
import type { Database } from "../../database/client.js";
import {
  agentExecutions,
  auditEvents,
  engineeringTasks,
  nightShiftSessions,
  pullRequests,
  repositories,
  verificationRecords
} from "../../database/schema/index.js";
import type { LogEventRecord } from "../../logging/logger.js";

export interface SessionEventProjectorOptions {
  db: Database;
  repositoryId: string;
  repositoryFullName: string;
  defaultBranch: string;
  /** Session row id in PostgreSQL (uuid). When omitted the projector resolves/creates it by sessionId. */
  sessionRowId?: string;
}

const TASK_STATUSES = new Set([
  "detected",
  "queued",
  "investigating",
  "investigated",
  "awaiting_policy",
  "approved_for_remediation",
  "engineering",
  "verifying",
  "verification_failed",
  "verified",
  "creating_pr",
  "pr_created",
  "blocked",
  "failed",
  "cancelled"
]);

const CHECK_STATUSES = new Set(["passed", "failed", "skipped", "unavailable"]);
const QUALITY_GATE_STATUSES = new Set(["OK", "ERROR", "NONE", "UNAVAILABLE"]);

function asStatus(value: string | undefined, allowed: Set<string>, fallback: string): string {
  return value && allowed.has(value) ? value : fallback;
}

function parseTransition(operation: string): { from?: string; to?: string } {
  const match = /^\s*([a-z_]+)\s*->\s*([a-z_]+)\s*$/.exec(operation);
  if (!match) return {};
  return { from: match[1], to: match[2] };
}

function parseVerificationOperation(operation: string): {
  accepted?: boolean;
  checks: Record<string, string>;
  qualityGate?: string;
} {
  const checks: Record<string, string> = {};
  for (const key of ["diffPolicy", "test", "lint", "typecheck", "build", "sonarqube"]) {
    const m = new RegExp(`${key}=([a-z_]+)`).exec(operation);
    if (m) checks[key] = m[1]!;
  }
  const acceptedMatch = /accepted=(true|false)/.exec(operation);
  const gateMatch = /qualityGate=([A-Z]+)/.exec(operation);
  return {
    ...(acceptedMatch ? { accepted: acceptedMatch[1] === "true" } : {}),
    checks,
    ...(gateMatch ? { qualityGate: gateMatch[1]! } : {})
  };
}

/**
 * Projects append-only Nightwatch JSONL log events into the PostgreSQL tables that back the
 * web dashboard (night_shift_sessions, engineering_tasks, agent_executions, verification_records,
 * pull_requests, audit_events). It is idempotent: events can be replayed (e.g. to backfill a
 * completed run from runs/*.jsonl) without duplicating rows.
 */
export class SessionEventProjector {
  private readonly db: Database;
  private readonly repositoryId: string;
  private readonly repositoryFullName: string;
  private readonly defaultBranch: string;
  private sessionRowId?: string;
  private readonly runStartedAt: Map<string, Date> = new Map();
  private readonly taskSessionCache: Map<string, string> = new Map();
  private readonly changedFilesByTask: Map<string, string[]> = new Map();
  private chain: Promise<void> = Promise.resolve();

  constructor(options: SessionEventProjectorOptions) {
    this.db = options.db;
    this.repositoryId = options.repositoryId;
    this.repositoryFullName = options.repositoryFullName;
    this.defaultBranch = options.defaultBranch;
    this.sessionRowId = options.sessionRowId;
  }

  /**
   * Queue an event for projection. Projection runs strictly in event order so later events
   * (e.g. task.state_transition) always observe rows created by earlier events (task.detected).
   */
  enqueue(
    event: LogEventRecord,
    repoContext?: { repositoryFullName?: string; defaultBranch?: string }
  ): Promise<void> {
    this.chain = this.chain
      .then(() => this.project(event, repoContext))
      .catch(() => undefined);
    return this.chain;
  }

  async flush(): Promise<void> {
    await this.chain;
  }

  async ensureSession(sessionKey: string, startedAt?: string): Promise<string> {
    if (this.sessionRowId) return this.sessionRowId;
    const started = startedAt ? new Date(startedAt) : new Date();
    const existing = await this.db
      .select({ id: nightShiftSessions.id })
      .from(nightShiftSessions)
      .where(
        sql`${nightShiftSessions.repositoryId} = ${this.repositoryId} and ${nightShiftSessions.summary}->>'externalSessionId' = ${sessionKey}`
      )
      .limit(1);
    if (existing[0]) {
      this.sessionRowId = existing[0].id;
      this.runStartedAt.set(sessionKey, started);
      return existing[0].id;
    }
    const [inserted] = await this.db
      .insert(nightShiftSessions)
      .values({
        repositoryId: this.repositoryId,
        status: "running",
        startedAt: started,
        summary: { externalSessionId: sessionKey }
      })
      .returning({ id: nightShiftSessions.id });
    this.sessionRowId = inserted!.id;
    this.runStartedAt.set(sessionKey, started);
    return inserted!.id;
  }

  async project(event: LogEventRecord, repoContext?: { repositoryFullName?: string; defaultBranch?: string }): Promise<void> {
    const sessionId = event.sessionId;
    const sessionRowId = await this.ensureSession(sessionId, event.timestamp);

    switch (event.eventType) {
      case "session.started":
        break;
      case "session.ended": {
        const status = /Session (completed|stopped|failed)/.exec(event.operation)?.[1] ?? "completed";
        await this.db
          .update(nightShiftSessions)
          .set({
            status: status === "failed" ? "failed" : status === "stopped" ? "stopped" : "completed",
            endedAt: new Date(event.timestamp),
            summary: { externalSessionId: sessionId, ...(event.metadata ?? {}) }
          })
          .where(eq(nightShiftSessions.id, sessionRowId));
        break;
      }
      case "task.detected": {
        await this.upsertTask(event, sessionRowId, repoContext);
        break;
      }
      case "task.state_transition": {
        const { to } = parseTransition(event.operation);
        if (event.taskId && to && TASK_STATUSES.has(to)) {
          await this.updateTaskStatus(event.taskId, to, event.timestamp);
        }
        break;
      }
      case "investigation.completed": {
        if (event.taskId) {
          await this.recordAgentExecution(event, sessionRowId);
          const confidenceMatch = /confidence=([0-9.]+)/.exec(event.operation);
          const riskMatch = /risk=([a-z]+)/.exec(event.operation);
          await this.db
            .update(engineeringTasks)
            .set({
              confidence: confidenceMatch ? Number(confidenceMatch[1]) : undefined,
              riskLevel: riskMatch && ["low", "medium", "high", "prohibited"].includes(riskMatch[1]!)
                ? (riskMatch[1] as "low" | "medium" | "high" | "prohibited")
                : undefined,
              investigationData: { ...(event.metadata ?? {}) },
              updatedAt: new Date(event.timestamp)
            })
            .where(eq(engineeringTasks.id, event.taskId));
        }
        break;
      }
      case "engineering.completed": {
        if (event.taskId) {
          const files = event.metadata?.changedFiles;
          if (Array.isArray(files)) {
            this.changedFilesByTask.set(event.taskId, files as string[]);
          }
          await this.recordAgentExecution(event, sessionRowId);
          await this.updateTaskStatus(event.taskId, "verifying", event.timestamp);
        }
        break;
      }
      case "engineering.started":
      case "engineering.failed":
      case "investigation.started":
      case "verification.started": {
        if (event.taskId) {
          await this.recordAgentExecution(event, sessionRowId);
        }
        break;
      }
      case "verification.completed": {
        if (event.taskId) {
          await this.recordVerification(event, sessionRowId);
        }
        break;
      }
      case "pr.intent_recorded": {
        if (event.taskId) {
          const branch = (event.metadata?.branchName as string | undefined) ?? `nightwatch/${event.taskId}`;
          await this.db
            .insert(pullRequests)
            .values({ taskId: event.taskId, branchName: branch, status: "intent_recorded" })
            .onConflictDoUpdate({
              target: pullRequests.taskId,
              set: { branchName: branch, status: "intent_recorded" }
            });
        }
        break;
      }
      case "pr.created": {
        if (event.taskId) {
          const prNumber = event.metadata?.githubPrNumber as number | undefined;
          const prUrl = event.metadata?.githubPrUrl as string | undefined;
          const branch = `nightwatch/${event.taskId}`;
          await this.db
            .insert(pullRequests)
            .values({
              taskId: event.taskId,
              branchName: branch,
              status: "draft",
              githubPrNumber: prNumber ?? null,
              githubPrUrl: prUrl ?? null
            })
            .onConflictDoUpdate({
              target: pullRequests.taskId,
              set: {
                status: "draft",
                githubPrNumber: prNumber ?? null,
                githubPrUrl: prUrl ?? null
              }
            });
        }
        break;
      }
      case "pr.failed": {
        if (event.taskId) {
          await this.db
            .update(pullRequests)
            .set({ status: "failed" })
            .where(eq(pullRequests.taskId, event.taskId));
        }
        break;
      }
      default:
        break;
    }

    // Written last so the FK to engineering_tasks is satisfied for task-scoped events
    // (e.g. task.detected inserts the task row first). Best-effort and idempotent on
    // (session, eventType, timestamp, taskId) so log replay never duplicates rows.
    try {
      const ts = new Date(event.timestamp);
      const existingAudit = await this.db
        .select({ id: auditEvents.id })
        .from(auditEvents)
        .where(
          sql`${auditEvents.sessionId} = ${sessionRowId} and ${auditEvents.eventType} = ${event.eventType} and ${auditEvents.timestamp} = ${ts.toISOString()} and coalesce(${auditEvents.taskId}, '') = ${event.taskId ?? ""}`
        )
        .limit(1);
      if (!existingAudit[0]) {
        await this.db.insert(auditEvents).values({
          sessionId: sessionRowId,
          taskId: event.taskId ?? null,
          eventType: event.eventType,
          actor: event.agent,
          metadata: {
            operation: event.operation,
            result: event.result,
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            ...(event.error ? { error: event.error } : {}),
            ...(event.metadata ? { metadata: event.metadata } : {})
          },
          timestamp: ts
        });
      }
    } catch {
      // ignore audit projection failures (e.g. dangling task reference from a foreign log)
    }
  }

  private async upsertTask(
    event: LogEventRecord,
    sessionRowId: string,
    repoContext?: { repositoryFullName?: string; defaultBranch?: string }
  ): Promise<void> {
    if (!event.taskId) return;
    // event.operation is "<source> <externalReference>: <title>"
    const op = event.operation;
    const colon = op.indexOf(": ");
    const head = colon >= 0 ? op.slice(0, colon) : op;
    const title = colon >= 0 ? op.slice(colon + 2) : head;
    const sourceToken = head.split(" ")[0] ?? "";
    const source = sourceToken === "sonarqube" ? "sonarqube" : "github_actions";
    const externalReference = head.slice(sourceToken.length).trim() || `task:${event.taskId}`;
    const severityRaw = String(event.metadata?.severity ?? "medium");
    const severity = ["critical", "high", "medium", "low"].includes(severityRaw) ? severityRaw : "medium";
    const riskRaw = String(event.metadata?.initialRisk ?? "low");
    const risk = ["low", "medium", "high", "prohibited"].includes(riskRaw) ? riskRaw : "low";
    let repositoryId = this.repositoryId;
    if (repoContext?.repositoryFullName && repoContext.repositoryFullName !== this.repositoryFullName) {
      const [repo] = await this.db
        .select({ id: repositories.id })
        .from(repositories)
        .where(eq(repositories.fullName, repoContext.repositoryFullName))
        .limit(1);
      if (repo) repositoryId = repo.id;
    }
    await this.db
      .insert(engineeringTasks)
      .values({
        id: event.taskId,
        sessionId: sessionRowId,
        repositoryId,
        source: source as "github_actions" | "sonarqube",
        externalReference,
        title,
        description: String(event.metadata?.failureSummary ?? title),
        severity: severity as "critical" | "high" | "medium" | "low",
        riskLevel: risk as "low" | "medium" | "high" | "prohibited",
        status: "detected"
      })
      .onConflictDoNothing();
    this.taskSessionCache.set(event.taskId, sessionRowId);
  }

  private async updateTaskStatus(taskId: string, status: string, timestamp: string): Promise<void> {
    await this.db
      .update(engineeringTasks)
      .set({
        status: status as "detected",
        updatedAt: new Date(timestamp)
      })
      .where(eq(engineeringTasks.id, taskId));
  }

  private async recordAgentExecution(event: LogEventRecord, sessionRowId: string): Promise<void> {
    const isStart = event.eventType.endsWith(".started");
    const startedAt = new Date(event.timestamp);
    if (isStart) {
      // Idempotent replay: do not insert a second "running" row for the same start instant.
      const existingStart = await this.db
        .select({ id: agentExecutions.id })
        .from(agentExecutions)
        .where(
          sql`${agentExecutions.sessionId} = ${sessionRowId} and ${agentExecutions.agentName} = ${event.agent} and coalesce(${agentExecutions.taskId}, '') = ${event.taskId ?? ""} and ${agentExecutions.startedAt} = ${startedAt.toISOString()}`
        )
        .limit(1);
      if (existingStart[0]) return;
      await this.db.insert(agentExecutions).values({
        taskId: event.taskId ?? null,
        sessionId: sessionRowId,
        agentName: event.agent,
        executionStatus: "running",
        inputReference: event.taskId ? `task:${event.taskId}` : null,
        startedAt
      });
      return;
    }
    const status =
      event.eventType.endsWith(".failed") || event.result === "failed"
        ? "failed"
        : event.result === "blocked"
          ? "skipped"
          : "succeeded";
    // Idempotent replay: if this completion instant was already projected, do nothing.
    const existingCompletion = await this.db
      .select({ id: agentExecutions.id })
      .from(agentExecutions)
      .where(
        sql`${agentExecutions.sessionId} = ${sessionRowId} and ${agentExecutions.agentName} = ${event.agent} and coalesce(${agentExecutions.taskId}, '') = ${event.taskId ?? ""} and ${agentExecutions.completedAt} = ${startedAt.toISOString()}`
      )
      .limit(1);
    if (existingCompletion[0]) return;
    // Update the most recent running execution for this task/agent if present; otherwise insert one.
    const candidate = await this.db
      .select({ id: agentExecutions.id })
      .from(agentExecutions)
      .where(
        sql`${agentExecutions.sessionId} = ${sessionRowId} and ${agentExecutions.agentName} = ${event.agent} and coalesce(${agentExecutions.taskId}, '') = ${event.taskId ?? ""} and ${agentExecutions.executionStatus} = 'running'`
      )
      .orderBy(sql`${agentExecutions.startedAt} desc`)
      .limit(1);
    if (candidate[0]) {
      await this.db
        .update(agentExecutions)
        .set({
          executionStatus: status as "succeeded" | "failed" | "skipped",
          completedAt: startedAt,
          ...(event.error ? { errorMessage: event.error } : {})
        })
        .where(eq(agentExecutions.id, candidate[0].id));
    } else {
      await this.db.insert(agentExecutions).values({
        taskId: event.taskId ?? null,
        sessionId: sessionRowId,
        agentName: event.agent,
        executionStatus: status as "succeeded" | "failed" | "skipped",
        startedAt: event.durationMs ? new Date(startedAt.getTime() - event.durationMs) : startedAt,
        completedAt: startedAt,
        ...(event.error ? { errorMessage: event.error } : {})
      });
    }
  }

  private async recordVerification(event: LogEventRecord, sessionRowId: string): Promise<void> {
    if (!event.taskId) return;
    await this.recordAgentExecution(event, sessionRowId);
    const verifiedAt = new Date(event.timestamp);
    // Replay-idempotent: a verification at the exact same event timestamp is the same record.
    const sameInstant = await this.db
      .select({ id: verificationRecords.id })
      .from(verificationRecords)
      .where(
        sql`${verificationRecords.taskId} = ${event.taskId} and ${verificationRecords.verifiedAt} = ${verifiedAt.toISOString()}`
      )
      .limit(1);
    if (sameInstant[0]) return;
    const parsed = parseVerificationOperation(event.operation);
    const existing = await this.db
      .select({ id: verificationRecords.id, attemptNumber: verificationRecords.attemptNumber })
      .from(verificationRecords)
      .where(eq(verificationRecords.taskId, event.taskId))
      .orderBy(sql`${verificationRecords.attemptNumber} desc`)
      .limit(1);
    const attemptNumber = (existing[0]?.attemptNumber ?? 0) + 1;
    const checks = parsed.checks;
    const changedFiles = this.changedFilesByTask.get(event.taskId) ?? [];
    await this.db.insert(verificationRecords).values({
      taskId: event.taskId,
      attemptNumber,
      testStatus: asStatus(checks.test, CHECK_STATUSES, "skipped") as "skipped",
      lintStatus: asStatus(checks.lint, CHECK_STATUSES, "skipped") as "skipped",
      typecheckStatus: asStatus(checks.typecheck, CHECK_STATUSES, "skipped") as "skipped",
      buildStatus: asStatus(checks.build, CHECK_STATUSES, "skipped") as "skipped",
      sonarStatus: asStatus(checks.sonarqube, CHECK_STATUSES, "skipped") as "skipped",
      qualityGateStatus: asStatus(parsed.qualityGate, QUALITY_GATE_STATUSES, "NONE") as "NONE",
      evidence: {
        accepted: parsed.accepted ?? false,
        diffPolicy: checks.diffPolicy ?? "failed",
        failureEvidence: (event.metadata?.failureEvidence as string[] | undefined) ?? [],
        retryRecommended: Boolean(event.metadata?.retryRecommended),
        ...(changedFiles.length > 0 ? { filesChanged: changedFiles } : {}),
        ...(event.metadata?.filesChanged ? { filesChanged: event.metadata.filesChanged } : {})
      },
      verifiedAt
    });
  }
}
