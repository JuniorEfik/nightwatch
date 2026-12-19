# Nightwatch — Durability, Checkpointing & Crash Recovery Design

> **Stage 0 Deliverable** — Designed directly on verified Omega durability primitives (Cookbook Recipes 39, 41, 44, and 52) to pass the Pull-the-Plug Test and the 6-hour unattended execution gate.

## 1. Recovery Philosophy

Nightwatch assumes the Node.js process can receive `SIGKILL` (power loss, OOM, terminal kill, container restart) at **any** instruction. Recovery must:

1. Never restart a completed workflow from step 1.
2. Never duplicate an external side effect (duplicate GitHub PR, duplicate branch force-push, duplicate task creation).
3. Reconcile external state before retrying any in-flight side effect.
4. Record every recovery event durably in PostgreSQL (`audit_events`, `night_shift_sessions.recovery_count`) and in `runs/<date>-recovery-events.jsonl`.

---

## 2. Three-Layer Persistence Model

### Layer A — Omega Workflow Checkpoints (Recipe 39 pattern)
- Every task workflow runs on `AgentWorkflowRunner` with an `onEvent` handler that listens for `event.kind === "workflow.checkpointed"`.
- Because Omega awaits `onEvent` before scheduling the next superstep, our checkpoint saver performs an **atomic write-through**:
  1. Write `{ workflowRunId, taskId, sessionId, checkpoint, savedAt }` to `.nightwatch/omega/checkpoints/<taskId>.json.tmp`.
  2. `fsync` + `renameSync` over `.nightwatch/omega/checkpoints/<taskId>.json`.
  3. Append a compact record to `.nightwatch/omega/checkpoints/<taskId>.history.jsonl`.
  4. Update `night_shift_sessions.last_checkpoint_at` in PostgreSQL.
- On restart, `AgentWorkflowRunner.resume(workflow, { input: checkpoint.state.input }, { checkpoint })` resumes directly at `checkpoint.nextNodeIds` with all prior node outputs intact.

### Layer B — Omega Durable Schedule & Run Store (Recipe 41 pattern)
- For the 6-hour continuous night shift, Sentinel polling is driven by `DurableRunController`, `DurableRunDueTaskScheduler`, and `SqliteDurableRunStore` (stored at `.nightwatch/omega/runs.sqlite`) with `cadence: "interval"` and `intervalMs` (default 5 minutes / 300,000 ms).
- `runDueOmegaDurableTaskSchedules` computes deterministic epoch IDs (`<scheduleId>::<taskId>::<epochId>`), preventing duplicate poll runs if the process restarts mid-interval.
- `lastRunAt` is persisted in `.nightwatch/omega/schedule.json` via atomic temp-file rename only after a poll cycle finishes cleanly.

### Layer C — Omega Subagent Session Store (Recipe 52 pattern)
- Engineer executes Tirion through `SubagentSupervisor` backed by `FileSubagentSessionStore` (`.nightwatch/omega/subagents/`).
- Each Tirion invocation gets a persisted session record (command, worktree path, startedAt, status, exitCode, stdout/stderr artifact paths).

---

## 3. Crash-Point Recovery Matrix (The Pull-the-Plug Test)

Every required crash point from Section 15 of `master.md` has a deterministic reconciliation procedure on startup:

| Crash Point | State on Disk / DB at Crash | Reconciliation & Resume Action on Restart |
|---|---|---|
| **1. Before Investigation** (`detected` / `queued`) | Task row exists in PostgreSQL; no investigation checkpoint yet. | Resume from `investigator` step. Sentinel does not re-create the task because `taskId` is deterministic (`repo + source + externalRef`). |
| **2. During Investigation** (`investigating`) | Task is `investigating`; last Omega checkpoint has `investigator` in `nextNodeIds`. | Re-run `investigator` cleanly (read-only tools are naturally idempotent). Log recovery event. |
| **3. During Tirion Execution** (`engineering`) | `investigator` output is already in the saved checkpoint; worktree `nightwatch/<taskId>` may contain partial edits or an orphaned child process. | 1. Inspect `FileSubagentSessionStore` for any orphaned `running` session and mark it `interrupted`.<br>2. Check worktree `git status`: if a clean commit or valid completed Tirion result artifact already exists, advance to `verifying`; otherwise reset dirty uncommitted worktree state (`git checkout -- . && git clean -fd` inside the isolated worktree only) and resume `engineer` without re-running `investigator`. |
| **4. During Verification** (`verifying`) | `investigator` and `engineer` outputs + saved diff artifact exist in the checkpoint; `verification_records` has no completed row for this attempt. | Resume at `inspector` step. Do not re-run `investigator` or `engineer`/Tirion. |
| **5. During GitHub PR Creation** (`creating_pr`) | `pull_requests` table has a row with `status = 'intent_recorded'` and `branch_name = 'nightwatch/<taskId>'` written **before** calling GitHub. | 1. Query GitHub `pulls.list({ head: "<owner>:nightwatch/<taskId>", state: "all" })`.<br>2. If PR already exists on GitHub: reconcile `github_pr_id`, `github_pr_number`, `github_pr_url`, set `status = 'draft'`, transition task to `pr_created` — **zero duplicate PRs**.<br>3. If PR does not exist: verify branch is pushed, then create draft PR once and persist the confirmed result. |

---

## 4. Startup Recovery Sequence

When Nightwatch boots (or resumes a session):

1. Open PostgreSQL and verify connectivity (with bounded retry/backoff).
2. Query `night_shift_sessions` for any session in `running` or `recovering` state.
3. Mark the session `recovering`, increment `recovery_count`, and write a `session.recovery_started` event to `audit_events` and `runs/<date>-recovery-events.jsonl`.
4. Load all non-terminal tasks for that session (`detected` through `creating_pr`).
5. For each task:
   - Load its latest atomic Omega checkpoint from `.nightwatch/omega/checkpoints/<taskId>.json`.
   - Execute the Crash-Point Recovery Matrix reconciliation above.
   - Resume the `AgentWorkflowRunner` from `checkpoint` without repeating `checkpoint.completedNodeIds`.
6. Transition session status back to `running`, write `session.recovery_completed`, and re-arm the Omega interval scheduler.

---

## 5. Six-Hour Unattended Qualification Logging (`runs/`)

Every night shift writes append-only UTC-timestamped NDJSON records to `runs/`:

- `runs/YYYY-MM-DD-night-shift.jsonl` — Every poll cycle, task state transition, agent start/finish, Tirion invocation, verification check, and PR creation.
- `runs/YYYY-MM-DD-recovery-events.jsonl` — Every detected interruption, checkpoint loaded, external state reconciliation, and resumed step.
- `runs/YYYY-MM-DD-night-shift-summary.json` — Machine-readable snapshot updated at checkpoints and finalized at session end.

Each JSONL line conforms to:
```ts
{
  timestamp: string;          // ISO-8601 UTC
  sessionId: string;
  taskId?: string;
  agent: string;              // "sentinel" | "investigator" | "engineer" | "inspector" | "morning-brief" | "orchestrator"
  eventType: string;
  operation: string;
  result: "started" | "succeeded" | "failed" | "blocked" | "recovered" | "skipped";
  durationMs?: number;
  checkpointRef?: string;
  error?: string;
}
```
All log lines pass through the secret redactor before hitting disk.
