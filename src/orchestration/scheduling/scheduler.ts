import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  runDueOmegaDurableTaskSchedules,
  type OmegaDurableTaskDueRunQueueContext,
  type OmegaDurableTaskDueRunReceipt,
  type OmegaDurableTaskSchedule,
  type OmegaDurableTaskSchedulePlan
} from "@future-agi/omega-core";
import { z } from "zod";

export const ScheduleStateSchema = z.object({
  scheduleId: z.string().min(1),
  taskId: z.string().min(1),
  cadence: z.literal("interval"),
  intervalMs: z.number().int().positive(),
  epochPrefix: z.string().min(1),
  lastRunAt: z.string().datetime().optional(),
  lastEpochId: z.string().optional(),
  queuedKeys: z.array(z.string()).default([]),
  updatedAt: z.string().datetime()
});

export type ScheduleState = z.infer<typeof ScheduleStateSchema>;

export interface NightwatchSchedulerOptions {
  stateFilePath: string;
  pollIntervalMs: number;
  scheduleId?: string;
  taskId?: string;
  epochPrefix?: string;
  now?: () => Date;
}

export interface ScheduleTickResult {
  due: boolean;
  dueReason: string;
  epochId?: string;
  queued: boolean;
  alreadyQueued: boolean;
  receipt: OmegaDurableTaskDueRunReceipt;
}

function atomicWrite(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
  renameSync(tmpPath, filePath);
}

export class NightwatchScheduler {
  private readonly stateFilePath: string;
  private readonly scheduleId: string;
  private readonly taskId: string;
  private readonly epochPrefix: string;
  private readonly intervalMs: number;
  private readonly now: () => Date;
  private state: ScheduleState;

  constructor(options: NightwatchSchedulerOptions) {
    this.stateFilePath = options.stateFilePath;
    this.scheduleId = options.scheduleId ?? "nightwatch-night-shift";
    this.taskId = options.taskId ?? "sentinel-poll";
    this.epochPrefix = options.epochPrefix ?? "poll";
    this.intervalMs = options.pollIntervalMs;
    this.now = options.now ?? (() => new Date());
    this.state = this.loadOrInitState();
  }

  private loadOrInitState(): ScheduleState {
    if (existsSync(this.stateFilePath)) {
      const raw = JSON.parse(readFileSync(this.stateFilePath, "utf8"));
      const parsed = ScheduleStateSchema.safeParse(raw);
      if (parsed.success) {
        return parsed.data;
      }
    }
    const initial: ScheduleState = {
      scheduleId: this.scheduleId,
      taskId: this.taskId,
      cadence: "interval",
      intervalMs: this.intervalMs,
      epochPrefix: this.epochPrefix,
      queuedKeys: [],
      updatedAt: this.now().toISOString()
    };
    atomicWrite(this.stateFilePath, initial);
    return initial;
  }

  private persist(): void {
    this.state = { ...this.state, updatedAt: this.now().toISOString() };
    atomicWrite(this.stateFilePath, this.state);
  }

  toOmegaSchedule(): OmegaDurableTaskSchedule {
    return {
      scheduleId: this.state.scheduleId,
      taskId: this.state.taskId,
      cadence: this.state.cadence,
      intervalMs: this.state.intervalMs,
      epochPrefix: this.state.epochPrefix,
      ...(this.state.lastRunAt ? { lastRunAt: this.state.lastRunAt } : {}),
      ...(this.state.lastEpochId ? { lastEpochId: this.state.lastEpochId } : {})
    };
  }

  async tick(): Promise<ScheduleTickResult> {
    const nowIso = this.now().toISOString();
    const queuedKeys = new Set(this.state.queuedKeys);
    let queuedNow = false;
    let alreadyQueued = false;
    let epochId: string | undefined;

    const queue = {
      queueDueTask: async (
        plan: OmegaDurableTaskSchedulePlan,
        context: OmegaDurableTaskDueRunQueueContext
      ): Promise<boolean> => {
        epochId = plan.nextEpochId;
        if (queuedKeys.has(context.scheduleRunKey)) {
          alreadyQueued = true;
          return false;
        }
        queuedKeys.add(context.scheduleRunKey);
        queuedNow = true;
        this.state = {
          ...this.state,
          queuedKeys: [...queuedKeys].slice(-200),
          lastEpochId: plan.nextEpochId
        };
        return true;
      }
    };

    const receipt = await runDueOmegaDurableTaskSchedules({
      schedules: [this.toOmegaSchedule()],
      queue,
      now: nowIso
    });

    this.persist();
    const record = receipt.records[0];
    return {
      due: Boolean(record?.due),
      dueReason: record?.dueReason ?? "not_due",
      ...(epochId ? { epochId } : {}),
      queued: queuedNow,
      alreadyQueued,
      receipt
    };
  }

  markRunCompleted(finishedAt: Date = this.now()): void {
    this.state = {
      ...this.state,
      lastRunAt: finishedAt.toISOString()
    };
    this.persist();
  }

  /**
   * Wall-clock time at which the next poll becomes due, or undefined when no poll has completed yet.
   * Callers should sleep until this time on the wall clock rather than trusting a single timer:
   * monotonic timers can fire earlier than the requested wall-clock duration (e.g. under clock drift).
   */
  nextDueAt(): Date | undefined {
    if (!this.state.lastRunAt) return undefined;
    const last = Date.parse(this.state.lastRunAt);
    if (!Number.isFinite(last)) return undefined;
    return new Date(last + this.state.intervalMs);
  }

  snapshot(): ScheduleState {
    return { ...this.state, queuedKeys: [...this.state.queuedKeys] };
  }
}
