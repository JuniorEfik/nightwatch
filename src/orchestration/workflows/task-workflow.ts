import {
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowEdge,
  workflowLoopEdge,
  type ToolDefinition
} from "@future-agi/omega-core";

export interface TaskWorkflowInput {
  taskId: string;
  sessionId: string;
  repositoryFullName: string;
  maxAttempts: number;
}

const DEFAULT_MAX_PASSES = 3;

export function buildTaskWorkflow(toolsByName: Record<string, ToolDefinition>, maxAttempts: number) {
  const required = [
    "invoke_investigator",
    "policy_gate",
    "record_blocked",
    "engineer_attempt",
    "run_verification",
    "verification_gate",
    "mark_failed",
    "reconcile_pr_intent",
    "create_draft_pr"
  ];
  for (const name of required) {
    if (!toolsByName[name]) {
      throw new Error(`Missing required task workflow tool: ${name}`);
    }
  }

  const maxPasses = Math.max(1, Math.min(maxAttempts, DEFAULT_MAX_PASSES));

  return defineWorkflow({
    id: "nightwatch-task-workflow",
    name: "Nightwatch task remediation",
    description:
      "Investigates a detected repository issue, applies the remediation safety policy, delegates isolated fixing to Tirion, independently verifies the result, and opens a draft PR for human approval.",
    steps: [
      inputStep("input"),
      toolStep("investigate", toolsByName.invoke_investigator!, { arguments: {} }),
      toolStep("policy_gate", toolsByName.policy_gate!, { arguments: {} }),
      toolStep("record_blocked", toolsByName.record_blocked!, { arguments: {} }),
      toolStep("engineer_attempt", toolsByName.engineer_attempt!, { arguments: {} }),
      toolStep("run_verification", toolsByName.run_verification!, { arguments: {} }),
      toolStep("verification_gate", toolsByName.verification_gate!, { arguments: {} }),
      toolStep("mark_failed", toolsByName.mark_failed!, { arguments: {} }),
      toolStep("reconcile_pr_intent", toolsByName.reconcile_pr_intent!, { arguments: {} }),
      toolStep("create_draft_pr", toolsByName.create_draft_pr!, { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.verification_gate.content" })
    ],
    edges: [
      workflowEdge("input", "investigate"),
      workflowEdge("investigate", "policy_gate"),
      workflowEdge("policy_gate", "engineer_attempt", {
        condition: { path: "output.content.approved", equals: true }
      }),
      workflowEdge("policy_gate", "record_blocked", { kind: "fallback" }),
      workflowEdge("engineer_attempt", "run_verification"),
      workflowEdge("run_verification", "verification_gate"),
      workflowEdge("verification_gate", "reconcile_pr_intent", {
        condition: { path: "output.content.accepted", equals: true }
      }),
      workflowEdge("verification_gate", "mark_failed", { kind: "fallback" }),
      workflowLoopEdge("verification_gate", "engineer_attempt", {
        until: {
          any: [
            { path: "output.content.accepted", equals: true },
            { path: "output.content.retryRecommended", equals: false }
          ]
        },
        maxPasses
      }),
      workflowEdge("reconcile_pr_intent", "create_draft_pr"),
      workflowEdge("record_blocked", "final"),
      workflowEdge("create_draft_pr", "final"),
      workflowEdge("mark_failed", "final")
    ],
    outputNodeId: "final"
  });
}
