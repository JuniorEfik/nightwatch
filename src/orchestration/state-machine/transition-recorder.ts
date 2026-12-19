import {
  ALLOWED_TRANSITIONS,
  assertTransition,
  isTerminalStatus,
  type TaskStatus
} from "../../shared/domain.js";

export interface TransitionRecord {
  from: TaskStatus;
  to: TaskStatus;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export type TransitionCallback = (
  from: TaskStatus,
  to: TaskStatus,
  metadata?: Record<string, unknown>
) => Promise<void> | void;

function findShortestPath(from: TaskStatus, to: TaskStatus): TaskStatus[] | undefined {
  if (from === to) return [];
  const queue: Array<{ status: TaskStatus; path: TaskStatus[] }> = [{ status: from, path: [] }];
  const visited = new Set<TaskStatus>([from]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of ALLOWED_TRANSITIONS[current.status]) {
      if (visited.has(next)) continue;
      const path = [...current.path, next];
      if (next === to) return path;
      visited.add(next);
      queue.push({ status: next, path });
    }
  }
  return undefined;
}

export class TransitionRecorder {
  private current: TaskStatus;
  private readonly callback: TransitionCallback;
  readonly history: TransitionRecord[] = [];

  constructor(
    initialStatus: TaskStatus,
    callback: TransitionCallback
  ) {
    this.current = initialStatus;
    this.callback = callback;
  }

  get status(): TaskStatus {
    return this.current;
  }

  async advanceTo(target: TaskStatus, metadata?: Record<string, unknown>): Promise<TaskStatus> {
    if (this.current === target) {
      return this.current;
    }
    if (isTerminalStatus(this.current)) {
      assertTransition(this.current, target);
    }
    const path = findShortestPath(this.current, target);
    if (!path) {
      assertTransition(this.current, target);
      return this.current;
    }
    for (let i = 0; i < path.length; i += 1) {
      const from = this.current;
      const to = path[i]!;
      assertTransition(from, to);
      await this.callback(from, to, i === path.length - 1 ? metadata : undefined);
      this.history.push({
        from,
        to,
        timestamp: new Date().toISOString(),
        ...(i === path.length - 1 && metadata ? { metadata } : {})
      });
      this.current = to;
    }
    return this.current;
  }
}
