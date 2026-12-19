import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type SubagentSessionRecord,
  type SubagentSupervisorOptions
} from "@future-agi/omega-core";
import { redactSecrets } from "../../logging/logger.js";
import { assertSafeCommand } from "../../security/command-allowlist.js";

export interface TirionExecutorOptions {
  /** Binary to invoke (defaults to "tirion" or env TIRION_BIN). */
  binary?: string;
  /** Working directory: MUST be an isolated worktree (never the main checkout / default branch). */
  workdir: string;
  /** Path for the Omega FileSubagentSessionStore JSON file. */
  sessionStorePath: string;
  /** Timeout in seconds for the Tirion run. */
  timeoutSeconds?: number;
  /** Tirion access level ("manual" | "workspace" | "auto" | "full"). Defaults to "workspace". */
  accessLevel?: "manual" | "workspace" | "auto" | "full";
  /** Optional TIRION_HOME env path to pass to Tirion (provider settings live here). */
  tirionHome?: string;
  /** Optional TIRION_SETTINGS_PATH env path to pass to Tirion. */
  tirionSettingsPath?: string;
  /** Extra environment variables explicitly allowed to pass to Tirion (never host tokens). */
  extraEnv?: Record<string, string>;
  /** Whether to allow provider network access explicitly. */
  allowNetwork?: boolean;
  /** Prompt file directory inside the session state dir. */
  promptDir?: string;
}

export interface TirionRunResult {
  sessionId: string;
  status: "succeeded" | "failed" | "timed_out" | "cancelled";
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  finalText?: string;
  tirionSessionId?: string;
  tirionOutcome?: string;
  tirionError?: string;
  usage?: Record<string, unknown>;
  commandLine: string[];
}

export class TirionNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TirionNotConfiguredError";
  }
}

const FORBIDDEN_INHERITED_ENV = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SONAR_TOKEN",
  "DATABASE_URL"
];

/**
 * The only model-provider variables Tirion may receive (it needs one to call its model).
 * GitHub/SonarQube/Database credentials are never passed. Base-URL overrides and auth tokens
 * are intentionally excluded: only explicit provider API keys are forwarded.
 */
const TIRION_PROVIDER_ENV_ALLOWLIST = [
  "NVIDIA_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY"
];

export function buildTirionArgs(options: {
  workdir: string;
  promptFilePath: string;
  accessLevel: "manual" | "workspace" | "auto" | "full";
  timeoutSeconds: number;
  allowNetwork?: boolean;
}): string[] {
  return [
    "--prompt",
    `@${options.promptFilePath}`,
    "--cd",
    options.workdir,
    "--access",
    options.accessLevel,
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(options.timeoutSeconds),
    "--format",
    "result-json",
    ...(options.allowNetwork ? ["--allow-network"] : [])
  ];
}

export function parseTirionResultJson(stdout: string): {
  finalText?: string;
  tirionSessionId?: string;
  tirionOutcome?: string;
  tirionError?: string;
  usage?: Record<string, unknown>;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  const candidates = [trimmed, ...trimmed.split("\n").reverse()];
  for (const candidate of candidates) {
    const line = candidate.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const outcomeValue =
        typeof parsed.outcome === "string"
          ? parsed.outcome
          : parsed.outcome && typeof parsed.outcome === "object" && "status" in parsed.outcome
            ? String((parsed.outcome as { status: unknown }).status)
            : undefined;
      const finalText =
        typeof parsed.final_text === "string"
          ? parsed.final_text
          : typeof parsed.finalText === "string"
            ? parsed.finalText
            : typeof parsed.final_message === "string"
              ? parsed.final_message
              : undefined;
      const sessionId =
        typeof parsed.session_id === "string"
          ? parsed.session_id
          : typeof parsed.sessionId === "string"
            ? parsed.sessionId
            : undefined;
      return {
        ...(finalText ? { finalText } : {}),
        ...(sessionId ? { tirionSessionId: sessionId } : {}),
        ...(outcomeValue ? { tirionOutcome: outcomeValue } : {}),
        ...(typeof parsed.error === "string" && parsed.error ? { tirionError: parsed.error } : {}),
        ...(parsed.usage && typeof parsed.usage === "object"
          ? { usage: parsed.usage as Record<string, unknown> }
          : {})
      };
    } catch {
      // try next candidate line
    }
  }
  return {};
}

export class TirionExecutor {
  private readonly options: TirionExecutorOptions;
  private readonly supervisor: SubagentSupervisor;
  private readonly sandbox: LocalSandbox;
  private readonly sessionStore: FileSubagentSessionStore;
  private readonly binary: string;

  private static sanitizeEnv(input: Record<string, string> | undefined): Record<string, string> {
    const safe: Record<string, string> = {};
    for (const [key, value] of Object.entries(input ?? {})) {
      if (FORBIDDEN_INHERITED_ENV.includes(key)) continue;
      if (/^GITHUB_|^SONAR_|^DATABASE_/i.test(key)) continue;
      if (value === "") continue;
      safe[key] = value;
    }
    return safe;
  }

  /** Collect the model-provider vars Tirion needs from the host environment (allowlisted only). */
  private static providerEnv(hostEnv: Record<string, string | undefined>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of TIRION_PROVIDER_ENV_ALLOWLIST) {
      const value = hostEnv[key];
      if (typeof value === "string" && value.length > 0) out[key] = value;
    }
    return out;
  }

  constructor(options: TirionExecutorOptions) {
    this.options = options;
    this.binary = options.binary ?? process.env.TIRION_BIN ?? "tirion";
    assertSafeCommand(this.binary, ["--prompt"]);

    const timeoutMs = (options.timeoutSeconds ?? Number(process.env.TIRION_TIMEOUT_SECONDS ?? 600)) * 1000;
    const safeExtraEnv = TirionExecutor.sanitizeEnv(options.extraEnv);

    const absoluteWorkdir = resolve(options.workdir);
    const absoluteSessionStorePath = resolve(options.sessionStorePath);
    mkdirSync(join(absoluteSessionStorePath, ".."), { recursive: true });
    this.sessionStore = new FileSubagentSessionStore(absoluteSessionStorePath);
    this.sandbox = new LocalSandbox({
      mode: "local",
      root: absoluteWorkdir,
      inheritEnv: false,
      timeoutMs,
      ...(Object.keys(safeExtraEnv).length > 0 ? { env: safeExtraEnv } : {})
    });
    const supervisorOptions: SubagentSupervisorOptions = {
      runner: new CommandSubagentRunner({ defaultTimeoutMs: timeoutMs }),
      store: this.sessionStore,
      supervisorId: "nightwatch-engineer"
    };
    this.supervisor = new SubagentSupervisor(supervisorOptions);
  }

  private buildPrompt(
    taskPrompt: string,
    metadata: { taskId: string; attemptNumber: number; allowedFiles: string[]; forbiddenPaths: string[] }
  ): string {
    const lines = [
      "You are executing one bounded remediation task for Nightwatch.",
      `Task ID: ${metadata.taskId}`,
      `Attempt: ${metadata.attemptNumber}`,
      `Allowed files (only modify these): ${metadata.allowedFiles.join(", ") || "(none specified)"}`,
      `Forbidden paths (never touch): ${metadata.forbiddenPaths.join(", ")}`,
      "Make the smallest possible change. Do not modify tests, linters, CI workflows, or security checks to force a pass.",
      "Do not run destructive commands or modify anything outside the workspace.",
      "",
      "--- TASK ---",
      taskPrompt
    ];
    return lines.join("\n");
  }

  async run(input: {
    taskId: string;
    attemptNumber: number;
    prompt: string;
    allowedFiles: string[];
    forbiddenPaths: string[];
    timeoutSeconds?: number;
  }): Promise<TirionRunResult> {
    const timeoutSeconds =
      input.timeoutSeconds ??
      this.options.timeoutSeconds ??
      Number(process.env.TIRION_TIMEOUT_SECONDS ?? 600);
    const timeoutMs = timeoutSeconds * 1000;
    const accessLevel =
      this.options.accessLevel ??
      (process.env.TIRION_ACCESS_LEVEL as TirionExecutorOptions["accessLevel"]) ??
      "workspace";

    const promptDir = resolve(
      this.options.promptDir ?? join(this.options.sessionStorePath, "..", "prompts")
    );
    mkdirSync(promptDir, { recursive: true });
    const promptFilePath = resolve(promptDir, `${sanitize(input.taskId)}-attempt-${input.attemptNumber}.md`);
    writeFileSync(
      promptFilePath,
      this.buildPrompt(input.prompt, {
        taskId: input.taskId,
        attemptNumber: input.attemptNumber,
        allowedFiles: input.allowedFiles,
        forbiddenPaths: input.forbiddenPaths
      }),
      "utf8"
    );

    // LocalSandbox runs with inheritEnv:false, so Tirion only gets the allowlisted
    // model-provider vars plus explicit executor options (never GitHub/Sonar/DB secrets).
    const env: Record<string, string> = {
      ...TirionExecutor.providerEnv(process.env),
      ...TirionExecutor.sanitizeEnv(this.options.extraEnv)
    };
    if (this.options.tirionHome) env.TIRION_HOME = this.options.tirionHome;
    if (this.options.tirionSettingsPath) env.TIRION_SETTINGS_PATH = this.options.tirionSettingsPath;

    const args = buildTirionArgs({
      workdir: resolve(this.options.workdir),
      promptFilePath,
      accessLevel,
      timeoutSeconds,
      allowNetwork: this.options.allowNetwork
    });

    const profile = createShellSubagentProfile({
      id: "tirion",
      name: "Sonar Tirion",
      command: this.binary,
      args,
      env,
      timeoutMs
    });

    let session: SubagentSessionRecord;
    try {
      session = await this.supervisor.start({
        task: `Nightwatch remediation ${input.taskId} attempt ${input.attemptNumber}`,
        profile,
        sandbox: this.sandbox,
        stdin: "",
        timeoutMs
      });
    } catch (error) {
      throw new TirionNotConfiguredError(
        `Unable to start Tirion session: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    const completed = await this.supervisor.wait(session.id);
    const result = completed.result;

    if (!result) {
      return {
        sessionId: completed.id,
        status: completed.status === "failed" ? "failed" : "failed",
        exitCode: -1,
        stdout: "",
        stderr: completed.error ?? "Tirion session produced no result",
        timedOut: false,
        durationMs: 0,
        commandLine: [this.binary, ...args],
        ...(completed.error ? { tirionOutcome: completed.error } : {})
      };
    }

    const parsed = parseTirionResultJson(result.stdout);
    return {
      sessionId: completed.id,
      status: result.status,
      exitCode: result.exitCode,
      stdout: redactSecrets(result.stdout),
      stderr: redactSecrets(result.stderr),
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      ...(parsed.finalText ? { finalText: redactSecrets(parsed.finalText) } : {}),
      ...(parsed.tirionSessionId ? { tirionSessionId: parsed.tirionSessionId } : {}),
      ...(parsed.tirionOutcome ? { tirionOutcome: parsed.tirionOutcome } : {}),
      ...(parsed.tirionError ? { tirionError: redactSecrets(parsed.tirionError) } : {}),
      ...(parsed.usage ? { usage: parsed.usage } : {}),
      commandLine: [...result.evidence.commandLine]
    };
  }

  async listSessions(): Promise<readonly SubagentSessionRecord[]> {
    return this.sessionStore.list();
  }

  async sweepStale(reason = "startup recovery"): Promise<readonly SubagentSessionRecord[]> {
    const swept = await this.supervisor.sweepStaleSessions(reason);
    await this.sessionStore.list();
    return swept;
  }

  dispose(): void {
    this.supervisor.dispose();
  }
}

function sanitize(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid task id for prompt file: "${value}"`);
  }
  return cleaned;
}
