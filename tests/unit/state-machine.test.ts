import { describe, expect, it } from "vitest";
import {
  InvalidStateTransitionError,
  assertTransition,
  canTransition,
  isTerminalStatus,
  transitionTask
} from "@/shared/domain.js";

describe("task state machine", () => {
  it("allows the full happy path from detected to pr_created", () => {
    const path = [
      "detected",
      "queued",
      "investigating",
      "investigated",
      "awaiting_policy",
      "approved_for_remediation",
      "engineering",
      "verifying",
      "verified",
      "creating_pr",
      "pr_created"
    ] as const;

    for (let i = 0; i < path.length - 1; i += 1) {
      expect(canTransition(path[i]!, path[i + 1]!)).toBe(true);
      expect(transitionTask(path[i]!, path[i + 1]!)).toBe(path[i + 1]);
    }
    expect(isTerminalStatus("pr_created")).toBe(true);
  });

  it("allows verification_failed to loop back to engineering", () => {
    expect(canTransition("verification_failed", "engineering")).toBe(true);
    expect(canTransition("verification_failed", "failed")).toBe(true);
  });

  it("rejects skipping investigation directly to engineering", () => {
    expect(canTransition("detected", "engineering")).toBe(false);
    expect(() => assertTransition("detected", "engineering")).toThrow(
      InvalidStateTransitionError
    );
  });

  it("prevents transitions out of terminal states", () => {
    expect(canTransition("pr_created", "engineering")).toBe(false);
    expect(canTransition("blocked", "approved_for_remediation")).toBe(false);
    expect(canTransition("failed", "verifying")).toBe(false);
    expect(canTransition("cancelled", "investigating")).toBe(false);
  });

  it("allows cancelling non-terminal states", () => {
    expect(canTransition("queued", "cancelled")).toBe(true);
    expect(canTransition("engineering", "cancelled")).toBe(true);
    expect(canTransition("creating_pr", "cancelled")).toBe(true);
  });
});
