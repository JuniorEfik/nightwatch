import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { assertSafeCommand } from "../../security/command-allowlist.js";

export class WorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeError";
  }
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface SafeGitRunnerOptions {
  binary?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

const SAFE_BRANCH_PATTERN = /^nightwatch\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/;
const FORBIDDEN_REF_PATTERN = /^(main|master|HEAD|refs\/heads\/main|refs\/heads\/master)$/;

export function assertSafeRemediationBranchName(branchName: string, defaultBranch?: string): void {
  if (!SAFE_BRANCH_PATTERN.test(branchName)) {
    throw new WorktreeError(
      `Branch "${branchName}" is not an allowed nightwatch/* branch name`
    );
  }
  if (FORBIDDEN_REF_PATTERN.test(branchName) || (defaultBranch && branchName === defaultBranch)) {
    throw new WorktreeError(`Refusing to target default or protected branch "${branchName}"`);
  }
  if (branchName.includes("..") || branchName.includes("~") || branchName.includes("^")) {
    throw new WorktreeError(`Branch "${branchName}" contains invalid git ref characters`);
  }
}

export function branchNameForTask(taskId: string): string {
  const sanitized = taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!sanitized) {
    throw new WorktreeError(`Cannot derive branch name from empty task id`);
  }
  return `nightwatch/${sanitized}`;
}

export function runSafeGit(
  args: readonly string[],
  cwd: string,
  options: SafeGitRunnerOptions = {}
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    assertSafeCommand("git", args);
    if (!existsSync(cwd)) {
      reject(new WorktreeError(`Working directory does not exist: ${cwd}`));
      return;
    }
    const binary = options.binary ?? "git";
    const timeoutMs = options.timeoutMs ?? 30_000;
    const maxOutputBytes = options.maxOutputBytes ?? 256 * 1024;

    const child = spawn(binary, [...args], {
      cwd,
      shell: false,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        LANG: "C.UTF-8",
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "Nightwatch",
        GIT_AUTHOR_EMAIL: "nightwatch@localhost",
        GIT_COMMITTER_NAME: "Nightwatch",
        GIT_COMMITTER_EMAIL: "nightwatch@localhost"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < maxOutputBytes) {
        stdout += chunk.toString("utf8").slice(0, Math.max(0, maxOutputBytes - stdout.length));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < maxOutputBytes) {
        stderr += chunk.toString("utf8").slice(0, Math.max(0, maxOutputBytes - stderr.length));
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new WorktreeError(`Failed to spawn git: ${error.message}`));
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new WorktreeError(`git ${args.join(" ")} timed out after ${timeoutMs}ms`));
        return;
      }
      resolve({ exitCode, stdout, stderr });
    });
  });
}

export interface WorktreeContext {
  repoPath: string;
  worktreePath: string;
  branchName: string;
  baseRef: string;
}

export interface PrepareWorktreeInput {
  mainRepoPath: string;
  worktreesRoot: string;
  branchName: string;
  defaultBranch: string;
  baseRef?: string;
}

export class SafeGitWorktreeManager {
  private readonly defaultBranch: string;
  private readonly binary: string;
  private readonly timeoutMs: number;

  constructor(options: { defaultBranch: string; binary?: string; timeoutMs?: number }) {
    this.defaultBranch = options.defaultBranch;
    this.binary = options.binary ?? "git";
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async git(args: readonly string[], cwd: string): Promise<ExecResult> {
    const result = await runSafeGit(args, cwd, {
      binary: this.binary,
      timeoutMs: this.timeoutMs
    });
    if (result.exitCode !== 0) {
      throw new WorktreeError(
        `git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr.trim().slice(0, 500)}`
      );
    }
    return result;
  }

  private worktreePathFor(worktreesRoot: string, branchName: string): string {
    const slug = branchName.replace(/[^a-zA-Z0-9._-]/g, "-");
    return path.resolve(worktreesRoot, slug);
  }

  async prepareWorktree(input: PrepareWorktreeInput): Promise<WorktreeContext> {
    assertSafeRemediationBranchName(input.branchName, this.defaultBranch);
    const worktreePath = this.worktreePathFor(input.worktreesRoot, input.branchName);
    const baseRef = input.baseRef ?? this.defaultBranch;

    if (FORBIDDEN_REF_PATTERN.test(baseRef) && baseRef !== this.defaultBranch) {
      throw new WorktreeError(`Refusing to base worktree on protected ref "${baseRef}"`);
    }

    if (existsSync(worktreePath)) {
      const existingBranch = await this.git(["rev-parse", "--abbrev-ref", "HEAD"], worktreePath);
      if (existingBranch.stdout.trim() === input.branchName) {
        return {
          repoPath: input.mainRepoPath,
          worktreePath,
          branchName: input.branchName,
          baseRef
        };
      }
      throw new WorktreeError(
        `Worktree path "${worktreePath}" already exists on branch "${existingBranch.stdout.trim()}"`
      );
    }

    await this.git(["worktree", "add", "-b", input.branchName, worktreePath, baseRef], input.mainRepoPath);
    return {
      repoPath: input.mainRepoPath,
      worktreePath,
      branchName: input.branchName,
      baseRef
    };
  }

  async removeWorktree(mainRepoPath: string, worktreePath: string, force = false): Promise<void> {
    const args = force ? ["worktree", "remove", "--force", worktreePath] : ["worktree", "remove", worktreePath];
    await this.git(args, mainRepoPath);
  }

  async listChangedFiles(worktreePath: string): Promise<string[]> {
    const status = await this.git(["status", "--porcelain"], worktreePath);
    const files = new Set<string>();
    for (const line of status.stdout.split("\n")) {
      if (!line.trim()) continue;
      const filePath = line.slice(3).trim();
      if (filePath.includes(" -> ")) {
        const [from, to] = filePath.split(" -> ");
        if (from) files.add(from);
        if (to) files.add(to);
      } else if (filePath) {
        files.add(filePath);
      }
    }
    return [...files].sort((a, b) => a.localeCompare(b));
  }

  async captureDiff(worktreePath: string): Promise<string> {
    const result = await this.git(["diff", "--no-color", "HEAD"], worktreePath);
    return result.stdout;
  }

  async currentHead(worktreePath: string): Promise<string> {
    const result = await this.git(["rev-parse", "HEAD"], worktreePath);
    return result.stdout.trim();
  }

  async commitFiles(
    worktreePath: string,
    files: readonly string[],
    message: string
  ): Promise<{ committed: boolean; commitSha: string }> {
    if (files.length === 0) {
      throw new WorktreeError("Cannot commit: no changed files were provided");
    }
    const branchName = (await this.git(["rev-parse", "--abbrev-ref", "HEAD"], worktreePath)).stdout.trim();
    assertSafeRemediationBranchName(branchName, this.defaultBranch);

    // Stage only the validated files; never `git add -A` or `git add .`
    await this.git(["add", "--", ...files], worktreePath);
    const diffCached = await this.git(["diff", "--cached", "--name-only"], worktreePath);
    if (!diffCached.stdout.trim()) {
      return { committed: false, commitSha: await this.currentHead(worktreePath) };
    }
    const safeMessage = message.replace(/[\r\n]+/g, " ").slice(0, 200);
    await this.git(["commit", "-m", safeMessage], worktreePath);
    return { committed: true, commitSha: await this.currentHead(worktreePath) };
  }

  async pushBranch(
    worktreePath: string,
    branchName: string,
    remote = "origin"
  ): Promise<void> {
    assertSafeRemediationBranchName(branchName, this.defaultBranch);
    const currentBranch = (await this.git(["rev-parse", "--abbrev-ref", "HEAD"], worktreePath)).stdout.trim();
    if (currentBranch !== branchName) {
      throw new WorktreeError(
        `Refusing to push: worktree is on branch "${currentBranch}", expected "${branchName}"`
      );
    }
    if (FORBIDDEN_REF_PATTERN.test(branchName)) {
      throw new WorktreeError(`Refusing to push to protected branch "${branchName}"`);
    }
    await this.git(["push", "-u", remote, branchName], worktreePath);
  }

  async hasRemote(worktreePath: string, remote = "origin"): Promise<boolean> {
    const result = await runSafeGit(["remote"], worktreePath, { binary: this.binary, timeoutMs: this.timeoutMs });
    return result.exitCode === 0 && result.stdout.split("\n").map((l) => l.trim()).includes(remote);
  }
}
