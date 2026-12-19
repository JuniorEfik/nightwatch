# Nightwatch — 3-Minute Demo Script

Target length: **3:00 max** (hard limit for submission). Show real, working system output; use the
recorded 6-hour qualification run (`runs/2026-12-18-night-shift.jsonl`, session
`nw-session-1797605962004`) and the live sandbox repo (`JuniorEfik/nightwatch-sandbox`,
draft PR #4) as evidence. Do not spend most of the video explaining architecture.

## Pre-recording checklist

- `pnpm build && pnpm start` (or `pnpm dev`) with `.env` loaded; PostgreSQL running; dashboard
  shows the real overnight session data.
- `runs/2026-12-18-night-shift.jsonl` present; terminal font large; window 1440×900.
- Have these tabs/windows ready:
  1. Dashboard — `/dashboard`
  2. Night Shifts + session timeline — `/sessions`
  3. Tasks + task detail — `/tasks/nw-1bb5453c963a35fd`
  4. Pull Requests — `/pull-requests`
  5. Reports (Morning Report) — `/reports`
  6. GitHub tab — draft PR #4 (`https://github.com/JuniorEfik/nightwatch-sandbox/pull/4`)
  7. Terminal — `pnpm session:drill` (pull-the-plug drill) and `runs/archive/` evidence
  8. Optional terminal — `tail -f runs/2026-12-18-night-shift.jsonl | jq` (or `jq -r`)

## Shot list

### 00:00–00:20 — The problem
- Screen: `/dashboard` Overview (dark dashboard, session `completed`, 1 task investigated, 1 fix
  verified, 1 draft PR, 0 blocked).
- Voice-over: "Developers waste hours every week investigating repeated CI failures and routine
  code-quality problems. Nightwatch is an autonomous overnight engineering team that handles
  that work while you sleep — and hands you verified draft pull requests in the morning."

### 00:20–00:50 — The agent team
- Screen: `/sessions` → open the `nw-session-1797605962004` timeline (or `/tasks` → task detail).
- Show: Sentinel → Investigator → Engineer → Inspector → Morning Brief, and the workflow
  checkpoints from `runs/2026-12-18-night-shift.jsonl` (`workflow.step.finished`,
  `workflow.checkpointed`).
- Voice-over: "Five specialized agents run on Future AGI Omega's durable workflow runtime:
  Sentinel monitors GitHub Actions and SonarQube Cloud, Investigator extracts evidence from CI
  logs and reproduces the failure, Engineer delegates the fix, Inspector verifies it, and Morning
  Brief writes the handover. Every step is checkpointed to disk by Omega."

### 00:50–01:30 — Tirion and SonarQube
- Screen: terminal showing real log lines from the run (grep them from the JSONL):
  - `engineering.started` / `engineering.completed` (Tirion produced `src/format.js`, `src/total.js`)
  - `verification.completed accepted=true diffPolicy=passed test=passed lint=passed typecheck=passed build=passed sonarqube=passed qualityGate=OK`
  - `pr.created Created draft PR #4`
- Then switch to `/pull-requests` and the GitHub tab for draft PR #4 showing the diff
  (`src/format.js`, `src/total.js`) and CI checks.
- Voice-over: "Engineer runs the Sonar Tirion CLI headlessly inside an isolated git worktree with
  strict file scope. Tirion patches the code; then Nightwatch's Inspector runs the repo's tests,
  lint, typecheck and build, and checks the SonarQube Cloud quality gate. Only a change that
  passes every check becomes a draft pull request — never a merge."

### 01:30–02:15 — Pull-the-plug test
- Screen: split terminal + file tree. Run the real drill:
  ```bash
  NW_DRILL_DIR=/tmp/nw-demo-drill NW_DRILL_MODE=run pnpm session:drill   # starts; Ctrl-Z / kill -9
  # wait until "drill.engineering_started" appears in /tmp/nw-demo-drill/runs/*.jsonl
  kill -9 <pid>
  NW_DRILL_DIR=/tmp/nw-demo-drill NW_DRILL_MODE=resume pnpm session:drill
  ```
  Point at `/tmp/nw-demo-drill/runs/*-recovery-events.jsonl` ("Startup recovery detected…",
  "Resuming from saved checkpoint…") and `/tmp/nw-demo-drill/counters.json`
  (`investigate: 1`, `engineer: 2`, `verify: 1`, `pr: 1`).
- Fallback pre-recorded evidence: `runs/archive/pull-the-plug-drill-2026-12-18/` and
  `runs/archive/pull-the-plug-repeated-restart-2026-12-18/` (two consecutive SIGKILLs:
  `investigate: 1, engineer: 3, verify: 1, pr: 1`, `recoveryCount: 2`).
- Voice-over: "We kill the process with SIGKILL in the middle of a Tirion coding operation. On
  restart, Omega resumes the workflow from the last completed checkpoint. The investigation is
  not repeated, no duplicate PR is created, and the recovery events are recorded in `runs/`."

### 02:15–02:50 — Morning report
- Screen: `/reports` — Overnight Engineering Report: executive summary, 1 investigated, 1 verified
  fix, 1 draft PR, quality report (tests/lint/typecheck/build passed, 1/1 quality gate), recovery
  report, unresolved problems (none), "Requires your attention: Review 1 draft pull request(s)".
- Click "Download Markdown report" (or `/api/reports/export?format=md`).
- Voice-over: "In the morning you get an evidence-backed report drawn from the real session data:
  what was investigated, what was fixed and verified, which draft PRs await your approval, and
  what did not get resolved. Human approval is always required before merge."

### 02:50–03:00 — Closing
- Screen: dashboard or title card.
- Voice-over: "Nightwatch. Your engineering team never sleeps."

## Notes for the recording
- Keep the video ≤ 3:00; cut dead air from commands.
- Use the real run data only — do not present mocked test fixtures as production results.
- The six-hour qualification evidence lives in `runs/2026-12-18-night-shift.jsonl`,
  `runs/2026-12-18-night-shift-summary.json`, and `runs/archive/`.
