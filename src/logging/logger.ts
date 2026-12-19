import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getEnv } from "../config/env.js";

export interface SecretRedactor {
  redact(input: string): string;
  registerSecret(secret: string): void;
}

const SECRET_PATTERNS: RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /squ_[A-Za-z0-9]{20,}/g,
  /sqp_[A-Za-z0-9]{20,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /nvapi-[A-Za-z0-9_-]{16,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@[^\s"']+/gi
];

const REDACTED_PLACEHOLDER = "[REDACTED]";

export function createSecretRedactor(initialSecrets: string[] = []): SecretRedactor {
  const registered = new Set<string>(
    initialSecrets.filter((secret) => secret.trim().length >= 6)
  );

  return {
    registerSecret(secret: string): void {
      if (secret.trim().length >= 6) {
        registered.add(secret);
      }
    },
    redact(input: string): string {
      let output = input;
      for (const secret of registered) {
        if (secret.length >= 6) {
          output = output.split(secret).join(REDACTED_PLACEHOLDER);
        }
      }
      for (const pattern of SECRET_PATTERNS) {
        output = output.replace(pattern, REDACTED_PLACEHOLDER);
      }
      return output;
    }
  };
}

const defaultRedactor = createSecretRedactor();

export function redactSecrets(input: string): string {
  return defaultRedactor.redact(input);
}

export function registerRuntimeSecret(secret: string): void {
  defaultRedactor.registerSecret(secret);
}

export interface LogEventInput {
  sessionId?: string;
  taskId?: string;
  agent: string;
  eventType: string;
  operation: string;
  result: "started" | "succeeded" | "failed" | "blocked" | "recovered" | "skipped";
  durationMs?: number;
  checkpointRef?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface LogEventRecord {
  timestamp: string;
  sessionId: string;
  taskId?: string;
  agent: string;
  eventType: string;
  operation: string;
  result: LogEventInput["result"];
  durationMs?: number;
  checkpointRef?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface LoggerOptions {
  runsDir?: string;
  redactor?: SecretRedactor;
  now?: () => Date;
  mirrorToConsole?: boolean;
  /** Optional sink invoked for every logged event (e.g. PostgreSQL dashboard projection). */
  onEvent?: (record: LogEventRecord) => void;
}

export class JsonlLogger {
  private readonly runsDir: string;
  private readonly redactor: SecretRedactor;
  private readonly now: () => Date;
  private readonly mirrorToConsole: boolean;
  private readonly onEvent?: (record: LogEventRecord) => void;

  constructor(options: LoggerOptions = {}) {
    this.runsDir = options.runsDir ?? getEnv().NIGHTWATCH_RUNS_DIR;
    this.redactor = options.redactor ?? defaultRedactor;
    this.now = options.now ?? (() => new Date());
    this.mirrorToConsole = options.mirrorToConsole ?? false;
    this.onEvent = options.onEvent;
  }

  get directory(): string {
    return this.runsDir;
  }

  private appendLine(filename: string, payload: Record<string, unknown>): void {
    mkdirSync(this.runsDir, { recursive: true });
    const serialized = JSON.stringify(payload);
    const redacted = this.redactor.redact(serialized);
    appendFileSync(join(this.runsDir, filename), `${redacted}\n`, "utf8");
    if (this.mirrorToConsole) {
      process.stdout.write(`${redacted}\n`);
    }
  }

  private dateStamp(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  logEvent(input: LogEventInput): LogEventRecord {
    const now = this.now();
    const record: LogEventRecord = {
      timestamp: now.toISOString(),
      sessionId: input.sessionId ?? "system",
      ...(input.taskId ? { taskId: input.taskId } : {}),
      agent: input.agent,
      eventType: input.eventType,
      operation: this.redactor.redact(input.operation),
      result: input.result,
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.checkpointRef ? { checkpointRef: input.checkpointRef } : {}),
      ...(input.error ? { error: this.redactor.redact(input.error) } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {})
    };

    this.appendLine(`${this.dateStamp(now)}-night-shift.jsonl`, { ...record });
    if (this.onEvent) {
      try {
        this.onEvent(record);
      } catch {
        // Event sinks must never break logging or the night shift.
      }
    }
    return record;
  }

  logRecovery(event: {
    sessionId: string;
    taskId?: string;
    operation: string;
    result: "recovered" | "succeeded" | "failed";
    checkpointRef?: string;
    error?: string;
    metadata?: Record<string, unknown>;
  }): void {
    const now = this.now();
    const record = {
      timestamp: now.toISOString(),
      sessionId: event.sessionId,
      ...(event.taskId ? { taskId: event.taskId } : {}),
      agent: "orchestrator",
      eventType: "recovery_event",
      operation: this.redactor.redact(event.operation),
      result: event.result,
      ...(event.checkpointRef ? { checkpointRef: event.checkpointRef } : {}),
      ...(event.error ? { error: this.redactor.redact(event.error) } : {}),
      ...(event.metadata ? { metadata: event.metadata } : {})
    };
    this.appendLine(`${this.dateStamp(now)}-recovery-events.jsonl`, record);
  }
}
