# Nightwatch — Operations Guide

How to run, monitor, and recover Nightwatch in practice.

## 1. Prerequisites

- Node.js ≥ 22.18, pnpm 12.23 (via `corepack enable` / `packageManager` field)
- Docker (for the local PostgreSQL 16 container) or any reachable PostgreSQL 16
- `git` on `PATH`
- Sonar Tirion CLI (`tirion`) — see the [Tirion setup](#tirion-setup) below
- A GitHub token with `repo` + `workflow` scope (PAT) or GitHub App credentials
- SonarQube Cloud token (`SONAR_TOKEN`) and project key/org
- An Omega model provider key (e.g. `NVIDIA_API_KEY`)

## 2. First-time setup

```bash
pnpm install
cp .env.example .env        # fill in credentials
docker compose up -d        # PostgreSQL on localhost:5432
pnpm db:migrate             # apply drizzle/ migrations
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

## 3. Environment variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (dashboard + records) |
| `GITHUB_TOKEN` / `GITHUB_APP_*` | GitHub auth (`GITHUB_TOKEN` for local dev) |
| `GITHUB_OWNER`, `GITHUB_REPO` | Target repository to monitor |
| `NIGHTWATCH_LOCAL_CLONE_PATH` | Local clone of the target repository (worktrees are created from it) |
| `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, `SONAR_HOST_URL` | SonarQube Cloud |
| `OMEGA_MODEL_PROVIDER`, `OMEGA_MODEL_ID` | Omega model (e.g. `nvidia` / `nvidia/nemotron-3-ultra-550b-a55b`) |
| `NVIDIA_API_KEY` / other provider keys | Model provider credential (forwarded only to Tirion) |
| `TIRION_BIN`, `TIRION_HOME`, `TIRION_SETTINGS_PATH`, `TIRION_TIMEOUT_SECONDS`, `TIRION_ACCESS_LEVEL` | Tirion CLI invocation |
| `NIGHTWATCH_DATA_DIR` (default `.nightwatch`) | Durable file state: checkpoints, artifacts, session state, memory |
| `NIGHTWATCH_RUNS_DIR` (default `runs`) | Append-only JSONL logs |
| `NIGHTWATCH_POLL_INTERVAL_MS` (default 300000) | Sentinel poll interval |
| `NIGHTWATCH_SESSION_TARGET_HOURS` (default 6) | How long a night shift runs |
| `NIGHTWATCH_MAX_REMEDIATION_ATTEMPTS` (default 2) | Bounded Engineer attempts per task |

All filesystem paths are resolved to absolute paths at startup so child processes (git
worktrees, Tirion) are unaffected by the working directory.

## 4. Tirion setup

```bash
tirion --version
tirion doctor
```

`TirionExecutor` invokes:

```
tirion --prompt @<prompt-file> --cd <isolated-worktree> --access workspace \
  --prompt-permission-mode fail-on-ask --timeout <seconds> --format result-json
```

The worker runs under Omega's `LocalSandbox({ inheritEnv: false })`. Only allowlisted provider
keys (`NVIDIA_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`) are forwarded;
`GITHUB_TOKEN`, `SONAR_TOKEN`, `DATABASE_URL` are never passed. Provider settings live in
`~/.tirion/config/user-settings.toml` (or `TIRION_SETTINGS_PATH`).

## 5. Running a night shift

```bash
pnpm session:run
```

The orchestrator:

1. Registers the repository in PostgreSQL and creates a session row.
2. Polls GitHub Actions failed runs + SonarQube issues via Sentinel (interval-gated by
   `NightwatchScheduler`; `lastRunAt`/`due` state in `.nightwatch/omega/schedule.json`).
3. For each recommended task, runs the Omega task workflow (`src/orchestration/workflows/task-workflow.ts`):
   investigate → policy gate → engineer (Tirion) → verify → PR intent → draft PR → final.
4. Checkpoints every superstep to `.nightwatch/omega/checkpoints/<taskId>.json`.
5. Logs every event as redacted NDJSON to `runs/<date>-night-shift.jsonl` and projects it into
   PostgreSQL so the dashboard updates live.
6. Sleeps until the next poll is due on the wall clock (`NightwatchScheduler.nextDueAt()`), then repeats until
   `NIGHTWATCH_SESSION_TARGET_HOURS` elapses or SIGINT/SIGTERM is received.
7. Writes `runs/<date>-night-shift-summary.json` on exit.

To stop: `Ctrl-C` / `SIGTERM` (graceful), or `SIGKILL` (crash — recovery handles it on restart).
`SIGINT`/`SIGTERM` sets session status to `stopped`; a crashed session stays `running` on disk
with a stale heartbeat, and is recovered on next start.

## 6. Inspecting execution logs

- `runs/<date>-night-shift.jsonl` — every poll, task transition, agent event, Tirion run, verification, PR event.
- `runs/<date>-recovery-events.jsonl` — interruption/recovery events.
- `runs/<date>-night-shift-summary.json` — session summary (cycles, tasks processed, recoveries).
- `.nightwatch/omega/session-state.json` — live state (status, heartbeat, tasks).
- `.nightwatch/artifacts/tasks/<taskId>/{evidence,investigation,coding,verification,pr}/` — per-task artifacts.
- `.nightwatch/omega/checkpoints/<taskId>.json` — Omega workflow checkpoint.

Secrets are redacted from every JSONL line before it is written. `jq` works well, e.g.:

```bash
jq -c 'select(.eventType=="task.state_transition" or .eventType=="verification.completed")' \
  runs/2026-12-18-night-shift.jsonl
```

## 7. Dashboard

```bash
pnpm dev      # or: pnpm build && pnpm start
# open http://localhost:3000
```

Pages: `/dashboard`, `/repositories`, `/sessions`, `/sessions/[id]`, `/tasks`, `/tasks/[id]`,
`/pull-requests`, `/reports` (Morning Report + Markdown/JSON export at `/api/reports/export`),
`/settings`.

The dashboard reads PostgreSQL (`night_shift_sessions`, `engineering_tasks`, `agent_executions`,
`verification_records`, `pull_requests`, `audit_events`). The session runner writes these rows
via `SessionEventProjector`, so a live run updates the UI. To backfill a finished run from its
log file:

```bash
pnpm replay:db runs/2026-12-18-night-shift.jsonl   # idempotent
```

## 8. Recovering after interruption

Recovery is automatic on process restart if `.nightwatch/omega/session-state.json` is in
`running` or `recovering`:

1. On startup the orchestrator marks the session `recovering`, increments `recoveryCount`, and
   logs `Startup recovery detected…` to the recovery events file.
2. It scans tasks whose status is non-terminal, loads each checkpoint
   (`.nightwatch/omega/checkpoints/<taskId>.json`), and resumes the Omega workflow from the
   last completed node without repeating completed nodes (e.g. investigation is not re-run).
3. If the task was in the PR-creation phase, it reconciles with GitHub: an existing open PR on
   `nightwatch/<taskId>` is reused (no duplicate PR), or a new draft PR is created once.
4. `runs/<date>-recovery-events.jsonl` records every recovery step.

Run the drill locally:

```bash
# terminal 1 — start and wait for "drill.engineering_started" in $DIR/runs/*.jsonl
NW_DRILL_DIR=/tmp/nightwatch-drill NW_DRILL_MODE=run pnpm session:drill
# then SIGKILL the process from another terminal
# terminal 2 — resume on the same directory
NW_DRILL_DIR=/tmp/nightwatch-drill NW_DRILL_MODE=resume pnpm session:drill
```

The automated test `tests/orchestration/pull-the-plug.test.ts` exercises a real SIGKILL
mid-engineering and a repeated (two consecutive SIGKILL) restart, asserting that investigation
runs once, verification runs once, the PR is created exactly once, and recovery events are logged.
Archived evidence from real drill runs: `runs/archive/pull-the-plug-drill-2026-12-18/` and
`runs/archive/pull-the-plug-repeated-restart-2026-12-18/`.

## 9. Verification & safety gates

- `evaluateRemediationPolicy` (policy gate): blocks non-actionable, low-confidence, high/prohibited-risk
  or scope-less investigations.
- `evaluateDiffPolicy`: only files in the task's `allowedFiles` may change; `.github/workflows`,
  `.env*`, `sonar-project.properties`, auth/migrations paths are forbidden.
- Inspector runs repo checks via allowlisted `pnpm`/`npm`/`npx`/`node` (no shell), with timeouts,
  redacted output tails, and the SonarQube Cloud quality gate. Unavailable services block rather
  than pass.
- Pull requests are always `draft: true` on `nightwatch/<taskId>` branches; force-push is rejected;
  there is no merge code path.

## 10. Troubleshooting

| Symptom | Check |
|---|---|
| `database.unavailable` event | `DATABASE_URL`, `docker compose ps`; runner continues with file state |
| `TirionNotConfiguredError` | `tirion doctor`, `TIRION_BIN`, `~/.tirion` settings, provider key present |
| Tirion timeout / 429 | provider capacity; retried within the bounded attempt loop (`NIGHTWATCH_MAX_REMEDIATION_ATTEMPTS`) |
| `sonarqube: ... unavailable` | network/DNS to sonarcloud.io; client retries ~30 s then blocks the task (never false-passes) |
| Polls skipped (`not_due`) | clock drift between monotonic timer and wall clock; loop now sleeps until `nextDueAt()` |
| Dashboard empty | run `pnpm replay:db runs/<date>-night-shift.jsonl`, or check the session is live and projected into DB |
