import { isForbiddenRepoPath, normalizeRepoRelativePath } from "../../security/path-validator.js";

export interface DiffPolicyInput {
  changedFiles: readonly string[];
  allowedFiles: readonly string[];
  forbiddenPaths?: readonly string[];
  maxChangedFiles?: number;
}

export interface DiffPolicyResult {
  passed: boolean;
  violations: string[];
  allowedChangedFiles: string[];
  forbiddenChangedFiles: string[];
}

function pathMatchesAllowed(changed: string, allowed: string): boolean {
  let cleanAllowed = allowed;
  while (cleanAllowed.endsWith("/")) cleanAllowed = cleanAllowed.slice(0, -1);
  if (!cleanAllowed) return false;
  if (changed === cleanAllowed) return true;
  if (cleanAllowed.includes("*")) {
    const pattern = cleanAllowed
      .split("**")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+"))
      .join(".*");
    return new RegExp(`^${pattern}$`).test(changed);
  }
  return changed.startsWith(`${cleanAllowed}/`);
}

export function evaluateDiffPolicy(input: DiffPolicyInput): DiffPolicyResult {
  const maxChangedFiles = input.maxChangedFiles ?? 25;
  const violations: string[] = [];
  const allowedChangedFiles: string[] = [];
  const forbiddenChangedFiles: string[] = [];
  const extraForbidden = [...(input.forbiddenPaths ?? [])];

  if (input.changedFiles.length === 0) {
    violations.push("No files were changed by the coding worker");
  }
  if (input.changedFiles.length > maxChangedFiles) {
    violations.push(`Too many files changed (${input.changedFiles.length} > ${maxChangedFiles})`);
  }

  for (const rawFile of input.changedFiles) {
    let normalized: string;
    try {
      normalized = normalizeRepoRelativePath(rawFile);
    } catch {
      violations.push(`Invalid changed file path: ${rawFile}`);
      continue;
    }

    if (isForbiddenRepoPath(normalized, extraForbidden)) {
      forbiddenChangedFiles.push(normalized);
      violations.push(`Forbidden path modified: ${normalized}`);
      continue;
    }

    const scopeRequired = input.allowedFiles.length > 0;
    const inScope = input.allowedFiles.some((allowed) => pathMatchesAllowed(normalized, allowed));
    if (scopeRequired && !inScope) {
      violations.push(`Changed file outside allowedFiles scope: ${normalized}`);
      continue;
    }
    allowedChangedFiles.push(normalized);
  }

  return {
    passed: violations.length === 0,
    violations,
    allowedChangedFiles,
    forbiddenChangedFiles
  };
}
