# Nightwatch

> **Your engineering team never sleeps.**  
> Autonomous overnight repository health management built for **WeMakeDevs NightShift 2026** with **Future AGI Omega**, **Sonar Tirion**, and **SonarQube Cloud**.

## 1. What Nightwatch does

Nightwatch monitors software repositories overnight, investigates failing CI pipelines and
actionable SonarQube Cloud findings, delegates targeted code fixes to **Sonar Tirion**, verifies
every change independently (tests, lint, typecheck, build, and the SonarQube quality gate),
prepares **draft** pull requests for human approval, and delivers an evidence-backed **Morning
Report**.

It runs as a long-lived session (`pnpm session:run`): Sentinel polls GitHub Actions and SonarQube
Cloud, each discovered issue flows through a durable Omega workflow
(Investigate → Policy gate → Engineer/Tirion → Verify → Draft PR), and every step is checkpointed
to disk and logged to `runs/` as append-only, secret-redacted NDJSON.

## 2. Why it exists

Developers lose hours every week investigating the same classes of CI failures and routine
code-quality issues. Nightwatch turns that repetitive overnight triage into a background workflow:
unattended detection, investigation, bounded remediation, independent verification, and a clear
morning handover — with **human approval required before any merge**.

## 3. How the agents work

Five specialized Omega agents (`src/agents/`) each have a distinct responsibility:

| Agent | Responsibility |
|---|---|
| **Sentinel** | Polls GitHub Actions failed workflow runs and SonarQube Cloud issues; normalizes and dedupes tasks; records evidence. |
| **Investigator** | Extracts structured evidence from CI logs (error lines, stack frames, candidate files, secret redaction), reads source excerpts, reproduces the failure in an allowlisted sandbox, and produces a validated `InvestigationReport` (diagnosis status, confidence, affected/allowed files, risk, verification requirements). |
| **Engineer** | Runs the Sonar Tirion CLI headlessly inside an isolated git worktree (`nightwatch/<taskId>` branch) with strict allowed/forbidden file scope; captures the diff and validates it against the diff policy. |
| **Inspector** | Independently verifies the change: runs repo test/lint/typecheck/build via a command allowlist, evaluates the SonarQube Cloud quality gate and open issues, and returns a deterministic accept/retry/block decision. |
| **Morning Brief** | Produces the Morning Report (Markdown/JSON) from persisted session artifacts and logs: investigated issues, verified fixes, draft PRs, quality results, recovery history, unresolved items, and items needing human attention. |

Deterministic safety gates live outside the LLM: the remediation policy gate, diff scope guard
(`allowedFiles`/`forbiddenPaths`), command allowlist, path validator, and draft-only PR creation
(`src/agents/contracts.ts`, `src/integrations/tirion/guard.ts`, `src/security/*`).

## 4. How Omega orchestrates them

Future AGI Omega (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`)
provides the real orchestration runtime:

- **Task workflow**: `defineWorkflow` + Omega `AgentWorkflowRunner` (`src/orchestration/workflows/task-workflow.ts`,
  `src/orchestration/runner.ts`) runs the ordered steps `input → investigate → policy_gate →
  engineer_attempt → run_verification → verification_gate → reconcile_pr_intent → create_draft_pr → final`
  with a bounded retry loop back to `engineer_attempt` (max attempts from env).
- **Durable checkpoints**: every superstep is saved atomically (`workflow.checkpointed`,
  `.nightwatch/omega/checkpoints/<taskId>.json`) and a durable tool journal is kept, so
  `AgentWorkflowRunner.resume()` skips completed nodes after a crash.
- **Scheduling**: poll cadence uses Omega's `runDueOmegaDurableTaskSchedules` wrapped by
  `NightwatchScheduler` (`src/orchestration/scheduling/scheduler.ts`); the orchestrator loop sleeps
  until the scheduler is actually due.
- **Memory**: `FileMemoryStore`-backed `NightwatchMemory` stores investigation/episodic notes.
- **Subagent supervision**: `TirionExecutor` uses Omega `SubagentSupervisor` + `LocalSandbox({ inheritEnv: false })`
  + `FileSubagentSessionStore` to invoke and track the Tirion worker.
- **Session orchestration**: `NightShiftOrchestrator` (`src/orchestration/session/orchestrator.ts`)
  drives cycles, 15-state task lifecycle, startup recovery scan, and session summaries.
- **Dashboard projection**: `SessionEventProjector` mirrors logged events into PostgreSQL
  (`night_shift_sessions`, `engineering_tasks`, `agent_executions`, `verification_records`,
  `pull_requests`, `audit_events`) so the Next.js dashboard reflects live and historical runs.

## 5. How Tirion is invoked

`TirionExecutor` (`src/integrations/tirion/executor.ts`) invokes the official Sonar Tirion CLI
non-interactively in an isolated git worktree:

```bash
tirion --prompt @<prompt-file> --cd <worktree> \
  --access workspace --prompt-permission-mode fail-on-ask \
  --timeout <seconds> --format result-json
```

- Only files in the task's `allowedFiles` may be modified; forbidden paths include `.git`,
  `.env*`, `.github/workflows`, `sonar-project.properties`, auth/security/migrations paths.
- The sandbox does not inherit the host environment: only allowlisted model-provider keys
  (`NVIDIA_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`) are forwarded;
  `GITHUB_TOKEN`, `SONAR_TOKEN`, and `DATABASE_URL` are never passed to Tirion.
- `result-json` is parsed for outcome/session/usage/error; stdout/stderr are secret-redacted and
  truncated; the post-run worktree diff is captured and validated.

## 6. How SonarQube verifies changes

`SonarQubeClient` (`src/integrations/sonarqube/client.ts`) talks to SonarQube Cloud with Bearer
auth and bounded retries (~30 s window covering transient network/DNS failures):

- `api/issues/search` — open BUG/VULNERABILITY/CODE_SMELL issues (Sentinel discovery +
  Inspector blocker/critical issue check).
- `api/qualitygates/project_status` — the project quality gate for the target branch
  (Inspector verification: `OK` passes; `ERROR` / `NONE` / `UNAVAILABLE` never pass).
- `api/measures/component`, `api/ce/component` — measures and analysis task status.

If SonarQube is required and unreachable, the task is marked `blocked` — an unavailable
verification service is never interpreted as success.

## 7. How to configure GitHub

1. Create a fine-grained or classic PAT with `repo` + `workflow` scope (or a GitHub App with the
   `GITHUB_APP_ID` / `GITHUB_APP_INSTALLATION_ID` / `GITHUB_APP_PRIVATE_KEY` variables).
2. Set `GITHUB_TOKEN`, `GITHUB_OWNER`, and `GITHUB_REPO` in `.env`.
3. Clone the target repository locally and set `NIGHTWATCH_LOCAL_CLONE_PATH` to it.
   Nightwatch creates isolated `git worktree`s from this clone; it never commits to or pushes
   the default branch.
4. OPTIONAL: set `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, `SONAR_HOST_URL` for
   SonarQube Cloud discovery and quality-gate verification.

The GitHub adapter (`src/integrations/github/client.ts`) lists failed workflow runs, downloads
job logs, and creates **draft** pull requests on `nightwatch/<taskId>` branches only; it refuses
`main`/`master` heads and has no merge code path.

## 8. How to start a night shift

```bash
# 1. Install dependencies
pnpm install

# 2. Configure environment
cp .env.example .env     # fill in GitHub / SonarQube / provider credentials

# 3. Start local PostgreSQL 16 (or point DATABASE_URL at your database)
docker compose up -d

# 4. Apply Drizzle migrations
pnpm db:migrate

# 5. Run quality gates
pnpm lint && pnpm typecheck && pnpm test && pnpm build

# 6. Run the web dashboard (optional, for live visibility)
pnpm dev                 # or: pnpm build && pnpm start  → http://localhost:3000

# 7. Start an autonomous night shift session
#    Requires GITHUB_OWNER, GITHUB_REPO, NIGHTWATCH_LOCAL_CLONE_PATH in .env.
#    Runs until NIGHTWATCH_SESSION_TARGET_HOURS (default 6) or SIGINT/SIGTERM.
pnpm session:run
```

By default the session polls every 5 minutes (`NIGHTWATCH_POLL_INTERVAL_MS=300000`) for 6 hours
(`NIGHTWATCH_SESSION_TARGET_HOURS=6`) with up to 2 remediation attempts per task
(`NIGHTWATCH_MAX_REMEDIATION_ATTEMPTS`). See `docs/operations.md` for details.

## 9. How to inspect execution logs

Every session writes append-only, UTC-timestamped, secret-redacted NDJSON to `runs/`:

- `runs/YYYY-MM-DD-night-shift.jsonl` — every poll, task transition, agent event, Tirion
  execution, verification check, and PR outcome.
- `runs/YYYY-MM-DD-recovery-events.jsonl` — interruptions, restored checkpoints, reconciled operations.
- `runs/YYYY-MM-DD-night-shift-summary.json` — session summary (status, cycles, tasks processed, recoveries).

Related durable state lives in `.nightwatch/` (ignored by git): `omega/session-state.json`,
`omega/checkpoints/`, `omega/dedupe.json`, `omega/pr-intents.json`, `artifacts/tasks/<taskId>/`.

```bash
jq -c 'select(.eventType=="task.state_transition" or .eventType=="verification.completed")' \
  runs/2026-12-18-night-shift.jsonl
```

The dashboard (`/dashboard`, `/sessions`, `/tasks`, `/pull-requests`, `/reports`) reads the same
data from PostgreSQL; to backfill a finished run's log into the database:

```bash
pnpm replay:db runs/2026-12-18-night-shift.jsonl   # idempotent
```

## 10. How to recover after interruption

Recovery is automatic on restart when `.nightwatch/omega/session-state.json` shows a `running`
or `recovering` session:

1. Startup marks the session `recovering`, increments `recoveryCount`, and logs a recovery event.
2. Non-terminal tasks are resumed from their last Omega checkpoint
   (`.nightwatch/omega/checkpoints/<taskId>.json`) without repeating completed nodes
   (e.g. investigation is not re-run).
3. PR creation is reconciled with GitHub: an existing open PR on `nightwatch/<taskId>` is reused
   (no duplicate PR); otherwise one draft PR is created.
4. All recovery actions are recorded in `runs/<date>-recovery-events.jsonl`.

Drill it locally:

```bash
# start; kill with SIGKILL once "drill.engineering_started" appears in $DIR/runs/*.jsonl
NW_DRILL_DIR=/tmp/nightwatch-drill NW_DRILL_MODE=run pnpm session:drill
# restart on the same directory to resume from the checkpoint
NW_DRILL_DIR=/tmp/nightwatch-drill NW_DRILL_MODE=resume pnpm session:drill
```

`tests/orchestration/pull-the-plug.test.ts` exercises a real SIGKILL mid-engineering and a
repeated two-SIGKILL restart (investigation once, verification once, PR once, `recoveryCount: 2`,
recovery events logged). Archived drill evidence: `runs/archive/pull-the-plug-drill-2026-12-18/`
and `runs/archive/pull-the-plug-repeated-restart-2026-12-18/`.

## 11. How to run tests

```bash
pnpm lint            # ESLint
pnpm typecheck       # tsc --noEmit (root + apps/web)
pnpm test            # Vitest (128 tests: unit, integration, orchestration, security, recovery)
pnpm test --coverage # coverage + lcov report at coverage/lcov.info
pnpm build           # Next.js production build
```

Test suites cover: config/env, logger redaction, path validation, command allowlist, state
machine, Omega workflow/checkpoint/resume, GitHub intelligence, investigation/evidence/reproduce,
Tirion worker (stand-in CLI), SonarQube + Inspector verification, PR automation, Morning Report,
orchestrator sessions + recovery, real-process pull-the-plug, and `tests/security/`.

## 12. Qualification evidence (real runs)

- **Six-hour unattended qualification run** — session `nw-session-1797605962004`, started
  `2026-12-18T14:59:22Z`, ended `2026-12-18T20:59:22Z` (6.000 h, 71 poll cycles, 0 gaps, 0 failed
  cycles, 1 task remediated end-to-end → draft PR #4 on `JuniorEfik/nightwatch-sandbox`).
  Evidence: `runs/2026-12-18-night-shift.jsonl` (190 events) and
  `runs/2026-12-18-night-shift-summary.json`. Earlier partial attempts (interrupted by host
  suspend / transient provider outage) are preserved honestly in `runs/archive/`.
- **Pull-the-plug recovery evidence** — `runs/archive/pull-the-plug-drill-2026-12-18/` and
  `runs/archive/pull-the-plug-repeated-restart-2026-12-18/` (recovery events + operation counters).
- **Live integration verification** — GitHub Actions failure detection, Tirion execution, SonarQube
  quality gate, and draft PR creation all ran against the real sandbox repository
  (`https://github.com/JuniorEfik/nightwatch-sandbox`, draft PR #4).

## 13. Known limitations

- **Single target repository per process** — `GITHUB_OWNER`/`GITHUB_REPO` select one monitored
  repository per session; multi-repository concurrent sessions are not implemented (the dashboard
  lists multiple repositories, but each session targets one).
- **Deterministic investigation by default** — `InvestigationService` uses deterministic log/file
  evidence analysis; the optional LLM-assisted analyzer is implemented and tested but is not wired
  into the CLI session runner. Omega agents are defined and used for workflow orchestration/prompts.
- **Tirion capability is bounded** — the Engineer prompt is intentionally narrow (fix failing tests
  within `allowedFiles`). Complex multi-module refactors may be rejected by the diff policy.
- **SonarQube free-plan gate** — the target sandbox project uses the default "Sonar way" quality
  gate; custom gates require a paid SonarCloud plan.
- **Remediation is limited to test failures / straightforward issues** — high-risk or prohibited
  paths (auth, migrations, CI workflows, .env) are always blocked for human review.
- **Dashboard needs PostgreSQL for live data** — the session runner projects events into
  PostgreSQL; without a database it runs file-backed and the dashboard shows empty state.
  A finished run can be backfilled with `pnpm replay:db`.
- **Checkpoint/dedupe state is local files** (`.nightwatch/`), not in PostgreSQL; multi-host
  deployments would need shared storage for checkpoints.
- **No automatic merging or deploys** by design; all PRs are drafts requiring human approval.
- **Demo video and sponsor feedback** are manual submission steps (not generated by the repo).
- **Host clock drift** — on WSL2 the monotonic timer can run faster than the wall clock; the
  orchestrator now sleeps until the scheduler's wall-clock `nextDueAt()` so poll cadence stays
  correct.

## 14. Architecture & documentation

- `docs/architecture.md` — system architecture and data flows
- `docs/agent-design.md` — agent contracts, prompts, state machine, verification policy
- `docs/recovery-design.md` — durability layers, crash-point recovery matrix, qualification logging
- `docs/security.md` — trust boundaries, prompt-injection defenses, secret redaction
- `docs/implementation-plan.md` — staged implementation plan and gates
- `docs/operations.md` — setup, environment, logging, dashboards, recovery, troubleshooting
- `docs/demo-script.md` — 3-minute demo video script

## 15. Status

All stages are complete per `docs/implementation-plan.md` (Stages 0–10). Stage 10 covers the final
security review (15 dedicated security tests + prompt-injection delimiter fix), full test suite
(128 tests), production build, SonarQube Cloud configuration, six-hour evidence verification,
repeated pull-the-plug demonstration, dashboard visual inspection, final README, demo script, and
submission preparation. See the final completion report for remaining manual items (demo video
recording, sponsor feedback form, submission links).
