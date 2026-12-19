CREATE TYPE "public"."agent_execution_status" AS ENUM('running', 'succeeded', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."check_status" AS ENUM('passed', 'failed', 'skipped', 'unavailable');--> statement-breakpoint
CREATE TYPE "public"."pull_request_status" AS ENUM('intent_recorded', 'draft', 'open', 'closed', 'merged', 'failed');--> statement-breakpoint
CREATE TYPE "public"."quality_gate_status" AS ENUM('OK', 'ERROR', 'NONE', 'UNAVAILABLE');--> statement-breakpoint
CREATE TYPE "public"."risk_level" AS ENUM('low', 'medium', 'high', 'prohibited');--> statement-breakpoint
CREATE TYPE "public"."session_status" AS ENUM('running', 'paused', 'recovering', 'completed', 'failed', 'stopped');--> statement-breakpoint
CREATE TYPE "public"."task_severity" AS ENUM('critical', 'high', 'medium', 'low');--> statement-breakpoint
CREATE TYPE "public"."task_source" AS ENUM('github_actions', 'sonarqube');--> statement-breakpoint
CREATE TYPE "public"."task_status" AS ENUM('detected', 'queued', 'investigating', 'investigated', 'awaiting_policy', 'approved_for_remediation', 'engineering', 'verifying', 'verification_failed', 'verified', 'creating_pr', 'pr_created', 'blocked', 'failed', 'cancelled');--> statement-breakpoint
CREATE TABLE "agent_executions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" text,
	"session_id" uuid NOT NULL,
	"agent_name" text NOT NULL,
	"execution_status" "agent_execution_status" DEFAULT 'running' NOT NULL,
	"input_reference" text,
	"output_reference" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"error_message" text
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid,
	"task_id" text,
	"event_type" text NOT NULL,
	"actor" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "engineering_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"source" "task_source" NOT NULL,
	"external_reference" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"severity" "task_severity" DEFAULT 'medium' NOT NULL,
	"risk_level" "risk_level" DEFAULT 'medium' NOT NULL,
	"confidence" real DEFAULT 0 NOT NULL,
	"status" "task_status" DEFAULT 'detected' NOT NULL,
	"assigned_agent" text,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"branch_name" text,
	"investigation_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "night_shift_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"status" "session_status" DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"last_checkpoint_at" timestamp with time zone,
	"recovery_count" integer DEFAULT 0 NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pull_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" text NOT NULL,
	"github_pr_id" text,
	"github_pr_number" integer,
	"github_pr_url" text,
	"branch_name" text NOT NULL,
	"status" "pull_request_status" DEFAULT 'intent_recorded' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pull_requests_task_id_unique" UNIQUE("task_id")
);
--> statement-breakpoint
CREATE TABLE "repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid,
	"github_repository_id" text NOT NULL,
	"full_name" text NOT NULL,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"installation_id" text,
	"sonar_project_key" text,
	"sonar_organization" text,
	"local_clone_path" text,
	"monitoring_enabled" boolean DEFAULT true NOT NULL,
	"configuration" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "verification_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" text NOT NULL,
	"attempt_number" integer DEFAULT 1 NOT NULL,
	"test_status" "check_status" DEFAULT 'skipped' NOT NULL,
	"lint_status" "check_status" DEFAULT 'skipped' NOT NULL,
	"typecheck_status" "check_status" DEFAULT 'skipped' NOT NULL,
	"build_status" "check_status" DEFAULT 'skipped' NOT NULL,
	"sonar_status" "check_status" DEFAULT 'skipped' NOT NULL,
	"quality_gate_status" "quality_gate_status" DEFAULT 'NONE' NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_executions" ADD CONSTRAINT "agent_executions_task_id_engineering_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."engineering_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_executions" ADD CONSTRAINT "agent_executions_session_id_night_shift_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."night_shift_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_session_id_night_shift_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."night_shift_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_task_id_engineering_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."engineering_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "engineering_tasks" ADD CONSTRAINT "engineering_tasks_session_id_night_shift_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."night_shift_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "engineering_tasks" ADD CONSTRAINT "engineering_tasks_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "night_shift_sessions" ADD CONSTRAINT "night_shift_sessions_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_task_id_engineering_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."engineering_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_records" ADD CONSTRAINT "verification_records_task_id_engineering_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."engineering_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_executions_session_idx" ON "agent_executions" USING btree ("session_id","agent_name");--> statement-breakpoint
CREATE INDEX "audit_events_session_ts_idx" ON "audit_events" USING btree ("session_id","timestamp");--> statement-breakpoint
CREATE UNIQUE INDEX "engineering_tasks_repo_source_ref_idx" ON "engineering_tasks" USING btree ("repository_id","source","external_reference");--> statement-breakpoint
CREATE INDEX "engineering_tasks_session_status_idx" ON "engineering_tasks" USING btree ("session_id","status");--> statement-breakpoint
CREATE INDEX "night_shift_sessions_repo_idx" ON "night_shift_sessions" USING btree ("repository_id","status");--> statement-breakpoint
CREATE INDEX "pull_requests_status_idx" ON "pull_requests" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "repositories_full_name_idx" ON "repositories" USING btree ("full_name");--> statement-breakpoint
CREATE INDEX "verification_records_task_idx" ON "verification_records" USING btree ("task_id","attempt_number");