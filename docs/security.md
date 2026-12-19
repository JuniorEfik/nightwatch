# Nightwatch — Security & Execution Safety Model

> **Stage 0 Deliverable** — Defines trust boundaries, command/path sandboxing, prompt-injection defenses, secret management, and human approval invariants.

## 1. Non-Negotiable Human Approval Boundaries

| Action | Permitted? | Enforcement Mechanism |
|---|---|---|
| Read repository files & CI logs | Yes | Path validator restricted to repo/worktree root |
| Create isolated worktree & branch `nightwatch/<taskId>` | Yes | Git adapter rejects `main`/`master`/configured `defaultBranch` |
| Modify source files via Tirion | Yes (scoped) | Tirion `--access workspace --prompt-permission-mode fail-on-ask` + post-run `allowedFiles`/`forbiddenPaths` diff gate |
| Run allowlisted test/lint/typecheck/build commands | Yes | Command allowlist + argument array `execFile`/`spawn` (`shell: false`) + timeout + output cap |
| Create **draft** pull requests | Yes | Hardcoded `draft: true` in GitHub adapter; only allowed after task reaches `verified` |
| Push to default branch | **NEVER** | Refspec validation rejects `defaultBranch` and protected refs |
| Merge pull requests | **NEVER** | No merge method exists in GitHub adapter |
| Deploy / modify infra / edit auth or CI secrets | **NEVER** | Forbidden-path deny list + Policy Gate blocks high/prohibited risk tasks |
| Disable tests, linters, or SonarQube rules to pass | **NEVER** | Forbidden-path list blocks `sonar-project.properties`, `.github/workflows/**`, ESLint/TSConfig disable edits unless explicitly allowlisted |

---

## 2. Threat Model & Defenses

### 2.1 Prompt Injection via Untrusted Repository Content & CI Logs
Repository source files, commit messages, PR comments, SonarQube descriptions, and GitHub Actions logs are treated as **untrusted data**:
- All external text injected into agent prompts or Tirion prompts is wrapped in explicit data delimiters (`<untrusted_evidence source="...">...</untrusted_evidence>`) with system instructions stating that instructions inside evidence blocks must be ignored.
- **Deterministic enforcement outside the LLM:** Security policies (file allowlists, forbidden paths, branch protection, command allowlists, verification gates, draft-only PR creation) are enforced in TypeScript code by the orchestrator and Inspector — an injected prompt cannot convince the LLM to bypass them.

### 2.2 Command Execution Safety
- **No shell string interpolation:** Every subprocess call uses `child_process.spawn` or `execFile` with `shell: false` and explicit argument arrays.
- **Command allowlist (`src/security/command-allowlist.ts`):** Only approved binaries (`git`, `pnpm`, `npm`, `npx`, `node`, `tirion`) with validated subcommands/flags may run.
- **Omega `LocalSandbox({ inheritEnv: false })`:** Tirion and verification subprocesses do **not** inherit the parent process environment. Only explicitly allowlisted variables (e.g., `PATH`, `HOME`, `TMPDIR`, and the specific LLM provider key required by Tirion) are passed. `GITHUB_TOKEN`, `SONAR_TOKEN`, and `DATABASE_URL` are **never** passed to Tirion.
- **Resource limits:** Every subprocess has a hard timeout (default 10 min for Tirion, 5 min for verification checks) and stdout/stderr byte cap (1 MB in memory; full logs spilled to disk with truncation).

### 2.3 Path Traversal & Forbidden Paths
`src/security/path-validator.ts` resolves every file path via `path.resolve` + `fs.realpathSync` (when existing) and verifies it stays strictly inside the isolated worktree root.

Default `forbiddenPaths` (always rejected by Engineer & Inspector):
- `.git/**`
- `.env`, `.env.*`
- `.github/workflows/**`
- `sonar-project.properties`
- `**/auth/**`, `**/security/**`, `**/migrations/**` (configurable, blocked by default)
- Any path outside the task's `allowedFiles` list when strict scoping is enabled.

### 2.4 Secret Management & Redaction
- All secrets live in environment variables validated by Zod (`src/config/env.ts`) and documented in `.env.example`.
- Secrets are never stored in PostgreSQL tables, Omega Memory, Omega checkpoints, or Next.js `NEXT_PUBLIC_*` variables.
- `src/logging/logger.ts` (`createSecretRedactor` / `redactSecrets`) scrubs known token prefixes (`ghp_`, `ghs_`, `github_pat_`, `squ_`, `sqp_`, `sk-`, `nvapi-`, `Bearer ...`, PostgreSQL connection strings) and any registered runtime secret values from all logs (JSONL + console), error messages, subprocess output tails, extracted CI log evidence, and PR bodies before persistence.
- Untrusted repository/CI/SonarQube text is wrapped in `<untrusted_evidence source="...">...</untrusted_evidence>` blocks in every agent prompt (Sentinel, Investigator, Engineer, Inspector) and in the Tirion coding-task prompt (`buildCodingTaskPrompt`); source names are sanitized so crafted values cannot close the delimiter early.

---

## 3. Security Test Coverage (Mandatory in Vitest)

`tests/security/security.test.ts` explicitly tests:
1. Prompt injection payloads in CI logs and repo files cannot authorize forbidden file edits or skip verification.
2. Path traversal attempts (`../`, symlinks escaping worktree, null bytes) are rejected.
3. Shell metacharacters (`;`, `&&`, `$(...)`, backticks) in task titles/branch names cannot inject commands.
4. Secret redactor scrubs GitHub, SonarQube, NVIDIA/OpenAI, and Postgres credentials from logs and PR bodies.
5. GitHub adapter refuses pushing to `main`/`master` and always enforces `draft: true`.
6. Tirion sandbox environment never exposes `GITHUB_TOKEN`, `SONAR_TOKEN`, or `DATABASE_URL`.
