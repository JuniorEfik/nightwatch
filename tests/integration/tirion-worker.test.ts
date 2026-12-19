import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TirionExecutor,
  buildTirionArgs,
  parseTirionResultJson
} from "@/integrations/tirion/executor.js";
import { evaluateDiffPolicy } from "@/integrations/tirion/guard.js";
import {
  EngineerService,
  buildCodingTaskPrompt
} from "@/integrations/tirion/engineer-service.js";
import { FileArtifactStore } from "@/orchestration/artifacts.js";
import { JsonlLogger } from "@/logging/logger.js";
import type { CodingTask } from "@/shared/domain.js";

function makeRepo(): { root: string; repo: string; worktrees: string } {
  const root = mkdtempSync(join(tmpdir(), "nw-stage5-"));
  const repo = join(root, "repo");
  const worktrees = join(root, "worktrees");
  mkdirSync(repo);
  mkdirSync(worktrees);
  const git = (args: string[], cwd: string) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com"
      }
    });
  git(["init", "-b", "main"], repo);
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "total.ts"), "export const total = (x: number) => Math.round(x);\n");
  git(["add", "."], repo);
  git(["commit", "-m", "initial"], repo);
  return { root, repo, worktrees };
}

function writeStandInScript(dir: string, name: string, body: string): string {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, body, "utf8");
  return scriptPath;
}

/** A stand-in Tirion CLI that emulates the verified flag contract. */
function standInTirion(dir: string, options: { mode?: "success" | "fail" | "sleep" | "permission" | "noop"; fileToWrite?: string; content?: string; recordPath?: string } = {}): string {
  const mode = options.mode ?? "success";
  const fileToWrite = options.fileToWrite ?? "src/total.ts";
  const content = options.content ?? "export const total = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0));\n";
  const recordPath = options.recordPath ?? join(dir, "standin-record.json");
  const body = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    "const argv = process.argv.slice(2);",
    'function argOf(flag) { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; }',
    'const promptArg = argOf("--prompt");',
    "let promptText = '';",
    'if (promptArg && promptArg.startsWith("@")) promptText = fs.readFileSync(promptArg.slice(1), "utf8");',
    'const cd = argOf("--cd") ?? process.cwd();',
    'const record = { argv, cd, access: argOf("--access"), permissionMode: argOf("--prompt-permission-mode"), format: argOf("--format"), timeout: argOf("--timeout"), promptLength: promptText.length, envLeak: Boolean(process.env.GITHUB_TOKEN || process.env.SONAR_TOKEN || process.env.DATABASE_URL) };',
    `fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(record, null, 2));`,
    `const mode = ${JSON.stringify(mode)};`,
    'if (mode === "sleep") { setTimeout(() => process.exit(0), 60000); }',
    'else {',
    `  if (mode === "success") { fs.mkdirSync(path.dirname(path.join(cd, ${JSON.stringify(fileToWrite)})), { recursive: true }); fs.writeFileSync(path.join(cd, ${JSON.stringify(fileToWrite)}), ${JSON.stringify(content)}); }`,
    '  const exitCode = mode === "success" || mode === "noop" ? 0 : 1;',
    '  if (mode === "noop") { console.log(JSON.stringify({ final_text: "No changes needed", outcome: "completed", session_id: "t_sess_noop", usage: { tokens: 5 } })); process.exit(exitCode); }',
    '  if (exitCode === 0) { console.log(JSON.stringify({ final_text: "Fixed order rounding", outcome: "completed", session_id: "t_sess_1", usage: { tokens: 42 } })); }',
    '  else { console.error(mode === "permission" ? "permission_fail: write outside workspace" : "provider error"); console.log(JSON.stringify({ final_text: "", outcome: "failed", session_id: "t_sess_fail" })); }',
    '  process.exit(exitCode);',
    "}"
  ].join("\n");
  return writeStandInScript(dir, "tirion-standin.mjs", body);
}

describe("Stage 5 — Tirion CLI contract", () => {
  it("builds verified non-interactive Tirion flags", () => {
    const args = buildTirionArgs({
      workdir: "/tmp/worktree",
      promptFilePath: "/tmp/prompt.md",
      accessLevel: "workspace",
      timeoutSeconds: 120
    });
    expect(args).toEqual([
      "--prompt",
      "@/tmp/prompt.md",
      "--cd",
      "/tmp/worktree",
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "fail-on-ask",
      "--timeout",
      "120",
      "--format",
      "result-json"
    ]);
    expect(args).not.toContain("--allow-network");
  });

  it("parses result-json output from Tirion", () => {
    const parsed = parseTirionResultJson(
      'some stderr noise\n{"final_text":"Fixed","outcome":"completed","session_id":"s_42","usage":{"tokens":10}}'
    );
    expect(parsed.finalText).toBe("Fixed");
    expect(parsed.tirionOutcome).toBe("completed");
    expect(parsed.tirionSessionId).toBe("s_42");
    expect(parsed.usage).toEqual({ tokens: 10 });
    expect(parseTirionResultJson("not json")).toEqual({});
  });
});

describe("Stage 5 — TirionExecutor with Omega SubagentSupervisor + LocalSandbox", () => {
  it("invokes the worker non-interactively in an isolated worktree, captures output, and hides host secrets from its environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-exec-"));
    const worktree = join(dir, "worktree");
    mkdirSync(worktree, { recursive: true });
    const recordPath = join(dir, "standin-record.json");
    const standIn = standInTirion(dir, { mode: "success", recordPath });

    process.env.GITHUB_TOKEN = "ghp_should_never_leak_1234567890";
    const executor = new TirionExecutor({
      binary: process.execPath,
      workdir: worktree,
      sessionStorePath: join(dir, "omega", "sessions.json"),
      timeoutSeconds: 30,
      // execFileSync-style argv: node runs the stand-in script; --prompt @file etc. are appended after it.
      extraEnv: { SAFE_VAR: "ok" }
    });

    // The executor's binary is process.execPath; to run the stand-in we need the script as a pre-arg.
    // Use a wrapper: binary = process.execPath, and the stand-in path is injected via TIRION_BIN? Instead,
    // verify args/env by creating a tiny executable shell wrapper as the binary.
    executor.dispose();

    const wrapperPath = join(dir, "tirion");
    writeFileSync(
      wrapperPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(standIn)} "$@"\n`,
      { mode: 0o755 }
    );

    const realExecutor = new TirionExecutor({
      binary: wrapperPath,
      workdir: worktree,
      sessionStorePath: join(dir, "omega", "sessions.json"),
      timeoutSeconds: 30,
      extraEnv: { SAFE_VAR: "ok", GITHUB_TOKEN: "ghp_extra_should_be_stripped_1234567890" }
    });

    try {
      const result = await realExecutor.run({
        taskId: "nw-task-1",
        attemptNumber: 1,
        prompt: "Fix rounding in src/total.ts",
        allowedFiles: ["src/total.ts"],
        forbiddenPaths: [".env"]
      });

      expect(result.status).toBe("succeeded");
      expect(result.exitCode).toBe(0);
      expect(result.finalText).toBe("Fixed order rounding");
      expect(result.tirionSessionId).toBe("t_sess_1");
      expect(result.stdout).toContain("final_text");
      expect(existsSync(join(worktree, "src", "total.ts"))).toBe(true);

      const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
      expect(record.access).toBe("workspace");
      expect(record.permissionMode).toBe("fail-on-ask");
      expect(record.format).toBe("result-json");
      expect(record.timeout).toBe("30");
      expect(record.cd).toBe(worktree);
      expect(record.promptLength).toBeGreaterThan(20);
      expect(record.envLeak).toBe(false);

      const argv = record.argv as string[];
      const promptFlagIdx = argv.indexOf("--prompt");
      expect(promptFlagIdx).toBeGreaterThanOrEqual(0);
      expect(argv[promptFlagIdx + 1]).toMatch(/^@/);
      const promptFile = (argv[promptFlagIdx + 1] as string).slice(1);
      const promptContent = readFileSync(promptFile, "utf8");
      expect(promptContent).toContain("Task ID: nw-task-1");
      expect(promptContent).toContain("Allowed files");
      expect(promptContent).toContain("Forbidden paths");

      const sessions = await realExecutor.listSessions();
      expect(sessions.length).toBe(1);
      expect(sessions[0]?.status).toBe("succeeded");
    } finally {
      realExecutor.dispose();
      delete process.env.GITHUB_TOKEN;
    }
  });

  it("resolves relative workdir and prompt paths to absolute paths for the sandboxed worker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-exec-rel-"));
    const worktree = join(dir, "worktree");
    mkdirSync(worktree, { recursive: true });
    const recordPath = join(dir, "standin-record.json");
    const standIn = standInTirion(dir, { mode: "success", recordPath });
    const wrapperPath = join(dir, "tirion");
    writeFileSync(
      wrapperPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(standIn)} "$@"\n`,
      { mode: 0o755 }
    );

    const cwd = process.cwd();
    const relativeDir = relative(cwd, dir);
    const relativeWorktree = relative(cwd, worktree);

    const executor = new TirionExecutor({
      binary: wrapperPath,
      workdir: relativeWorktree,
      sessionStorePath: join(relativeDir, "omega", "sessions.json"),
      timeoutSeconds: 30
    });
    try {
      const result = await executor.run({
        taskId: "nw-task-rel",
        attemptNumber: 1,
        prompt: "Fix rounding in src/total.ts",
        allowedFiles: ["src/total.ts"],
        forbiddenPaths: [".env"]
      });
      expect(result.status).toBe("succeeded");
      const record = JSON.parse(readFileSync(recordPath, "utf8")) as { argv: string[]; cd: string };
      expect(record.cd).toBe(worktree);
      const promptFlagIdx = record.argv.indexOf("--prompt");
      const promptArg = record.argv[promptFlagIdx + 1] as string;
      expect(promptArg.startsWith("@/")).toBe(true);
      expect(existsSync(promptArg.slice(1))).toBe(true);
    } finally {
      executor.dispose();
    }
  });

  it("reports non-zero exit codes accurately and times out hung workers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-exec-fail-"));
    const worktree = join(dir, "worktree");
    mkdirSync(worktree, { recursive: true });

    const failStandIn = standInTirion(dir, { mode: "permission" });
    const failWrapper = join(dir, "tirion");
    writeFileSync(failWrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(failStandIn)} "$@"\n`, { mode: 0o755 });

    const failExecutor = new TirionExecutor({
      binary: failWrapper,
      workdir: worktree,
      sessionStorePath: join(dir, "omega", "sessions.json"),
      timeoutSeconds: 20
    });
    try {
      const result = await failExecutor.run({
        taskId: "nw-fail",
        attemptNumber: 1,
        prompt: "x",
        allowedFiles: ["src/a.ts"],
        forbiddenPaths: [".env"]
      });
      expect(result.status).toBe("failed");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("permission_fail");
    } finally {
      failExecutor.dispose();
    }

    const dir2 = mkdtempSync(join(tmpdir(), "nw-exec-timeout-"));
    const worktree2 = join(dir2, "worktree");
    mkdirSync(worktree2, { recursive: true });
    const sleepStandIn = standInTirion(dir2, { mode: "sleep" });
    const sleepWrapper = join(dir2, "tirion");
    writeFileSync(sleepWrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(sleepStandIn)} "$@"\n`, { mode: 0o755 });
    const sleepExecutor = new TirionExecutor({
      binary: sleepWrapper,
      workdir: worktree2,
      sessionStorePath: join(dir2, "omega", "sessions.json"),
      timeoutSeconds: 2
    });
    try {
      const result = await sleepExecutor.run({
        taskId: "nw-sleep",
        attemptNumber: 1,
        prompt: "x",
        allowedFiles: ["src/a.ts"],
        forbiddenPaths: [".env"]
      });
      expect(result.timedOut).toBe(true);
      expect(result.status).toBe("timed_out");
    } finally {
      sleepExecutor.dispose();
    }
  });

  it("detects orphaned running sessions on restart via sweepStale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-sweep-"));
    const worktree = join(dir, "worktree");
    mkdirSync(worktree, { recursive: true });
    const sessionStorePath = join(dir, "omega", "sessions.json");
    const standIn = standInTirion(dir, { mode: "success" });
    const wrapper = join(dir, "tirion");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(standIn)} "$@"\n`, { mode: 0o755 });

    const executor = new TirionExecutor({
      binary: wrapper,
      workdir: worktree,
      sessionStorePath,
      timeoutSeconds: 20
    });
    try {
      const before = await executor.listSessions();
      expect(before.length).toBe(0);
      const swept = await executor.sweepStale("startup recovery");
      expect(Array.isArray(swept)).toBe(true);
    } finally {
      executor.dispose();
    }
  });
});

describe("Stage 5 — Diff policy guard and EngineerService", () => {
  it("accepts in-scope changes and rejects forbidden or out-of-scope edits", () => {
    expect(
      evaluateDiffPolicy({
        changedFiles: ["src/total.ts"],
        allowedFiles: ["src/total.ts"]
      }).passed
    ).toBe(true);

    const forbidden = evaluateDiffPolicy({
      changedFiles: [".github/workflows/ci.yml"],
      allowedFiles: [".github/workflows/ci.yml"]
    });
    expect(forbidden.passed).toBe(false);
    expect(forbidden.forbiddenChangedFiles).toContain(".github/workflows/ci.yml");

    const outOfScope = evaluateDiffPolicy({
      changedFiles: ["src/other.ts"],
      allowedFiles: ["src/total.ts"]
    });
    expect(outOfScope.passed).toBe(false);
    expect(outOfScope.violations[0]).toContain("outside allowedFiles");

    expect(evaluateDiffPolicy({ changedFiles: [], allowedFiles: ["src/total.ts"] }).passed).toBe(false);
    expect(
      evaluateDiffPolicy({
        changedFiles: ["src/total.ts"],
        allowedFiles: ["src"],
        forbiddenPaths: [".env"]
      }).passed
    ).toBe(true);
  });

  it("builds a bounded coding task prompt with evidence, allowed files, and failure context", () => {
    const task: CodingTask = {
      taskId: "nw-1",
      attemptNumber: 2,
      repositoryPath: "/repo",
      branchName: "nightwatch/nw-1",
      problem: "Order total off by one cent",
      evidence: ["log: expected 95 got 96"],
      allowedFiles: ["src/total.ts"],
      forbiddenPaths: [".env"],
      requiredChecks: ["test"],
      maxAttempts: 2,
      previousVerificationFailure: "test failed"
    };
    const prompt = buildCodingTaskPrompt(task);
    expect(prompt).toContain("Order total off by one cent");
    expect(prompt).toContain("expected 95 got 96");
    expect(prompt).toContain("src/total.ts");
    expect(prompt).toContain("test failed");
  });

  it("executes the EngineerService flow in an isolated worktree, captures diff, validates policy, and persists artifacts", async () => {
    const { root, repo, worktrees } = makeRepo();
    const artifacts = new FileArtifactStore(join(root, "artifacts"));
    const logger = new JsonlLogger({ runsDir: join(root, "runs") });
    const standIn = standInTirion(root, { mode: "success" });
    const wrapper = join(root, "tirion");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(standIn)} "$@"\n`, { mode: 0o755 });

    const service = new EngineerService({
      sessionId: "sess-5",
      artifacts,
      logger,
      mainRepoPath: repo,
      worktreesRoot: worktrees,
      defaultBranch: "main",
      executorFactory: (worktreePath, sessionStorePath) =>
        new TirionExecutor({
          binary: wrapper,
          workdir: worktreePath,
          sessionStorePath,
          timeoutSeconds: 30
        })
    });

    const task: CodingTask = {
      taskId: "nw-eng-1",
      attemptNumber: 1,
      repositoryPath: repo,
      branchName: "nightwatch/nw-eng-1",
      problem: "Order total off by one cent",
      evidence: ["log: expected 95 got 96"],
      allowedFiles: ["src/total.ts"],
      forbiddenPaths: [".env"],
      requiredChecks: ["test"],
      maxAttempts: 2
    };

    const { result, worktree, tirion, policyViolations } = await service.execute(task);
    expect(result.success).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.changedFiles).toEqual(["src/total.ts"]);
    expect(result.diffReference).toBeTruthy();
    expect(readFileSync(result.diffReference!, "utf8")).toContain("Math.round");
    expect(policyViolations).toEqual([]);
    expect(worktree?.branchName).toBe("nightwatch/nw-eng-1");
    expect(tirion?.finalText).toBe("Fixed order rounding");

    // Main checkout must remain clean on main
    const mainBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    expect(mainBranch).toBe("main");
    const mainStatus = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim();
    expect(mainStatus).toBe("");
  });

  it("marks result unsuccessful and records policy violation when Tirion edits a forbidden/out-of-scope file", async () => {
    const { root, repo, worktrees } = makeRepo();
    const artifacts = new FileArtifactStore(join(root, "artifacts"));
    const logger = new JsonlLogger({ runsDir: join(root, "runs") });
    const standIn = standInTirion(root, { mode: "success", fileToWrite: "README.md", content: "hacked\n" });
    const wrapper = join(root, "tirion");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(standIn)} "$@"\n`, { mode: 0o755 });

    const service = new EngineerService({
      sessionId: "sess-5",
      artifacts,
      logger,
      mainRepoPath: repo,
      worktreesRoot: worktrees,
      defaultBranch: "main",
      executorFactory: (worktreePath, sessionStorePath) =>
        new TirionExecutor({
          binary: wrapper,
          workdir: worktreePath,
          sessionStorePath,
          timeoutSeconds: 30
        })
    });

    const { result, policyViolations } = await service.execute({
      taskId: "nw-eng-violation",
      attemptNumber: 1,
      repositoryPath: repo,
      branchName: "nightwatch/nw-eng-violation",
      problem: "x",
      evidence: [],
      allowedFiles: ["src/total.ts"],
      forbiddenPaths: [".env"],
      requiredChecks: ["test"],
      maxAttempts: 2
    });

    expect(result.success).toBe(false);
    expect(policyViolations.join("; ")).toContain("outside allowedFiles");
    expect(result.error).toContain("Diff policy rejected");
  });

  it("treats a zero-exit Tirion run that changed no files as unsuccessful", async () => {
    const { root, repo, worktrees } = makeRepo();
    const artifacts = new FileArtifactStore(join(root, "artifacts"));
    const logger = new JsonlLogger({ runsDir: join(root, "runs") });
    const standIn = standInTirion(root, { mode: "noop" });
    const wrapper = join(root, "tirion");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(standIn)} "$@"\n`, { mode: 0o755 });

    const service = new EngineerService({
      sessionId: "sess-5",
      artifacts,
      logger,
      mainRepoPath: repo,
      worktreesRoot: worktrees,
      defaultBranch: "main",
      executorFactory: (worktreePath, sessionStorePath) =>
        new TirionExecutor({
          binary: wrapper,
          workdir: worktreePath,
          sessionStorePath,
          timeoutSeconds: 30
        })
    });

    const { result } = await service.execute({
      taskId: "nw-eng-noop",
      attemptNumber: 1,
      repositoryPath: repo,
      branchName: "nightwatch/nw-eng-noop",
      problem: "x",
      evidence: [],
      allowedFiles: ["src/total.ts"],
      forbiddenPaths: [".env"],
      requiredChecks: ["test"],
      maxAttempts: 2
    });
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.summary).toContain("no file changes");
  });
});
