# Nightwatch — Staged Implementation Plan

> **Stage 0 Deliverable** — Concrete build roadmap aligned with Sections 16–19 of `master.md` and the December 23, 2026 11:59 PM IST submission deadline.

## 1. Prerequisites & Environment Actions Required Before/During Early Stages

Observed during Stage 0 local inspection:
- **Ready locally:** Node.js `v22.23.1` (`>=22.18.0`), `pnpm 12.23.0`, `git 2.43.0`, `gh 2.45.0`, Docker `29.6.1`.
- **Needs setup:**
  1. **Git repository:** Initialize `git init` and connect to a new public GitHub repository created during the hackathon (Stage 1).
  2. **PostgreSQL:** Run PostgreSQL 16 via `docker compose up -d` (Stage 1) since `psql` is not installed natively.
  3. **Sonar Tirion CLI:** Install via `curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh`, verify `tirion --version` and `tirion doctor --linux-sandbox`, and configure provider credentials + Vortex SonarQube connection (required before Stage 5 live tests and for hackathon build compliance).
  4. **External credentials (`.env`):** `GITHUB_TOKEN` (or GitHub App credentials), `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, LLM provider API key (for Omega agents and Tirion), `DATABASE_URL`.

---

## 2. Stage-by-Stage Execution Roadmap

Each stage ends with `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and a formal Stage Completion Report (`GO` / `NO-GO`).

| Stage | Scope | Key Deliverables | Verification Gate |
|---|---|---|---|
| **Stage 0** | Research & Technical Design *(Complete)* | `docs/architecture.md`, `docs/agent-design.md`, `docs/recovery-design.md`, `docs/security.md`, `docs/implementation-plan.md` | All Omega, Tirion, SonarQube, and GitHub APIs verified against official sources |
| **Stage 1** | Project Foundation | pnpm workspace, strict TS, Next.js 16 + Tailwind 4 web shell, Docker Compose PostgreSQL 16, Drizzle schema + migrations, Zod env config, structured JSONL logger (`runs/`), security utilities, Vitest setup, `.env.example`, `sonar-project.properties` | Clean install, DB migration runs, dev server starts, lint/typecheck/test/build pass |
| **Stage 2** | Omega Agent Foundation | Install `@future-agi/omega-core@1.4.2`, `@future-agi/omega-sdk@1.4.2`, `@future-agi/omega-memory@1.4.2`; Omega runtime, 5 agent definitions, `defineWorkflow` + `AgentWorkflowRunner`, 15-state machine, atomic `workflow.checkpointed` saver, `FileMemoryStore`, recovery runner, retry limits, idempotency keys | Integration tests prove Omega workflow runs, checkpoints to disk, survives simulated crash, and resumes without re-running completed steps |
| **Stage 3** | GitHub Repository Intelligence | `@octokit/rest` client (PAT + GitHub App support), repo metadata, failed workflow run & job log retrieval, event normalization & deterministic task deduplication, rate-limit backoff, safe isolated git worktree/branch manager | Unit + mocked integration tests + live read against target repo; default branch write blocked |
| **Stage 4** | Investigation & Triage | Sentinel polling workflow, Investigator root-cause analysis with log/file/repro tools, strict hypothesis vs confirmed diagnosis schema, confidence & risk classifier, deterministic Policy Gate blocking high/prohibited risk tasks | Unit + integration tests; unsafe tasks blocked; evidence retained in PostgreSQL & Omega Memory |
| **Stage 5** | Tirion Coding Worker | `SubagentSupervisor` + `LocalSandbox({ inheritEnv: false })` adapter invoking `tirion --prompt @file --cd <worktree> --access workspace --prompt-permission-mode fail-on-ask --format result-json`, stdout/stderr/exit-code/diff capture, `allowedFiles`/`forbiddenPaths` guard, interrupted-worker reconciliation | Unit tests with stand-in CLI + live Tirion execution on a real isolated worktree branch |
| **Stage 6** | SonarQube & Verification | SonarQube Cloud client (`/api/issues/search`, `/api/qualitygates/project_status`, `/api/ce/component`, `/api/measures/component`), Inspector agent running allowlisted test/lint/typecheck/build + SonarQube gate, bounded retry loop back to Engineer, unavailable-service blocks promotion | Unit + mocked tests + live SonarQube Cloud query; failed/unavailable checks never promote |
| **Stage 7** | GitHub Draft PR Automation | Commit & push isolated `nightwatch/<taskId>` branch, structured evidence-backed PR body generator, intent-first `pull_requests` DB record, idempotent draft PR creation (`draft: true`), restart PR reconciliation | Duplicate-PR prevention & mid-PR-creation crash recovery tests pass; live draft PR verified |
| **Stage 8** | Morning Brief & Web Dashboard | Morning Brief agent + deterministic metric aggregator + Markdown/JSON export; Next.js dark-first devops dashboard (Overview, Repositories, Night Shifts, Tasks, Pull Requests, Reports, Settings) wired to live PostgreSQL & `runs/` data | Browser-verified UI across all 7 views; zero fabricated stats; responsive dark-first layout |
| **Stage 9** | 6-Hour Autonomous Night Shift & Pull-the-Plug | `DurableRunDueTaskScheduler` + `SqliteDurableRunStore` continuous scheduler, startup crash recovery, `SIGKILL` Pull-the-Plug test across all 5 crash points, genuine 6+ hour unattended run with append-only `runs/` logs | Real 6+ hour timestamped `runs/*.jsonl` evidence + verified `SIGKILL` recovery without duplicate PRs |
| **Stage 10** | Final Hardening & Submission | Full security review & test suite, SonarQube Cloud main-branch quality gate passing, final README, 3-minute demo script & recording, sponsor feedback form, submission links | All Section 2 qualification gates passing with verifiable evidence |

---

## 3. Identified Technical Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Tirion CLI not yet installed or bubblewrap missing in WSL2 | Blocks Stage 5 live coding worker | Verify `tirion doctor --linux-sandbox` early; install `bubblewrap` if needed (`sudo apt install bubblewrap`); design adapter with clean interface testable via stand-in CLI in CI and real `tirion` locally. |
| SonarQube Cloud analysis latency after pushing a branch | Inspector might read a stale quality gate | Poll `/api/ce/component` for pending/in-progress Compute Engine tasks with a bounded timeout; if still unavailable, mark `blocked` rather than `passed`. |
| LLM provider rate limits or transient outages during 6-hour run | Could abort unattended session | Use Omega's durable run queue + exponential backoff; Tirion exit code `75` triggers safe retry; all completed supersteps remain checkpointed. |
| Next.js 16 + Drizzle + Omega ESM compatibility | Build or bundler friction with native SQLite/Node modules in `omega-core` | Keep Omega runtime and worker processes in `src/` (pure Node ESM via `tsx`/compiled JS) and have `apps/web` communicate via PostgreSQL + clean API/worker boundary rather than bundling `omega-core` into browser/edge bundles. |
| Time window to December 23, 2026 deadline | Late 6-hour run risks missing submission | Start the first real 6-hour qualification run immediately upon completing Stage 8/9 (target no later than December 21), leaving 48 hours for hardening, SonarQube fixes, and demo recording. |
