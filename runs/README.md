# Nightwatch Execution Evidence (`runs/`)

Every Nightwatch night shift writes append-only, UTC-timestamped NDJSON records to this directory:

- `YYYY-MM-DD-night-shift.jsonl` — Poll cycles, task transitions, agent runs, Tirion executions, verification checks, and PR outcomes.
- `YYYY-MM-DD-recovery-events.jsonl` — Process interruptions, restored checkpoints, and reconciled external operations.
- `YYYY-MM-DD-night-shift-summary.json` — Session-level summary metadata.

Secrets are redacted before records are written. Logs are never backdated or fabricated; committed sample logs from automated tests are excluded via `.gitignore` and clearly labelled when used as fixtures.
