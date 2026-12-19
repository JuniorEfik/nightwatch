import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  JsonlLogger,
  createSecretRedactor,
  redactSecrets
} from "@/logging/logger.js";

describe("secret redaction and JSONL logging", () => {
  it("redacts token patterns and registered secrets", () => {
    const redactor = createSecretRedactor(["super-secret-db-password"]);
    const raw =
      "token=ghp_1234567890abcdefghijklmnopqrstuvwxyz password=super-secret-db-password Bearer abcdefghijklmnop123456";
    const redacted = redactor.redact(raw);
    expect(redacted).not.toContain("ghp_1234567890");
    expect(redacted).not.toContain("super-secret-db-password");
    expect(redacted).toContain("[REDACTED]");
  });

  it("redacts default patterns via helper", () => {
    expect(redactSecrets("postgresql://user:pass@localhost:5432/db")).toContain("[REDACTED]");
    expect(redactSecrets("squ_abcdefghijklmnopqrstuvwxyz123456")).toBe("[REDACTED]");
    expect(redactSecrets("sk-1234567890abcdefghijklmnop")).toBe("[REDACTED]");
  });

  it("writes redacted UTC-timestamped night-shift and recovery JSONL records", () => {
    const runsDir = mkdtempSync(path.join(tmpdir(), "nightwatch-runs-"));
    const fixedDate = new Date("2026-12-18T02:15:00.000Z");
    const logger = new JsonlLogger({
      runsDir,
      now: () => fixedDate
    });

    const record = logger.logEvent({
      sessionId: "sess-1",
      taskId: "task-1",
      agent: "sentinel",
      eventType: "task.detected",
      operation: "poll github with ghp_1234567890abcdefghijklmnopqrstuvwxyz",
      result: "succeeded",
      durationMs: 120,
      checkpointRef: "checkpoints/task-1.json"
    });

    expect(record.timestamp).toBe("2026-12-18T02:15:00.000Z");
    expect(record.operation).not.toContain("ghp_1234567890");

    logger.logRecovery({
      sessionId: "sess-1",
      taskId: "task-1",
      operation: "resume from checkpoint",
      result: "recovered"
    });

    const lines = readFileSync(path.join(runsDir, "2026-12-18-night-shift.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).eventType).toBe("task.detected");

    const recLines = readFileSync(
      path.join(runsDir, "2026-12-18-recovery-events.jsonl"),
      "utf8"
    ).trim().split("\n");
    expect(recLines).toHaveLength(1);
    expect(JSON.parse(recLines[0]!).result).toBe("recovered");
  });
});
