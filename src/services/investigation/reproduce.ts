import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeCommand, CommandNotAllowedError } from "../../security/command-allowlist.js";
import { redactSecrets } from "../../logging/logger.js";
import type { ReproductionLike } from "./evidence.js";

export interface ReproductionCommand {
  binary: "pnpm" | "npm" | "npx" | "node";
  args: string[];
}

export interface RunReproductionInput {
  cwd: string;
  command?: ReproductionCommand;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

const DEFAULT_REPRO_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

function repoUsesVitest(repoRoot: string): boolean {
  const pkgPath = join(repoRoot, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const raw = readFileSync(pkgPath, "utf8");
    return /"vitest"\s*:/.test(raw);
  } catch {
    return false;
  }
}

export function deriveReproductionCommand(
  affectedTestFiles: readonly string[],
  repoRoot?: string
): ReproductionCommand | undefined {
  const testFile = affectedTestFiles.find((file) => /\.(test|spec)\.[a-z]+$/i.test(file));
  if (!testFile) return undefined;
  if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(testFile)) return undefined;

  if (repoRoot && !repoUsesVitest(repoRoot) && /\.(js|mjs|cjs)$/i.test(testFile)) {
    return { binary: "node", args: ["--test", testFile] };
  }
  return { binary: "npx", args: ["vitest", "run", testFile] };
}

export function reproduceFailure(input: RunReproductionInput): Promise<ReproductionLike> {
  return new Promise((resolve) => {
    const command = input.command ?? deriveReproductionCommand([]);
    if (!command) {
      resolve({
        attempted: false,
        reproduced: false,
        outputSnippet: "No safe reproduction command could be derived for this task"
      });
      return;
    }
    if (!existsSync(input.cwd)) {
      resolve({
        attempted: false,
        reproduced: false,
        outputSnippet: `Working directory does not exist: ${input.cwd}`
      });
      return;
    }

    try {
      assertSafeCommand(command.binary, command.args);
    } catch (error) {
      const reason = error instanceof CommandNotAllowedError ? error.message : String(error);
      resolve({
        attempted: false,
        reproduced: false,
        command: `${command.binary} ${command.args.join(" ")}`,
        outputSnippet: `Reproduction command rejected by allowlist: ${reason}`
      });
      return;
    }

    const timeoutMs = input.timeoutMs ?? DEFAULT_REPRO_TIMEOUT_MS;
    const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const displayCommand = `${command.binary} ${command.args.join(" ")}`;

    let settled = false;
    const finish = (result: ReproductionLike): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child;
    try {
      child = spawn(command.binary, command.args, {
        cwd: input.cwd,
        shell: false,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          TMPDIR: process.env.TMPDIR ?? tmpdir(),
          CI: "1",
          NODE_ENV: "test"
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      finish({
        attempted: true,
        reproduced: false,
        command: displayCommand,
        exitCode: null,
        outputSnippet: `Failed to spawn reproduction command: ${
          error instanceof Error ? error.message : String(error)
        }`
      });
      return;
    }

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
      finish({
        attempted: true,
        reproduced: false,
        command: displayCommand,
        exitCode: null,
        outputSnippet: `Failed to execute reproduction command: ${error.message}`
      });
    });

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      const snippet = redactSecrets(output.slice(-4000));
      if (timedOut) {
        finish({
          attempted: true,
          reproduced: false,
          command: displayCommand,
          exitCode,
          outputSnippet: `Reproduction timed out after ${timeoutMs}ms. Tail:\n${snippet}`
        });
        return;
      }
      finish({
        attempted: true,
        reproduced: exitCode !== 0,
        command: displayCommand,
        exitCode,
        outputSnippet: snippet
      });
    });
  });
}
