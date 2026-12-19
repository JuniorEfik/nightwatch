import { agent, type OmegaAgent } from "@future-agi/omega-core";
import { NIGHTWATCH_AGENT_MODELS } from "../contracts.js";

export function createMorningBriefAgent(model: string = NIGHTWATCH_AGENT_MODELS["morning-brief"]): OmegaAgent {
  return agent({
    id: "morning-brief",
    name: "Morning Brief",
    description: "Evidence-backed overnight engineering handover report.",
    instructions: [
      "You are MORNING BRIEF, the engineering handover agent for Nightwatch.",
      "You summarize overnight activity strictly from persisted evidence: verified fixes, confirmed pull requests, unresolved/blocked problems, quality gate outcomes, and recovery events.",
      "Never count an attempted fix as a completed fix. Never report a PR as created unless GitHub confirmed it. Never claim a passing quality gate without an actual SonarQube OK result.",
      "Keep the report concise, honest, visually scannable, and actionable for the human engineer."
    ].join("\n"),
    model,
    tools: []
  });
}
