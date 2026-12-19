import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid
} from "drizzle-orm/pg-core";

export const sessionStatusEnum = pgEnum("session_status", [
  "running",
  "paused",
  "recovering",
  "completed",
  "failed",
  "stopped"
]);

export const taskSourceEnum = pgEnum("task_source", [
  "github_actions",
  "sonarqube"
]);

export const severityEnum = pgEnum("task_severity", [
  "critical",
  "high",
  "medium",
  "low"
]);

export const riskLevelEnum = pgEnum("risk_level", [
  "low",
  "medium",
  "high",
  "prohibited"
]);

export const taskStatusEnum = pgEnum("task_status", [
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

export const agentExecutionStatusEnum = pgEnum("agent_execution_status", [
  "running",
  "succeeded",
  "failed",
  "skipped"
]);

export const checkStatusEnum = pgEnum("check_status", [
  "passed",
  "failed",
  "skipped",
  "unavailable"
]);

export const qualityGateScoreEnum = pgEnum("quality_gate_status", [
  "OK",
  "ERROR",
  "NONE",
  "UNAVAILABLE"
]);

export const pullRequestStatusEnum = pgEnum("pull_request_status", [
  "intent_recorded",
  "draft",
  "open",
  "closed",
  "merged",
  "failed"
]);

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const repositories = pgTable(
  "repositories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    githubRepositoryId: text("github_repository_id").notNull(),
    fullName: text("full_name").notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    installationId: text("installation_id"),
    sonarProjectKey: text("sonar_project_key"),
    sonarOrganization: text("sonar_organization"),
    localClonePath: text("local_clone_path"),
    monitoringEnabled: boolean("monitoring_enabled").notNull().default(true),
    configuration: jsonb("configuration")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [uniqueIndex("repositories_full_name_idx").on(table.fullName)]
);

export const nightShiftSessions = pgTable(
  "night_shift_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    status: sessionStatusEnum("status").notNull().default("running"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    lastCheckpointAt: timestamp("last_checkpoint_at", { withTimezone: true }),
    recoveryCount: integer("recovery_count").notNull().default(0),
    summary: jsonb("summary").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [index("night_shift_sessions_repo_idx").on(table.repositoryId, table.status)]
);

export const engineeringTasks = pgTable(
  "engineering_tasks",
  {
    id: text("id").primaryKey(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => nightShiftSessions.id, { onDelete: "cascade" }),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    source: taskSourceEnum("source").notNull(),
    externalReference: text("external_reference").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    severity: severityEnum("severity").notNull().default("medium"),
    riskLevel: riskLevelEnum("risk_level").notNull().default("medium"),
    confidence: real("confidence").notNull().default(0),
    status: taskStatusEnum("status").notNull().default("detected"),
    assignedAgent: text("assigned_agent"),
    retryCount: integer("retry_count").notNull().default(0),
    branchName: text("branch_name"),
    investigationData: jsonb("investigation_data")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    uniqueIndex("engineering_tasks_repo_source_ref_idx").on(
      table.repositoryId,
      table.source,
      table.externalReference
    ),
    index("engineering_tasks_session_status_idx").on(table.sessionId, table.status)
  ]
);

export const agentExecutions = pgTable(
  "agent_executions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: text("task_id").references(() => engineeringTasks.id, { onDelete: "set null" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => nightShiftSessions.id, { onDelete: "cascade" }),
    agentName: text("agent_name").notNull(),
    executionStatus: agentExecutionStatusEnum("execution_status").notNull().default("running"),
    inputReference: text("input_reference"),
    outputReference: text("output_reference"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    errorMessage: text("error_message")
  },
  (table) => [index("agent_executions_session_idx").on(table.sessionId, table.agentName)]
);

export const verificationRecords = pgTable(
  "verification_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: text("task_id")
      .notNull()
      .references(() => engineeringTasks.id, { onDelete: "cascade" }),
    attemptNumber: integer("attempt_number").notNull().default(1),
    testStatus: checkStatusEnum("test_status").notNull().default("skipped"),
    lintStatus: checkStatusEnum("lint_status").notNull().default("skipped"),
    typecheckStatus: checkStatusEnum("typecheck_status").notNull().default("skipped"),
    buildStatus: checkStatusEnum("build_status").notNull().default("skipped"),
    sonarStatus: checkStatusEnum("sonar_status").notNull().default("skipped"),
    qualityGateStatus: qualityGateScoreEnum("quality_gate_status")
      .notNull()
      .default("NONE"),
    evidence: jsonb("evidence").$type<Record<string, unknown>>().notNull().default({}),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [index("verification_records_task_idx").on(table.taskId, table.attemptNumber)]
);

export const pullRequests = pgTable(
  "pull_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: text("task_id")
      .notNull()
      .unique()
      .references(() => engineeringTasks.id, { onDelete: "cascade" }),
    githubPrId: text("github_pr_id"),
    githubPrNumber: integer("github_pr_number"),
    githubPrUrl: text("github_pr_url"),
    branchName: text("branch_name").notNull(),
    status: pullRequestStatusEnum("status").notNull().default("intent_recorded"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [index("pull_requests_status_idx").on(table.status)]
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id").references(() => nightShiftSessions.id, {
      onDelete: "cascade"
    }),
    taskId: text("task_id").references(() => engineeringTasks.id, { onDelete: "set null" }),
    eventType: text("event_type").notNull(),
    actor: text("actor").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [index("audit_events_session_ts_idx").on(table.sessionId, table.timestamp)]
);
