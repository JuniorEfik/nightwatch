import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const NODE_BIN = process.execPath;
const DRILL_SCRIPT = join(process.cwd(), "scripts", "pull-the-plug-drill.ts");

function readJsonl(dir: string, suffix: string): Array<Record<string, unknown>> {
  const runsDir = join(dir, "runs");
  if (!existsSync(runsDir)) return [];
  const files = readdirSync(runsDir).filter((f) => f.endsWith(suffix)).sort();
  const out: Array<Record<string, unknown>> = [];
  for (const file of files) {
    for (const line of readFileSync(join(runsDir, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // ignore malformed
      }
    }
  }
  return out;
}

function runDrill(dir: string, mode: "run" | "resume" | "resume-hang") {
  const child = spawn(NODE_BIN, ["--import", "tsx", DRILL_SCRIPT], {
    cwd: process.cwd(),
    env: { ...process.env, NW_DRILL_DIR: dir, NW_DRILL_MODE: mode },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => {
    stdout += d.toString();
  });
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  return { child, getOutput: () => ({ stdout, stderr }) };
}

describe("Stage 9 — Pull-the-plug SIGKILL crash recovery", () => {
  it("survives a real SIGKILL mid-engineering, resumes from checkpoint without repeating investigation, and logs recovery evidence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-plug-"));
    const first = runDrill(dir, "run");

    // Wait until the child has reached engineering (checkpoint after policy_gate is already on disk)
    const deadline = Date.now() + 30_000;
    let reachedEngineering = false;
    while (Date.now() < deadline) {
      const events = readJsonl(dir, "-night-shift.jsonl");
      if (events.some((e) => e.eventType === "drill.engineering_started")) {
        reachedEngineering = true;
        break;
      }
      if (first.child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(reachedEngineering).toBe(true);

    // Verify checkpoint exists mid-workflow before the kill
    const checkpointFile = join(dir, "omega", "checkpoints", "nw-drill-task-1.json");
    expect(existsSync(checkpointFile)).toBe(true);
    const savedBeforeKill = JSON.parse(readFileSync(checkpointFile, "utf8")) as {
      checkpoint: { phase: string; completedNodeIds: string[]; nextNodeIds: string[] };
    };
    expect(savedBeforeKill.checkpoint.phase).not.toBe("finished");
    expect(savedBeforeKill.checkpoint.completedNodeIds).toContain("investigate");
    expect(savedBeforeKill.checkpoint.completedNodeIds).toContain("policy_gate");

    // PULL THE PLUG: SIGKILL the child process
    if (first.child.exitCode !== null) {
      throw new Error(`Drill child exited before SIGKILL (code ${first.child.exitCode}): ${first.getOutput().stderr.slice(0, 1000)}`);
    }
    const exitPromise = new Promise<void>((resolve) => first.child.once("exit", () => resolve()));
    first.child.kill("SIGKILL");
    await exitPromise;

    const afterKillEvents = readJsonl(dir, "-night-shift.jsonl");
    expect(afterKillEvents.some((e) => e.eventType === "workflow.completed")).toBe(false);

    // Verify session state file shows an interrupted "running" session
    const sessionFile = join(dir, "omega", "session-state.json");
    const sessionBefore = JSON.parse(readFileSync(sessionFile, "utf8")) as {
      status: string;
      recoveryCount: number;
      tasks: Record<string, { status: string; task?: unknown }>;
    };
    expect(sessionBefore.status).toBe("running");
    expect(sessionBefore.tasks["nw-drill-task-1"]?.task).toBeTruthy();

    // RESTART: launch a fresh process on the same data dir in resume mode
    const second = runDrill(dir, "resume");
    const exitCode = await new Promise<number | null>((resolve) => second.child.once("exit", (code) => resolve(code)));
    const output = second.getOutput();
    if (exitCode !== 0) {
      throw new Error(`Resume process failed (${exitCode}): ${output.stderr.slice(0, 2000)}`);
    }

    // Recovery assertions
    const counters = JSON.parse(readFileSync(join(dir, "counters.json"), "utf8")) as Record<string, number>;
    expect(counters.investigate).toBe(1); // investigation NOT repeated after restart
    expect(counters.engineer).toBe(2); // engineering ran once before kill, once after resume
    expect(counters.verify).toBe(1); // verification only once (after resume)
    expect(counters.pr).toBe(1); // PR only once

    const sessionAfter = JSON.parse(readFileSync(sessionFile, "utf8")) as {
      status: string;
      recoveryCount: number;
      tasks: Record<string, { status: string }>;
    };
    expect(sessionAfter.recoveryCount).toBe(1);
    expect(sessionAfter.tasks["nw-drill-task-1"]?.status).toBe("pr_created");

    const recoveryEvents = readJsonl(dir, "-recovery-events.jsonl");
    expect(recoveryEvents.some((e) => String(e.operation).includes("Startup recovery detected"))).toBe(true);
    expect(recoveryEvents.some((e) => String(e.operation).includes("Resuming workflow from checkpoint"))).toBe(true);

    const finalCheckpoint = JSON.parse(readFileSync(checkpointFile, "utf8")) as {
      checkpoint: { phase: string; completedNodeIds: string[] };
    };
    expect(finalCheckpoint.checkpoint.phase).toBe("finished");
    expect(finalCheckpoint.checkpoint.completedNodeIds).toContain("create_draft_pr");
  }, 60_000);

  it("survives repeated restarts (two consecutive SIGKILLs) and completes the task without duplicating investigation or PRs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-plug-twice-"));
    const waitForEventCount = async (
      child: ReturnType<typeof runDrill>["child"],
      eventType: string,
      count: number
    ): Promise<void> => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const events = readJsonl(dir, "-night-shift.jsonl");
        if (events.filter((e) => e.eventType === eventType).length >= count) return;
        if (child.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for ${count} ${eventType} event(s)`);
    };
    const killAndWait = async (child: ReturnType<typeof runDrill>["child"]): Promise<void> => {
      if (child.exitCode !== null) {
        throw new Error(`Drill child exited before SIGKILL (code ${child.exitCode})`);
      }
      const exitPromise = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exitPromise;
    };

    // First start: detect -> investigate -> policy -> engineer begins -> SIGKILL.
    const first = runDrill(dir, "run");
    await waitForEventCount(first.child, "drill.engineering_started", 1);
    await killAndWait(first.child);

    // Second start: startup recovery resumes from checkpoint, re-enters engineering, hangs -> SIGKILL again.
    const second = runDrill(dir, "resume-hang");
    await waitForEventCount(second.child, "drill.engineering_started", 2);
    const sessionMid = JSON.parse(
      readFileSync(join(dir, "omega", "session-state.json"), "utf8")
    ) as { status: string; recoveryCount: number };
    expect(sessionMid.recoveryCount).toBe(1);
    await killAndWait(second.child);

    // Third start: recovery resumes from checkpoint and completes the workflow.
    const third = runDrill(dir, "resume");
    const exitCode = await new Promise<number | null>((resolve) =>
      third.child.once("exit", (code) => resolve(code))
    );
    const output = third.getOutput();
    if (exitCode !== 0) {
      throw new Error(`Second resume failed (${exitCode}): ${output.stderr.slice(0, 2000)}`);
    }

    const counters = JSON.parse(readFileSync(join(dir, "counters.json"), "utf8")) as Record<string, number>;
    expect(counters.investigate).toBe(1); // investigation completed once and was never repeated
    expect(counters.engineer).toBe(3); // engineering re-entered after each restart
    expect(counters.verify).toBe(1);
    expect(counters.pr).toBe(1); // PR created exactly once across two restarts

    const sessionAfter = JSON.parse(
      readFileSync(join(dir, "omega", "session-state.json"), "utf8")
    ) as { status: string; recoveryCount: number; tasks: Record<string, { status: string }> };
    expect(sessionAfter.status).toBe("completed");
    expect(sessionAfter.recoveryCount).toBe(2);
    expect(sessionAfter.tasks["nw-drill-task-1"]?.status).toBe("pr_created");

    const recoveryEvents = readJsonl(dir, "-recovery-events.jsonl");
    expect(
      recoveryEvents.filter((e) => String(e.operation).includes("Startup recovery detected")).length
    ).toBe(2);

    const finalCheckpoint = JSON.parse(
      readFileSync(join(dir, "omega", "checkpoints", "nw-drill-task-1.json"), "utf8")
    ) as { checkpoint: { phase: string; completedNodeIds: string[] } };
    expect(finalCheckpoint.checkpoint.phase).toBe("finished");
    expect(finalCheckpoint.checkpoint.completedNodeIds).toContain("create_draft_pr");
  }, 90_000);
});
