import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "../../logging/logger.js";
import { assertSafeCommand, CommandNotAllowedError } from "../../security/command-allowlist.js";

export type VerificationCheckName = "test" | "lint" | "typecheck" | "build";

export interface CheckCommandSpec {
  name: VerificationCheckName;
  binary: "pnpm" | "npm" | "npx" | "node";
  args: string[];
}

export interface CheckExecutionResult {
  name: VerificationCheckName;
  status: "passed" | "failed" | "skipped";
  exitCode: number | null;
  durationMs: number;
  command: string;
  outputTail: string;
  error?: string;
}

export interface PackageScriptInfo {
  scripts: Record<string, string>;
  packageManager?: string;
}

export function detectCheckCommands(worktreePath: string): CheckCommandSpec[] {
  const pkgPath = join(worktreePath, "package.json");
  if (!existsSync(pkgPath)) {
    return [];
  }
  let scripts: Record<string, string> = {};
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
    scripts = parsed.scripts ?? {};
  } catch {
    return [];
  }

  const commands: CheckCommandSpec[] = [];
  if (scripts.test) commands.push({ name: "test", binary: "pnpm", args: ["test"] });
  if (scripts.lint) commands.push({ name: "lint", binary: "pnpm", args: ["lint"] });
  if (scripts.typecheck) commands.push({ name: "typecheck", binary: "pnpm", args: ["typecheck"] });
  if (scripts.build) commands.push({ name: "build", binary: "pnpm", args: ["build"] });
  return commands;
}

export interface RunVerificationChecksOptions {
  worktreePath: string;
  requiredChecks?: readonly string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  commands?: readonly CheckCommandSpec[];
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

function runOneCommand(
  worktreePath: string,
  spec: CheckCommandSpec,
  timeoutMs: number,
  maxOutputBytes: number
): Promise<CheckExecutionResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const displayCommand = `${spec.binary} ${spec.args.join(" ")}`;
    try {
      assertSafeCommand(spec.binary, spec.args);
    } catch (error) {
      const message = error instanceof CommandNotAllowedError ? error.message : String(error);
      resolve({
        name: spec.name,
        status: "failed",
        exitCode: null,
        durationMs: Date.now() - startedAt,
        command: displayCommand,
        outputTail: "",
        error: `Command rejected by allowlist: ${message}`
      });
      return;
    }

    if (!existsSync(worktreePath)) {
      resolve({
        name: spec.name,
        status: "failed",
        exitCode: null,
        durationMs: Date.now() - startedAt,
        command: displayCommand,
        outputTail: "",
        error: `Working directory does not exist: ${worktreePath}`
      });
      return;
    }

    const child = spawn(spec.binary, spec.args, {
      cwd: worktreePath,
      shell: false,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        CI: "1",
        FORCE_COLOR: "0"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    let timedOut = false;
    const append = (chunk: Buffer): void => {
      if (output.length >= maxOutputBytes) return;
      output += chunk.toString("utf8").slice(0, Math.max(0, maxOutputBytes - output.length));
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        name: spec.name,
        status: "failed",
        exitCode: null,
        durationMs: Date.now() - startedAt,
        command: displayCommand,
        outputTail: "",
        error: `Failed to run check: ${error.message}`
      });
    });

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      const tail = redactSecrets(output.slice(-4000));
      if (timedOut) {
        resolve({
          name: spec.name,
          status: "failed",
          exitCode,
          durationMs,
          command: displayCommand,
          outputTail: tail,
          error: `Check timed out after ${timeoutMs}ms`
        });
        return;
      }
      resolve({
        name: spec.name,
        status: exitCode === 0 ? "passed" : "failed",
        exitCode,
        durationMs,
        command: displayCommand,
        outputTail: tail,
        ...(exitCode === 0 ? {} : { error: `${spec.name} exited with code ${exitCode}` })
      });
    });
  });
}

export async function runVerificationChecks(
  options: RunVerificationChecksOptions
): Promise<Record<VerificationCheckName, CheckExecutionResult | { name: VerificationCheckName; status: "skipped"; exitCode: null; durationMs: 0; command: ""; outputTail: "" }>> {
  const allNames: VerificationCheckName[] = ["test", "lint", "typecheck", "build"];
  const available = options.commands ?? detectCheckCommands(options.worktreePath);
  const required = options.requiredChecks
    ? new Set(options.requiredChecks.filter((c): c is VerificationCheckName => (allNames as string[]).includes(c)))
    : undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  const results: Partial<Record<VerificationCheckName, CheckExecutionResult | { name: VerificationCheckName; status: "skipped"; exitCode: null; durationMs: 0; command: ""; outputTail: "" }>> = {};

  for (const name of allNames) {
    const spec = available.find((cmd) => cmd.name === name);
    const isRequired = required ? required.has(name) : true;
    if (!spec) {
      results[name] = {
        name,
        status: isRequired && options.requiredChecks ? "failed" : "skipped",
        exitCode: null,
        durationMs: 0,
        command: "",
        outputTail: "",
        ...(isRequired && options.requiredChecks
          ? { error: `Required check "${name}" has no configured script` }
          : {})
      };
      continue;
    }
    results[name] = await runOneCommand(options.worktreePath, spec, timeoutMs, maxOutputBytes);
  }

  return results as Record<VerificationCheckName, CheckExecutionResult | { name: VerificationCheckName; status: "skipped"; exitCode: null; durationMs: 0; command: ""; outputTail: "" }>;
}
