import { desc, eq, inArray, sql } from "drizzle-orm";
import { isDatabaseConfigured, getDb } from "./db";
import {
  agentExecutions,
  auditEvents,
  engineeringTasks,
  nightShiftSessions,
  pullRequests,
  repositories,
  verificationRecords
} from "./schema";

export interface DashboardSummary {
  dbConfigured: boolean;
  dbError?: string;
  sessionStatus: string;
  currentSessionId?: string;
  repositoryFullName?: string;
  repositoryCount: number;
  tasksInvestigated: number;
  fixesVerified: number;
  draftPullRequests: number;
  blockedTasks: number;
  lastCheckpointAt?: string | null;
  recentActivity: Array<{
    id: string;
    agentName: string;
    executionStatus: string;
    startedAt: string;
    taskId?: string | null;
  }>;
}

const EMPTY_DASHBOARD: DashboardSummary = {
  dbConfigured: false,
  sessionStatus: "Idle",
  repositoryCount: 0,
  tasksInvestigated: 0,
  fixesVerified: 0,
  draftPullRequests: 0,
  blockedTasks: 0,
  recentActivity: []
};

export async function getDashboardSummary(): Promise<DashboardSummary> {
  if (!isDatabaseConfigured()) {
    return { ...EMPTY_DASHBOARD, dbConfigured: false };
  }
  try {
    const db = getDb();
    const repos = await db.select().from(repositories).limit(10);
    const sessions = await db
      .select()
      .from(nightShiftSessions)
      .orderBy(desc(nightShiftSessions.startedAt))
      .limit(5);
    const currentSession = sessions[0];
    const tasks = await db.select().from(engineeringTasks).limit(1000);
    const prs = await db.select().from(pullRequests).limit(1000);
    const verifications = await db.select().from(verificationRecords).limit(1000);
    const activity = await db
      .select()
      .from(agentExecutions)
      .orderBy(desc(agentExecutions.startedAt))
      .limit(10);

    const investigatedStatuses = new Set([
      "investigated",
      "awaiting_policy",
      "approved_for_remediation",
      "engineering",
      "verifying",
      "verified",
      "verification_failed",
      "creating_pr",
      "pr_created",
      "blocked",
      "failed"
    ]);
    const tasksInvestigated = tasks.filter((t) => investigatedStatuses.has(t.status)).length;
    const fixesVerified =
      tasks.filter((t) => t.status === "verified" || t.status === "creating_pr" || t.status === "pr_created").length ||
      verifications.filter((v) => v.evidence && (v.evidence as { accepted?: boolean }).accepted === true).length;
    const draftPullRequests = prs.filter((pr) => pr.status === "draft" || pr.status === "open").length;
    const blockedTasks = tasks.filter((t) => t.status === "blocked").length;

    const currentRepo = repos.find((r) => r.id === currentSession?.repositoryId) ?? repos[0];

    return {
      dbConfigured: true,
      sessionStatus: currentSession?.status ?? "Idle",
      ...(currentSession ? { currentSessionId: currentSession.id } : {}),
      ...(currentRepo ? { repositoryFullName: currentRepo.fullName } : {}),
      repositoryCount: repos.length,
      tasksInvestigated,
      fixesVerified,
      draftPullRequests,
      blockedTasks,
      lastCheckpointAt: currentSession?.lastCheckpointAt?.toISOString() ?? null,
      recentActivity: activity.map((a) => ({
        id: a.id,
        agentName: a.agentName,
        executionStatus: a.executionStatus,
        startedAt: a.startedAt.toISOString(),
        taskId: a.taskId
      }))
    };
  } catch (error) {
    return {
      ...EMPTY_DASHBOARD,
      dbConfigured: true,
      dbError: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function getRepositories() {
  if (!isDatabaseConfigured()) return { items: [], error: undefined as string | undefined };
  try {
    const db = getDb();
    const rows = await db.select().from(repositories).orderBy(desc(repositories.updatedAt));
    return { items: rows, error: undefined };
  } catch (error) {
    return { items: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export async function getSessions() {
  if (!isDatabaseConfigured()) return { items: [], error: undefined as string | undefined };
  try {
    const db = getDb();
    const rows = await db
      .select({
        id: nightShiftSessions.id,
        repositoryId: nightShiftSessions.repositoryId,
        status: nightShiftSessions.status,
        startedAt: nightShiftSessions.startedAt,
        endedAt: nightShiftSessions.endedAt,
        lastCheckpointAt: nightShiftSessions.lastCheckpointAt,
        recoveryCount: nightShiftSessions.recoveryCount,
        summary: nightShiftSessions.summary,
        repositoryFullName: repositories.fullName
      })
      .from(nightShiftSessions)
      .leftJoin(repositories, eq(nightShiftSessions.repositoryId, repositories.id))
      .orderBy(desc(nightShiftSessions.startedAt))
      .limit(50);
    return { items: rows, error: undefined };
  } catch (error) {
    return { items: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export async function getSessionAgents(sessionId: string) {
  if (!isDatabaseConfigured()) return [];
  try {
    const db = getDb();
    const rows = await db
      .select()
      .from(agentExecutions)
      .where(eq(agentExecutions.sessionId, sessionId))
      .orderBy(desc(agentExecutions.startedAt))
      .limit(50);
    return rows;
  } catch {
    return [];
  }
}

export async function getTasks() {
  if (!isDatabaseConfigured()) return { items: [], error: undefined as string | undefined };
  try {
    const db = getDb();
    const rows = await db
      .select({
        id: engineeringTasks.id,
        sessionId: engineeringTasks.sessionId,
        repositoryId: engineeringTasks.repositoryId,
        source: engineeringTasks.source,
        externalReference: engineeringTasks.externalReference,
        title: engineeringTasks.title,
        description: engineeringTasks.description,
        severity: engineeringTasks.severity,
        riskLevel: engineeringTasks.riskLevel,
        confidence: engineeringTasks.confidence,
        status: engineeringTasks.status,
        assignedAgent: engineeringTasks.assignedAgent,
        retryCount: engineeringTasks.retryCount,
        branchName: engineeringTasks.branchName,
        createdAt: engineeringTasks.createdAt,
        updatedAt: engineeringTasks.updatedAt,
        repositoryFullName: repositories.fullName
      })
      .from(engineeringTasks)
      .leftJoin(repositories, eq(engineeringTasks.repositoryId, repositories.id))
      .orderBy(desc(engineeringTasks.updatedAt))
      .limit(200);
    return { items: rows, error: undefined };
  } catch (error) {
    return { items: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export async function getTaskById(taskId: string) {
  if (!isDatabaseConfigured()) return undefined;
  try {
    const db = getDb();
    const [task] = await db
      .select()
      .from(engineeringTasks)
      .where(eq(engineeringTasks.id, taskId))
      .limit(1);
    if (!task) return undefined;
    const verifications = await db
      .select()
      .from(verificationRecords)
      .where(eq(verificationRecords.taskId, taskId))
      .orderBy(desc(verificationRecords.attemptNumber));
    const prRows = await db.select().from(pullRequests).where(eq(pullRequests.taskId, taskId));
    const agentRows = await db
      .select()
      .from(agentExecutions)
      .where(eq(agentExecutions.taskId, taskId))
      .orderBy(desc(agentExecutions.startedAt));
    const auditRows = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.taskId, taskId))
      .orderBy(desc(auditEvents.timestamp))
      .limit(50);
    return { task, verifications, pullRequest: prRows[0], executions: agentRows, auditEvents: auditRows };
  } catch {
    return undefined;
  }
}

export async function getPullRequests() {
  if (!isDatabaseConfigured()) return { items: [], error: undefined as string | undefined };
  try {
    const db = getDb();
    const rows = await db
      .select({
        id: pullRequests.id,
        taskId: pullRequests.taskId,
        githubPrId: pullRequests.githubPrId,
        githubPrNumber: pullRequests.githubPrNumber,
        githubPrUrl: pullRequests.githubPrUrl,
        branchName: pullRequests.branchName,
        status: pullRequests.status,
        createdAt: pullRequests.createdAt,
        taskTitle: engineeringTasks.title
      })
      .from(pullRequests)
      .leftJoin(engineeringTasks, eq(pullRequests.taskId, engineeringTasks.id))
      .orderBy(desc(pullRequests.createdAt))
      .limit(100);
    return { items: rows, error: undefined };
  } catch (error) {
    return { items: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export interface MorningReportData {
  session: {
    id: string;
    repositoryFullName: string;
    status: string;
    startedAt: string;
    endedAt: string | null;
    recoveryCount: number;
  } | null;
  tasksInvestigated: number;
  fixesVerified: number;
  draftPullRequests: number;
  blockedTasks: number;
  failedTasks: number;
  workCompleted: Array<{
    taskId: string;
    title: string;
    filesChanged: string[];
    verifiedAt: string;
  }>;
  pullRequests: Array<{
    number: number | null;
    url: string | null;
    branchName: string;
    taskId: string;
    title: string | null;
  }>;
  unresolved: Array<{
    taskId: string;
    title: string;
    status: string;
    reason: string;
  }>;
  quality: {
    tests: string;
    lint: string;
    typecheck: string;
    build: string;
    qualityGatesPassed: number;
    qualityGatesTotal: number;
  };
  recommendedActions: string[];
  recoveryCount: number;
}

function worstOutcome(statuses: string[]): string {
  if (statuses.length === 0) return "skipped";
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("unavailable")) return "unavailable";
  if (statuses.every((s) => s === "skipped")) return "skipped";
  return "passed";
}

export async function getMorningReportData(): Promise<MorningReportData> {
  const empty: MorningReportData = {
    session: null,
    tasksInvestigated: 0,
    fixesVerified: 0,
    draftPullRequests: 0,
    blockedTasks: 0,
    failedTasks: 0,
    workCompleted: [],
    pullRequests: [],
    unresolved: [],
    quality: {
      tests: "skipped",
      lint: "skipped",
      typecheck: "skipped",
      build: "skipped",
      qualityGatesPassed: 0,
      qualityGatesTotal: 0
    },
    recommendedActions: [],
    recoveryCount: 0
  };
  if (!isDatabaseConfigured()) return empty;

  try {
    const db = getDb();
    const sessions = await db
      .select({
        id: nightShiftSessions.id,
        status: nightShiftSessions.status,
        startedAt: nightShiftSessions.startedAt,
        endedAt: nightShiftSessions.endedAt,
        recoveryCount: nightShiftSessions.recoveryCount,
        repositoryId: nightShiftSessions.repositoryId
      })
      .from(nightShiftSessions)
      .orderBy(desc(nightShiftSessions.startedAt))
      .limit(1);
    const session = sessions[0];
    if (!session) return empty;

    const [repo] = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, session.repositoryId))
      .limit(1);
    const tasks = await db.select().from(engineeringTasks).limit(1000);
    const verifications = await db.select().from(verificationRecords).limit(1000);
    const prs = await db.select().from(pullRequests).limit(1000);

    const tasksById = new Map(tasks.map((t) => [t.id, t]));
    const latestVerificationByTask = new Map<string, (typeof verifications)[number]>();
    for (const v of verifications) {
      const prev = latestVerificationByTask.get(v.taskId);
      if (!prev || v.attemptNumber >= prev.attemptNumber) latestVerificationByTask.set(v.taskId, v);
    }

    const workCompleted: MorningReportData["workCompleted"] = [];
    for (const v of latestVerificationByTask.values()) {
      const evidence = (v.evidence ?? {}) as { accepted?: boolean; filesChanged?: string[] };
      if (evidence.accepted !== true) continue;
      const task = tasksById.get(v.taskId);
      workCompleted.push({
        taskId: v.taskId,
        title: task?.title ?? v.taskId,
        filesChanged: Array.isArray(evidence.filesChanged) ? evidence.filesChanged : [],
        verifiedAt: v.verifiedAt.toISOString()
      });
    }

    const draftPrs = prs.filter((pr) => pr.status === "draft" || pr.status === "open");
    const draftPullRequestItems = draftPrs.map((pr) => ({
      number: pr.githubPrNumber,
      url: pr.githubPrUrl,
      branchName: pr.branchName,
      taskId: pr.taskId,
      title: tasksById.get(pr.taskId)?.title ?? null
    }));

    const blockedTasks = tasks.filter((t) => t.status === "blocked");
    const failedTasks = tasks.filter((t) => t.status === "failed");
    const unresolved = [...blockedTasks, ...failedTasks].map((t) => ({
      taskId: t.id,
      title: t.title,
      status: t.status,
      reason:
        t.status === "blocked"
          ? "Blocked by safety policy or unavailable verification"
          : "Remediation did not pass verification"
    }));

    const investigatedStatuses = new Set([
      "investigated",
      "awaiting_policy",
      "approved_for_remediation",
      "engineering",
      "verifying",
      "verified",
      "verification_failed",
      "creating_pr",
      "pr_created",
      "blocked",
      "failed"
    ]);
    const tasksInvestigated = tasks.filter((t) => investigatedStatuses.has(t.status)).length;
    const latestVerifications = [...latestVerificationByTask.values()];
    const qGatesPassed = latestVerifications.filter((v) => v.qualityGateStatus === "OK").length;

    const recommendedActions: string[] = [];
    if (draftPullRequestItems.length > 0) {
      recommendedActions.push(`Review ${draftPullRequestItems.length} draft pull request(s) and approve or request changes.`);
    }
    if (blockedTasks.length > 0) {
      recommendedActions.push(`Inspect ${blockedTasks.length} blocked task(s) requiring human judgment.`);
    }
    if (failedTasks.length > 0) {
      recommendedActions.push(`Investigate ${failedTasks.length} failed task(s) whose fixes did not pass verification.`);
    }
    if (recommendedActions.length === 0) {
      recommendedActions.push("No human actions are required from this session.");
    }

    return {
      session: {
        id: session.id,
        repositoryFullName: repo?.fullName ?? "unknown repository",
        status: session.status,
        startedAt: session.startedAt.toISOString(),
        endedAt: session.endedAt?.toISOString() ?? null,
        recoveryCount: session.recoveryCount
      },
      tasksInvestigated,
      fixesVerified: workCompleted.length,
      draftPullRequests: draftPrs.length,
      blockedTasks: blockedTasks.length,
      failedTasks: failedTasks.length,
      workCompleted,
      pullRequests: draftPullRequestItems,
      unresolved,
      quality: {
        tests: worstOutcome(latestVerifications.map((v) => v.testStatus)),
        lint: worstOutcome(latestVerifications.map((v) => v.lintStatus)),
        typecheck: worstOutcome(latestVerifications.map((v) => v.typecheckStatus)),
        build: worstOutcome(latestVerifications.map((v) => v.buildStatus)),
        qualityGatesPassed: qGatesPassed,
        qualityGatesTotal: latestVerifications.length
      },
      recommendedActions,
      recoveryCount: session.recoveryCount
    };
  } catch {
    return empty;
  }
}

export async function getRecentAuditEvents(limit = 30) {
  if (!isDatabaseConfigured()) return [];
  try {
    const db = getDb();
    return await db.select().from(auditEvents).orderBy(desc(auditEvents.timestamp)).limit(limit);
  } catch {
    return [];
  }
}

export async function getTaskCountsByStatus() {
  if (!isDatabaseConfigured()) return [] as Array<{ status: string; count: number }>;
  try {
    const db = getDb();
    const rows = await db
      .select({ status: engineeringTasks.status, count: sql<number>`count(*)::int` })
      .from(engineeringTasks)
      .groupBy(engineeringTasks.status);
    return rows.map((r) => ({ status: r.status, count: Number(r.count) }));
  } catch {
    return [] as Array<{ status: string; count: number }>;
  }
}

export async function getSettingsConnectionStatus() {
  const dbConfigured = isDatabaseConfigured();
  return {
    database: dbConfigured,
    github: Boolean(process.env.GITHUB_TOKEN || process.env.GITHUB_APP_ID),
    githubOwner: process.env.GITHUB_OWNER ?? null,
    githubRepo: process.env.GITHUB_REPO ?? null,
    sonarqube: Boolean(process.env.SONAR_TOKEN && process.env.SONAR_PROJECT_KEY),
    sonarOrganization: process.env.SONAR_ORGANIZATION ?? null,
    sonarProjectKey: process.env.SONAR_PROJECT_KEY ?? null,
    omegaModelProvider: process.env.OMEGA_MODEL_PROVIDER ?? null,
    omegaModelId: process.env.OMEGA_MODEL_ID ?? null,
    tirionBinary: process.env.TIRION_BIN ?? "tirion",
    pollIntervalMs: Number(process.env.NIGHTWATCH_POLL_INTERVAL_MS ?? 300000),
    maxRemediationAttempts: Number(process.env.NIGHTWATCH_MAX_REMEDIATION_ATTEMPTS ?? 2)
  };
}

export async function getTasksByIds(ids: string[]) {
  if (!isDatabaseConfigured() || ids.length === 0) return [];
  try {
    const db = getDb();
    return await db.select().from(engineeringTasks).where(inArray(engineeringTasks.id, ids));
  } catch {
    return [];
  }
}
