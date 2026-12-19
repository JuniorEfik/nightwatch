import { realpathSync, existsSync } from "node:fs";
import path from "node:path";

export class PathValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathValidationError";
  }
}

export function resolveInsideRoot(rootDir: string, candidatePath: string): string {
  if (candidatePath.includes("\0")) {
    throw new PathValidationError("Path contains null byte");
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(resolvedRoot, candidatePath);
  const relative = path.relative(resolvedRoot, resolvedCandidate);

  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PathValidationError(
      `Path "${candidatePath}" escapes root directory "${resolvedRoot}"`
    );
  }

  if (existsSync(resolvedCandidate)) {
    const realRoot = realpathSync(resolvedRoot);
    const realCandidate = realpathSync(resolvedCandidate);
    const realRelative = path.relative(realRoot, realCandidate);
    if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
      throw new PathValidationError(
        `Resolved symlink path "${candidatePath}" escapes root directory "${realRoot}"`
      );
    }
  }

  return resolvedCandidate;
}

export function normalizeRepoRelativePath(input: string): string {
  if (input.includes("\0")) {
    throw new PathValidationError("Path contains null byte");
  }
  if (path.isAbsolute(input)) {
    throw new PathValidationError(`Expected repo-relative path, received absolute path: ${input}`);
  }
  const normalized = path.posix.normalize(input.replaceAll("\\", "/"));
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new PathValidationError(`Path traversal detected: ${input}`);
  }
  return normalized.replace(/^\.\//, "");
}

const FORBIDDEN_SEGMENT_PATTERNS: RegExp[] = [
  /^\.git(?:\/|$)/,
  /^\.env(?:\.|$)/,
  /^\.github\/workflows(?:\/|$)/,
  /^sonar-project\.properties$/,
  /(?:^|\/)auth(?:\/|$)/i,
  /(?:^|\/)migrations?(?:\/|$)/i,
  /(?:^|\/)secrets?(?:\/|$)/i
];

export function isForbiddenRepoPath(
  repoRelativePath: string,
  extraForbidden: string[] = []
): boolean {
  const normalized = normalizeRepoRelativePath(repoRelativePath);
  for (const pattern of FORBIDDEN_SEGMENT_PATTERNS) {
    if (pattern.test(normalized)) return true;
  }
  for (const forbidden of extraForbidden) {
    let cleaned = forbidden;
    while (cleaned.endsWith("/")) cleaned = cleaned.slice(0, -1);
    if (cleaned && (normalized === cleaned || normalized.startsWith(`${cleaned}/`))) {
      return true;
    }
  }
  return false;
}
