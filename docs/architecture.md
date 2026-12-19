# Nightwatch — System Architecture

> **Stage 0 Deliverable** — Verified against official npm packages, GitHub repositories, and live API specifications as of December 17, 2026.

## 1. Architectural Overview

Nightwatch is a TypeScript-first, local-first, crash-durable autonomous overnight engineering system. It monitors a configured GitHub repository and its SonarQube Cloud project, investigates failing CI runs and actionable code-quality issues, delegates isolated code remediation to **Sonar Tirion**, independently verifies every change against local tests/lint/typecheck/build and **SonarQube Cloud**, opens draft pull requests for human review, and generates an evidence-backed Morning Report.

### Core Sponsor Integration Loop

```text
Omega Scheduler (DurableRunDueTaskScheduler / interval tick)
        │
        ▼
[1] SENTINEL (Omega Agent + GitHub/SonarQube polling tools)
        │  Detects & deduplicates CI failures & SonarQube issues
        ▼
[2] INVESTIGATOR (Omega Agent + log/file/repro tools)
        │  Root-cause analysis, confidence score, risk classification
        ▼
    POLICY GATE (deterministic code + Zod validation)
        │  Blocks unsafe/out-of-scope tasks; approves safe tasks
        ▼
[3] ENGINEER (Omega Agent + SubagentSupervisor / CommandSubagentRunner)
        │  Prepares isolated git worktree/branch
        │  Invokes `tirion --prompt ... --cd <worktree> --access workspace
        │           --prompt-permission-mode fail-on-ask --format result-json`
        │  Captures exit code, stdout/stderr, changed files, git diff
        ▼
[4] INSPECTOR (Omega Agent + test/lint/typecheck/build + SonarQube API tools)
        │  Verifies fix; rejects regressions or failed/unavailable quality gates
        │  (Bounded retry loop back to ENGINEER up to maxAttempts)
        ▼
    DRAFT PR AUTOMATION (Idempotent GitHub PR creation + reconciliation)
        │  Persists intent before API call; creates draft PR; never merges
        ▼
[5] MORNING BRIEF (Omega Agent + PostgreSQL/run-log aggregation)
        │  Evidence-backed handover report + Markdown/JSON export
        ▼
    WEB DASHBOARD (Next.js App Router + Tailwind + shadcn/ui)
```

---

## 2. Verified Dependency & Tooling Matrix

All package versions and APIs below were verified directly against the npm registry and upstream repositories during Stage 0:

| Component | Package / Binary | Verified Version | Verification Source |
|---|---|---|---|
| Runtime | Node.js | `v22.23.1` local (`>=22.18.0` required by Omega) | Local shell & `omega-core` `engines` |
| Package manager | `pnpm` | `12.23.0` local | Local shell |
| Omega Core | `@future-agi/omega-core` | `1.4.2` | `npm view @future-agi/omega-core` |
| Omega SDK | `@future-agi/omega-sdk` | `1.4.2` | `npm view @future-agi/omega-sdk` |
| Omega Memory | `@future-agi/omega-memory` | `1.4.2` | `npm view @future-agi/omega-memory` |
| Omega CLI (optional dev) | `@future-agi/omega` | `1.4.2` | `npm view @future-agi/omega` |
| Coding Worker | `tirion` CLI (Sonar) | Not yet installed locally — installer verified at `tirioncode/tirion` | `https://www.tirioncode.com/docs/automation/` |
| Frontend | `next` / `react` | `16.5.3` / `19.3.1` | `npm view` |
| Styling | `tailwindcss` | `4.3.5` | `npm view` |
| Database ORM / Driver | `drizzle-orm` / `drizzle-kit` / `pg` | `0.45.4` / `0.31.11` / `8.23.1` | `npm view` |
| Validation | `zod` | `4.6.7` | `npm view` |
| GitHub API | `@octokit/rest` | `22.0.1` | `npm view` |
| Testing | `vitest` | `5.1.2` | `npm view` |
| Containerization | Docker | `29.6.1` local (for PostgreSQL & optional deployment) | Local shell |

**Important packaging rule:** Only install packages from the `@future-agi/*` scope. Never install anything from the unrelated `@omega/*` npm scope.

---

## 3. Verified Sponsor APIs & Contracts

### 3.1 Future AGI Omega (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`)

Verified directly from `github.com/future-agi/omega` (`packages/core/src/index.ts`, `packages/sdk/src/index.ts`, `packages/memory/src/index.ts`, and Cookbook Recipes 39, 41, 44, 46, 52):

1. **Multi-Agent & Workflow Execution (`@future-agi/omega-core` & `@future-agi/omega-sdk`)**:
   - `createOmega`, `agent`, `tool`, `runAgent`, `OmegaRuntime`, `ProviderRegistry`, `ToolRegistry`, `createProviderFromModel`
   - `defineWorkflow`, `inputStep`, `toolStep`, `agentStep`, `outputStep`, `workflowEdge`, `subworkflowStep`, `defineTeam`
   - `AgentWorkflowRunner` with `run(...)` and `resume(workflow, input, { checkpoint })`
   - `onEvent` callback receiving `workflow.checkpointed` events (`after_superstep`, `waiting`, `failed`, `finished`), awaited synchronously before the next superstep starts.
2. **Scheduling & Durable Runs (`@future-agi/omega-core`)**:
   - `DurableRunController`, `DurableRunWorker`, `DurableRunDueTaskScheduler`, `SqliteDurableRunStore`
   - `runDueOmegaDurableTaskSchedules`, `planOmegaDurableTaskSchedule`, `OmegaDurableTaskSchedule` (supports `cadence: "interval" | "hourly" | "daily" | "weekly" | "manual" | "release"` and `intervalMs`)
   - `InMemoryOmegaDurableTaskJournalStore` / durable task journaling for idempotent tool calls.
3. **CLI Subagent Supervision (`@future-agi/omega-core`, Recipe 52)**:
   - `createShellSubagentProfile`, `LocalSandbox({ mode: "local", root, inheritEnv: false })`, `CommandSubagentRunner`, `SubagentSupervisor`, `FileSubagentSessionStore`, `createSubagentSessionReplay`, `compareSubagentSessionReplays`.
4. **Governed Harness & Artifacts (`@future-agi/omega-core`, Recipe 44)**:
   - `defineHarness({ name, rootDir, sandboxOptions, sandbox: "local" })` for durable process table, artifacts, and promotion ledger when needed.
5. **Persistent Memory (`@future-agi/omega-memory`)**:
   - `MemoryStore`, `FileMemoryStore`, `InMemoryMemoryStore`, `createMemoryRecord`, plus subpath exports (`@future-agi/omega-memory/stores`, `/read`, `/rank`, `/event-log`, `/guards`).

### 3.2 Sonar Tirion CLI (`tirion`)

Verified directly from `https://www.tirioncode.com/docs/automation/`, `/docs/access/`, `/docs/vortex/`, `/docs/sandbox/`, `/docs/worktrees/`:

- **Installation (Linux/macOS):** `curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh`
- **Non-interactive execution:**
  ```bash
  tirion --prompt "<task prompt>" \
    --cd "<isolated-worktree-path>" \
    --access workspace \
    --prompt-permission-mode fail-on-ask \
    --timeout <seconds> \
    --format result-json
  ```
- **Verified flags:**
  - `--prompt` / `-p`: Run a single prompt non-interactively and exit. Also supports `--prompt @path` for prompt files.
  - `--cd <dir>`: Run as if started in the specified workspace directory.
  - `--access <level>`: `manual`, `workspace`, `auto`, `full`. Nightwatch uses `workspace` (sandboxed reads/edits/git/tests inside workspace; no arbitrary network or destructive outside ops).
  - `--prompt-permission-mode fail-on-ask`: Refuses any operation that would prompt interactively and exits with code `1` (`permission_fail`).
  - `--timeout <seconds>`: Caps execution time; exits `143` if exceeded.
  - `--format result-json` (or `jsonl`): Machine-readable output containing `final_text`, `outcome`, `session_id`, and `usage`.
  - `--resume <session_id>`: Resume a prior Tirion session if needed.
  - `--mode ask`: Read-only analysis mode (edits nothing).
  - `tirion doctor --json` / `tirion doctor --linux-sandbox`: Verify local installation and bubblewrap sandbox readiness.
- **Verified exit codes:**
  - `0`: Completed
  - `1`: Stopped short / failed (provider error, `permission_fail`, etc.)
  - `2`: Malformed command / unknown flag
  - `3`: Unknown name / session ID
  - `75`: Provider connection lost (safe to retry)
  - `130` / `143`: Cancelled by signal or `--timeout`
- **Provider config in headless/CI mode:** Controlled via `$TIRION_HOME/config/user-settings.toml` or `TIRION_SETTINGS_PATH` referencing the provider's API key environment variable.
- **Vortex (SonarQube checks inside Tirion):** When the workspace is connected to SonarQube Cloud, Tirion runs 3-phase checks (Guide → Verify → Solve) automatically during coding tasks.

### 3.3 SonarQube Cloud Web API (`https://sonarcloud.io`)

Verified directly against live `https://sonarcloud.io/api/webservices/list`:

- **Authentication:** `Authorization: Bearer <SONAR_TOKEN>` (or HTTP Basic with `<SONAR_TOKEN>:`).
- **Verified endpoints:**
  - `GET /api/issues/search` — Query open issues by `componentKeys=<projectKey>`, `organization=<org>`, `statuses=OPEN,CONFIRMED,REOPENED`, `severities`, `types` / `impactSoftwareQualities`, `ps`, `p`.
  - `GET /api/qualitygates/project_status` — Retrieve quality gate status (`OK`, `ERROR`, `NONE`) by `projectKey` (and optional `branch` or `pullRequest`) along with condition breakdowns.
  - `GET /api/ce/component` & `GET /api/ce/task` — Check Compute Engine background analysis status so Nightwatch waits for fresh analysis results instead of reading stale gates.
  - `GET /api/measures/component` — Fetch summary metrics (bugs, vulnerabilities, code smells, coverage, duplicated lines density).
  - `GET /api/hotspots/search` — Retrieve security hotspots for visibility (blocked from autonomous edits by security policy).
- **CI Analysis:** Uses SonarQube Scan GitHub Action (`sonarsource/sonarqube-scan-action`) with `SONAR_TOKEN` and `sonar-project.properties`.

### 3.4 GitHub REST API (`@octokit/rest`)

- **Authentication:** Supports GitHub App installation tokens (production architecture) and Personal Access Token (`GITHUB_TOKEN`) for local development.
- **Minimum required scopes/permissions:** Repository metadata (read), Contents (read/write for remediation branches only), Actions (read), Pull requests (read/write), Checks (read). Never administration permissions.
- **Endpoints used:**
  - `repos.get`, `repos.listBranches`
  - `actions.listWorkflowRunsForRepo`, `actions.listJobsForWorkflowRun`, `actions.downloadJobLogsForWorkflowRun`
  - `pulls.list`, `pulls.create`, `pulls.get`
- **Rate-limit handling:** Inspect `x-ratelimit-remaining` and `x-ratelimit-reset`, apply exponential backoff with jitter, respect `Retry-After` on 403/429 responses.

---

## 4. Separation of Sources of Truth

To avoid competing sources of truth between Omega and PostgreSQL:

| Responsibility | Authoritative Store | Role |
|---|---|---|
| Active workflow execution, step outputs, superstep checkpoints, CLI subagent sessions, agent memory | **Omega durable files** (`.nightwatch/omega/checkpoints/`, `.nightwatch/omega/runs.sqlite`, `.nightwatch/omega/subagents/`, `.nightwatch/omega/memory/`) | Execution truth used by `AgentWorkflowRunner.resume()`, `DurableRunController`, and `SubagentSupervisor` |
| Application entities, relational queries, dashboard views, Morning Report aggregation, task deduplication index, audit trail | **PostgreSQL (via Drizzle ORM)** | Operational & reporting truth projected transactionally at every workflow state transition |
| Hackathon qualification & forensic audit trail | **Append-only JSONL logs in `runs/`** (`<date>-night-shift.jsonl`, `<date>-recovery-events.jsonl`, `<date>-night-shift-summary.json`) | Immutable timestamped evidence of unattended execution and crash recovery |

---

## 5. Repository & Workspace Structure

```text
night/
├── apps/
│   └── web/                      # Next.js 16 App Router dashboard (dark-first devops UI)
│       ├── app/
│       │   ├── api/              # REST API routes reading PostgreSQL & controlling sessions
│       │   ├── dashboard/        # Overview answering the 5 core operational questions
│       │   ├── repositories/     # Connected repo & SonarQube health
│       │   ├── sessions/         # Night shift timeline & agent status
│       │   ├── tasks/            # Task detail, evidence, diff, verification
│       │   ├── pull-requests/    # Draft PR tracking & links
│       │   ├── reports/          # Morning Report viewer & Markdown/JSON export
│       │   └── settings/         # Policy, schedule, connection status (no raw secrets)
│       ├── components/
│       └── lib/
├── src/
│   ├── agents/                   # 5 Omega agents: sentinel, investigator, engineer, inspector, morning-brief
│   ├── orchestration/            # Omega workflow graph, task state machine, checkpoints, recovery, scheduler
│   ├── integrations/             # github/, tirion/, sonarqube/
│   ├── services/                 # repository/, task/, verification/, reporting/, session/
│   ├── database/                 # Drizzle schema, migrations, client
│   ├── security/                 # Path validation, command allowlist, secret redaction, prompt-injection guard
│   ├── config/                   # Zod-validated env config
│   ├── logging/                  # Structured JSONL logger (runs/ + stdout)
│   └── shared/                   # Shared Zod schemas & domain types
├── tests/                        # Vitest: unit/, integration/, orchestration/, recovery/, security/, fixtures/
├── runs/                         # Timestamped append-only qualification logs
├── docs/                         # Architecture, agent design, recovery, security, implementation plan
├── docker-compose.yml            # Local PostgreSQL 16 service
└── package.json                  # pnpm workspace root
```

---

## 6. Database Schema Overview (PostgreSQL + Drizzle)

All timestamps are stored as `timestamp with time zone` in UTC. Raw tokens/secrets are never persisted in database columns.

1. **`users`**: `id`, `email`, `created_at`, `updated_at`
2. **`repositories`**: `id`, `owner_id`, `github_repository_id`, `full_name`, `default_branch`, `installation_id`, `sonar_project_key`, `sonar_organization`, `local_clone_path`, `monitoring_enabled`, `configuration` (JSONB: polling interval, allow/deny paths, required checks, max retries), `created_at`, `updated_at`
3. **`night_shift_sessions`**: `id`, `repository_id`, `status` (`running` | `paused` | `recovering` | `completed` | `failed` | `stopped`), `started_at`, `ended_at`, `last_checkpoint_at`, `recovery_count`, `summary` (JSONB), `created_at`
4. **`engineering_tasks`**: `id` (deterministic hash key for dedupe), `session_id`, `repository_id`, `source` (`github_actions` | `sonarqube`), `external_reference` (unique per repo+source), `title`, `description`, `severity`, `risk_level`, `confidence`, `status` (15-state enum), `assigned_agent`, `retry_count`, `branch_name`, `investigation_data` (JSONB), `created_at`, `updated_at`
5. **`agent_executions`**: `id`, `task_id`, `session_id`, `agent_name`, `execution_status`, `input_reference`, `output_reference`, `started_at`, `completed_at`, `error_message`
6. **`verification_records`**: `id`, `task_id`, `attempt_number`, `test_status`, `lint_status`, `typecheck_status`, `build_status`, `sonar_status`, `quality_gate_status`, `evidence` (JSONB), `verified_at`
7. **`pull_requests`**: `id`, `task_id` (unique), `github_pr_id`, `github_pr_number`, `github_pr_url`, `branch_name`, `status` (`intent_recorded` | `draft` | `open` | `closed` | `merged` | `failed`), `created_at`
8. **`audit_events`**: `id`, `session_id`, `task_id`, `event_type`, `actor`, `metadata` (JSONB), `timestamp`
