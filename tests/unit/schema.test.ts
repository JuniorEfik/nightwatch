import { describe, expect, it } from "vitest";
import * as schema from "@/database/schema/index.js";

describe("database schema", () => {
  it("exports all required Nightwatch entities and 15 task statuses", () => {
    expect(schema.users).toBeDefined();
    expect(schema.repositories).toBeDefined();
    expect(schema.nightShiftSessions).toBeDefined();
    expect(schema.engineeringTasks).toBeDefined();
    expect(schema.agentExecutions).toBeDefined();
    expect(schema.verificationRecords).toBeDefined();
    expect(schema.pullRequests).toBeDefined();
    expect(schema.auditEvents).toBeDefined();

    expect(schema.taskStatusEnum.enumValues).toEqual([
      "detected",
      "queued",
      "investigating",
      "investigated",
      "awaiting_policy",
      "approved_for_remediation",
      "engineering",
      "verifying",
      "verification_failed",
      "verified",
      "creating_pr",
      "pr_created",
      "blocked",
      "failed",
      "cancelled"
    ]);
    expect(schema.taskStatusEnum.enumValues).toHaveLength(15);
  });
});
