import type { DiscoveredTask, RiskLevel, Severity } from "../../shared/domain.js";

const SEVERITY_WEIGHT: Record<Severity, number> = {
  critical: 100,
  high: 70,
  medium: 40,
  low: 15
};

const RISK_PENALTY: Record<RiskLevel, number> = {
  low: 0,
  medium: 10,
  high: 30,
  prohibited: 100
};

export interface PrioritizedTask {
  task: DiscoveredTask;
  priorityScore: number;
  recommendedForInvestigation: boolean;
}

export interface TriageOptions {
  /** Maximum number of tasks to recommend for investigation in one polling cycle. */
  maxPerCycle?: number;
  /** Tasks older than this many milliseconds are deprioritized. */
  staleAfterMs?: number;
  now?: () => Date;
}

export function computeTaskPriorityScore(task: DiscoveredTask, now: Date = new Date()): number {
  let score = SEVERITY_WEIGHT[task.severity] - RISK_PENALTY[task.initialRisk];
  const ageMs = Math.max(0, now.getTime() - Date.parse(task.detectedAt));
  // Fresh failures are more actionable than old ones; decay up to 20 points over 24h.
  const decay = Math.min(20, Math.floor(ageMs / (60 * 60 * 1000)) * 2);
  score -= decay;
  if (task.initialRisk === "prohibited") {
    score = Math.min(score, 0);
  }
  return Math.max(0, Math.round(score));
}

export function prioritizeTasks(
  tasks: readonly DiscoveredTask[],
  options: TriageOptions = {}
): PrioritizedTask[] {
  const now = (options.now ?? (() => new Date()))();
  const maxPerCycle = options.maxPerCycle ?? 5;
  const staleAfterMs = options.staleAfterMs ?? 72 * 60 * 60 * 1000;

  const scored = tasks.map((task) => ({
    task,
    priorityScore: computeTaskPriorityScore(task, now),
    ageMs: Math.max(0, now.getTime() - Date.parse(task.detectedAt))
  }));

  scored.sort((a, b) => {
    if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
    return a.ageMs - b.ageMs;
  });

  return scored.map((entry, index) => ({
    task: entry.task,
    priorityScore: entry.priorityScore,
    recommendedForInvestigation:
      entry.task.initialRisk !== "prohibited" && entry.ageMs <= staleAfterMs && index < maxPerCycle
  }));
}
