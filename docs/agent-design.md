# Nightwatch — Multi-Agent Design & Contracts

> **Stage 0 Deliverable** — Defines the five Omega agents, their strict boundaries, tools, Zod-validated I/O contracts, and handoff protocol.

## 1. Orchestration Principle

Nightwatch runs on **Future AGI Omega** (`@future-agi/omega-core` + `@future-agi/omega-sdk` + `@future-agi/omega-memory`). Each agent is a distinct Omega `agent()` definition with its own instructions, least-privilege `tool()` list, and structured Zod output contract. Agents are wired into an explicit `defineWorkflow()` graph executed by `AgentWorkflowRunner`, with `workflow.checkpointed` events persisted after every superstep.

No agent can invoke tools outside its declared allowlist:
- **Sentinel** has read-only GitHub and SonarQube polling tools. It cannot edit files or run commands.
- **Investigator** has read-only repository/log inspection tools and a sandboxed reproduction runner. It cannot edit source files or create branches.
- **Engineer** is the only agent allowed to prepare a git worktree and invoke the **Tirion** coding worker via Omega's `SubagentSupervisor` + `LocalSandbox({ inheritEnv: false })`.
- **Inspector** has independent verification tools (test, lint, typecheck, build, git diff policy check, SonarQube API quality gate check). It cannot edit source code or skip checks.
- **Morning Brief** has read-only aggregation tools over PostgreSQL and `runs/` logs. It cannot mutate tasks or call GitHub write APIs.

---

## 2. The Five Agents

### Agent 1: SENTINEL (`sentinel`)

- **Role:** Repository monitoring, event normalization, deduplication, and task creation.
- **Tools:**
  - `github_list_failed_workflow_runs`: Lists recent failed GitHub Actions runs on the monitored repository.
  - `sonarqube_search_open_issues`: Fetches open bugs, vulnerabilities, and maintainability issues from SonarQube Cloud.
  - `task_check_dedupe`: Checks PostgreSQL & Omega Memory to skip already-processed `(source, external_reference)` items unless new evidence exists.
- **Input:** `{ sessionId, repositoryId, fullName, defaultBranch, sonarProjectKey, sonarOrganization, sinceTimestamp }`
- **Output (`SentinelOutputSchema`):**
  ```ts
  {
    polledAt: string;
    discoveredTasks: Array<{
      taskId: string;               // Deterministic SHA-256 prefix of repo + source + externalRef
      repositoryId: string;
      source: "github_actions" | "sonarqube";
      externalReference: string;    // e.g., "run:123456:job:789" or "sonar:AYx..."
      title: string;
      failureSummary: string;
      evidenceRefs: string[];       // URLs, job IDs, rule keys, file paths
      severity: "critical" | "high" | "medium" | "low";
      initialRisk: "low" | "medium" | "high" | "prohibited";
      detectedAt: string;
    }>;
    skippedDuplicates: number;
  }
  ```
- **Hard constraints:** Never modifies source code, never creates branches, never triggers Tirion.

---

### Agent 2: INVESTIGATOR (`investigator`)

- **Role:** Evidence-based root-cause analysis, reproduction, confidence scoring, and remediation planning.
- **Tools:**
  - `github_fetch_job_logs`: Retrieves truncated, secret-redacted logs for a failed GitHub Actions job.
  - `repo_read_file_window`: Reads bounded line ranges of repository files (path-validated inside repo root).
  - `sonarqube_get_issue_context`: Retrieves rule description, affected file/line, and severity for a SonarQube issue.
  - `sandbox_reproduce_failure`: Runs an allowlisted test/check command in a read-only/clean checkout to attempt reproduction.
  - `memory_recall_similar_failures`: Queries `@future-agi/omega-memory` for prior investigations on the same repository/files.
- **Input:** Normalized task record from Sentinel.
- **Output (`InvestigationReportSchema`):**
  ```ts
  {
    taskId: string;
    problemDescription: string;
    diagnosisStatus:
      | "confirmed_root_cause"
      | "probable_root_cause"
      | "unconfirmed_hypothesis"
      | "cannot_reproduce";
    confidenceScore: number;        // 0.0 to 1.0
    supportingEvidence: string[];   // Exact log lines, stack traces, file:line refs
    affectedFiles: string[];        // Repo-relative paths
    reproduction: {
      attempted: boolean;
      reproduced: boolean;
      command?: string;
      exitCode?: number | null;
      outputSnippet?: string;
    };
    recommendedFix: string;
    allowedFiles: string[];         // Strict file list Engineer/Tirion may touch
    riskClassification: "low" | "medium" | "high" | "prohibited";
    verificationRequirements: Array<"test" | "lint" | "typecheck" | "build" | "sonarqube">;
    actionable: boolean;
    blockingReason?: string;
  }
  ```
- **Hard constraints:** Must never present a hypothesis as a confirmed diagnosis. If `diagnosisStatus` is `"unconfirmed_hypothesis"` or `"cannot_reproduce"`, or `riskClassification` is `"high"` / `"prohibited"`, the Policy Gate transitions the task to `blocked` instead of `approved_for_remediation`.

---

### Agent 3: ENGINEER (`engineer`)

- **Role:** Isolated code remediation via **Sonar Tirion**.
- **Tools:**
  - `git_prepare_worktree`: Creates or reuses an isolated git worktree and branch `nightwatch/<taskId>` off the default branch (never operates on the default branch).
  - `tirion_execute_coding_task`: Runs Tirion non-interactively via Omega's `SubagentSupervisor` + `CommandSubagentRunner` inside `LocalSandbox({ mode: "local", root: worktreePath, inheritEnv: false })`:
    ```bash
    tirion --prompt @<task-prompt-file> \
      --cd <worktreePath> \
      --access workspace \
      --prompt-permission-mode fail-on-ask \
      --timeout <timeoutSeconds> \
      --format result-json
    ```
  - `git_capture_diff`: Captures `git status --porcelain`, changed file list, and `git diff` into a durable artifact file.
- **Input (`CodingTask`):**
  ```ts
  {
    taskId: string;
    attemptNumber: number;
    repositoryPath: string;
    branchName: string;
    problem: string;
    evidence: string[];
    allowedFiles: string[];
    forbiddenPaths: string[];
    requiredChecks: string[];
    maxAttempts: number;
    previousVerificationFailure?: string;
  }
  ```
- **Output (`CodingResult`):**
  ```ts
  {
    taskId: string;
    attemptNumber: number;
    success: boolean;               // Process exited 0 AND produced non-empty, policy-compliant diff
    exitCode: number | null;
    tirionSessionId?: string;
    tirionOutcome?: string;
    changedFiles: string[];
    diffReference?: string;         // Path to saved .patch artifact
    summary: string;
    error?: string;
    startedAt: string;
    completedAt: string;
  }
  ```
- **Hard constraints:** Must invoke the real `tirion` CLI (never an LLM API stand-in). Must verify every modified file is within `allowedFiles` and outside `forbiddenPaths` (e.g., `.github/workflows`, auth/security configs, lockfiles unless explicitly allowed, `.env*`). Never claims verification passed.

---

### Agent 4: INSPECTOR (`inspector`)

- **Role:** Independent verification of diffs, tests, lint, typecheck, build, and SonarQube quality gate.
- **Tools:**
  - `policy_verify_diff`: Verifies changed files against `allowedFiles`, `forbiddenPaths`, diff size limits, and secret-leakage patterns.
  - `sandbox_run_verification_check`: Runs allowlisted repo scripts (`pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm build`) in the task worktree with timeouts and output caps.
  - `sonarqube_check_quality_gate`: Queries SonarQube Cloud `/api/qualitygates/project_status` and `/api/issues/search` (and `/api/ce/component` if analysis is in flight).
- **Input:** `{ taskId, attemptNumber, worktreePath, branchName, investigationReport, codingResult }`
- **Output (`VerificationReportSchema`):**
  ```ts
  {
    taskId: string;
    attemptNumber: number;
    accepted: boolean;
    checks: {
      diffPolicy: "passed" | "failed";
      test: "passed" | "failed" | "skipped";
      lint: "passed" | "failed" | "skipped";
      typecheck: "passed" | "failed" | "skipped";
      build: "passed" | "failed" | "skipped";
      sonarqube: "passed" | "failed" | "unavailable" | "skipped";
    };
    qualityGateStatus: "OK" | "ERROR" | "NONE" | "UNAVAILABLE";
    failureEvidence: string[];
    retryRecommended: boolean;
    verifiedAt: string;
  }
  ```
- **Hard constraints:**
  - Never accepts a fix solely because Tirion exited `0`.
  - Never treats an unavailable/timed-out SonarQube API as `"passed"` — marks the task `blocked` when SonarQube is required by policy and unreachable.
  - Rejects any modification to prohibited files immediately.
  - If verification fails and `attemptNumber < maxAttempts`, routes back to `engineer` with `failureEvidence`; otherwise marks task `failed`.

---

### Agent 5: MORNING BRIEF (`morning-brief`)

- **Role:** Evidence-backed overnight engineering handover report generation.
- **Tools:**
  - `session_aggregate_metrics`: Queries PostgreSQL for exact counts and records of the session (tasks by terminal state, verified fixes, confirmed GitHub PRs, failed/blocked tasks, verification records, recovery events).
  - `runs_read_session_timeline`: Reads `runs/<session>-night-shift.jsonl` and `runs/<session>-recovery-events.jsonl` to confirm timestamps and recovery milestones.
- **Input:** `{ sessionId, repositoryId }`
- **Output (`MorningReportSchema`):**
  - Executive summary
  - Session metadata (started, ended, duration, repository)
  - Work completed (verified fixes only, linked to verification records)
  - Pull requests (confirmed GitHub PR numbers & URLs only)
  - Unresolved / failed / blocked problems with exact reasons
  - Quality report (tests, lint, typecheck, build, SonarQube quality gate)
  - Recovery report (interruptions detected, checkpoints resumed, zero duplicated PRs)
  - Recommended next actions for the human engineer
- **Hard constraints:** Every number is computed deterministically from persisted PostgreSQL/JSONL records before the agent formats the narrative. Never counts an attempted fix as completed, never lists an unconfirmed PR, never claims a passing gate without an actual `"OK"` SonarQube response.

---

## 3. Task State Machine (15 States)

All transitions are validated in `src/orchestration/state-machine/` before updating PostgreSQL or advancing the Omega workflow. Invalid transitions throw a typed `InvalidStateTransitionError`.

```text
detected ──► queued ──► investigating ──► investigated ──► awaiting_policy
                                                                │
                        ┌────────────── blocked ◄───────────────┤
                        │                                       ▼
                        │                           approved_for_remediation
                        │                                       │
                        │                                       ▼
                        │                                  engineering ──► failed
                        │                                       │
                        │                                       ▼
                        │                                   verifying
                        │                                    │     │
                        │              verification_failed ◄─┘     └─► verified
                        │                │         │                      │
                        │                ▼         ▼                      ▼
                        │          engineering   failed              creating_pr ──► failed
                        │                                                 │
                        └─────────────────────────────────────────────────▼
                                                                     pr_created
```

*(Any non-terminal state may also transition to `cancelled` on explicit operator stop.)*

---

## 4. Omega Memory Usage (`@future-agi/omega-memory`)

- **Store:** `FileMemoryStore` persisted under `.nightwatch/omega/memory/` (scoped per repository).
- **What is stored:**
  - Confirmed root causes and affected file patterns (used by Investigator to speed up recurring failures).
  - Previously rejected remediation strategies (used by Engineer to avoid repeating failed approaches).
  - Known flaky test signatures and noisy SonarQube false-positive suppressions (read-only context, never overrides Inspector gates).
- **Security:** All text written to Omega Memory passes through secret redaction first.
