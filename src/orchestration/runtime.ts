import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  type ModelProvider,
  type ToolDefinition
} from "@future-agi/omega-core";
import type { MemoryStore } from "@future-agi/omega-memory";
import type { NightwatchEnv } from "../config/env.js";
import type { NightwatchMemory } from "./memory.js";

export function resolveModelSpecFromEnv(env: NightwatchEnv): string {
  if (env.OMEGA_MODEL_PROVIDER && env.OMEGA_MODEL_ID) {
    return `${env.OMEGA_MODEL_PROVIDER}:${env.OMEGA_MODEL_ID}`;
  }
  return "";
}

export function createNightwatchModelProvider(modelSpec: string): ModelProvider {
  if (!modelSpec.includes(":")) {
    throw new Error(
      `Invalid Omega model specification "${modelSpec}". Expected "<vendor>:<model>" or "echo".`
    );
  }
  return createProviderFromModel(modelSpec);
}

export interface NightwatchRuntimeOptions {
  modelProvider: ModelProvider;
  tools?: readonly ToolDefinition[];
  memory?: NightwatchMemory | MemoryStore;
}

export function createNightwatchRuntime(options: NightwatchRuntimeOptions): OmegaRuntime {
  const providers = new ProviderRegistry().register(options.modelProvider);
  const tools = new ToolRegistry({ validateInput: true });
  for (const definition of options.tools ?? []) {
    tools.register(definition);
  }

  const memoryStore =
    options.memory && "store" in options.memory ? options.memory.store : options.memory;

  return new OmegaRuntime({
    providers,
    tools,
    ...(memoryStore ? { memory: memoryStore } : {})
  });
}
