import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  PathValidationError,
  isForbiddenRepoPath,
  normalizeRepoRelativePath,
  resolveInsideRoot
} from "../../security/path-validator.js";
import { redactSecrets } from "../../logging/logger.js";
import { z } from "zod";

export const ReproductionSchema = z.object({
  attempted: z.boolean(),
  reproduced: z.boolean(),
  command: z.string().optional(),
  exitCode: z.number().int().nullable().optional(),
  outputSnippet: z.string().optional()
});
export type ReproductionSchemaType = z.infer<typeof ReproductionSchema>;

const SOURCE_FILE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".rb",
  ".php",
  ".cs",
  ".vue",
  ".svelte",
  ".json",
  ".yml",
  ".yaml",
  ".md"
];

const TEST_FILE_PATTERN = /(?:^|\/)[\w.-]+\.(?:test|spec)\.[a-z]+$/i;
// Require at least one directory separator so prose mentions like "Node.js 20" or "Vue.js"
// are not mistaken for repository file paths.
const FILE_PATH_PATTERN =
  /(?:^|[\s("'`])((?:\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|vue|svelte))(?::(\d+)(?::\d+)?)?/g;
const ERROR_LINE_PATTERN =
  /\b(error|failed|failure|exception|assertionerror|typeerror|syntaxerror|referenceerror|rangeerror|expected|received|exit code|err_|cannot find|not found|unhandled|panic|fatal)\b|not ok|!==/i;
const STACK_FRAME_PATTERN = /^\s*at\s+/;
const FILE_URL_PATTERN = /file:\/\/([^\s)'"\]]+)/g;
const TAP_LOCATION_PATTERN = /^\s*location:\s*['"]?([^'"]+)['"]?\s*$/;

export const StackFrameSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().positive().optional(),
  raw: z.string()
});
export type StackFrame = z.infer<typeof StackFrameSchema>;

export interface LogEvidence {
  errorLines: string[];
  stackFrames: StackFrame[];
  candidateFiles: string[];
  affectedTestFiles: string[];
  warnings: string[];
}

export interface EvidenceBundle {
  taskId: string;
  collectedAt: string;
  jobMetadata: Array<{
    jobId: number;
    name: string;
    conclusion?: string | null;
    htmlUrl?: string;
    failedSteps: string[];
  }>;
  logExcerpts: string[];
  errorLines: string[];
  stackFrames: StackFrame[];
  candidateFiles: string[];
  affectedTestFiles: string[];
  sourceExcerpts: Record<string, string>;
  reproduction: ReproductionLike;
  memoryMatches: string[];
  warnings: string[];
}

export interface ReproductionLike {
  attempted: boolean;
  reproduced: boolean;
  command?: string;
  exitCode?: number | null;
  outputSnippet?: string;
}

function isTestFile(filePath: string): boolean {
  return TEST_FILE_PATTERN.test(filePath);
}

function isLikelyNoisePath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  if (normalized.startsWith("node_modules/") || normalized.includes("/node_modules/")) return true;
  if (normalized.startsWith("node:") || normalized.startsWith("internal/")) return true;
  if (normalized.startsWith("dist/") || normalized.startsWith(".next/")) return true;
  const osTmpRoot = tmpdir().endsWith("/") ? tmpdir() : `${tmpdir()}/`;
  if (normalized.startsWith("/") && (normalized.startsWith("/usr/") || normalized.startsWith("/home/") || normalized.startsWith(osTmpRoot))) {
    return true;
  }
  return false;
}

export function normalizeCandidateFilePath(rawPath: string, repoRoot?: string): string | undefined {
  let trimmed = rawPath.trim().replace(/^[("'`]+/, "").replace(/[)"'`]+$/, "");
  if (trimmed.startsWith("file://")) {
    try {
      trimmed = decodeURIComponent(trimmed.slice("file://".length));
    } catch {
      trimmed = trimmed.slice("file://".length);
    }
  }
  trimmed = trimmed.replace(/:\d+(?::\d+)?$/, "");
  if (!trimmed) return undefined;

  if (trimmed.startsWith("/")) {
    if (!repoRoot) return undefined;
    let root = repoRoot;
    while (root.endsWith("/")) root = root.slice(0, -1);
    if (trimmed.startsWith(`${root}/`)) {
      trimmed = trimmed.slice(root.length + 1);
    } else {
      // CI runner checkouts look like /home/runner/work/<repo>/<repo>/...; match by repo folder name first.
      const repoName = root.split("/").pop() ?? "";
      const marker = `/${repoName}/`;
      const idx = repoName ? trimmed.lastIndexOf(marker) : -1;
      let mapped: string | undefined;
      if (idx >= 0) {
        mapped = trimmed.slice(idx + marker.length);
      } else {
        // Fall back to suffix probing: the longest trailing path that exists inside the repo root.
        const segments = trimmed.split("/").filter(Boolean);
        for (let i = 1; i < segments.length; i += 1) {
          const candidate = segments.slice(i).join("/");
          try {
            const inside = resolveInsideRoot(root, candidate);
            if (existsSync(inside)) {
              mapped = candidate;
              break;
            }
          } catch {
            // keep probing
          }
        }
      }
      if (!mapped) return undefined;
      trimmed = mapped;
    }
  }

  if (isLikelyNoisePath(trimmed)) return undefined;
  try {
    const normalized = normalizeRepoRelativePath(trimmed);
    if (isTestFile(normalized) || SOURCE_FILE_EXTENSIONS.some((ext) => normalized.endsWith(ext))) {
      return normalized;
    }
    return undefined;
  } catch (error) {
    if (error instanceof PathValidationError) return undefined;
    throw error;
  }
}

export interface ExtractLogEvidenceOptions {
  /** Repository root used to map absolute/file:// paths (e.g. CI runner checkouts) to repo-relative paths. */
  repoRoot?: string;
}

function pushFileCandidate(
  file: string,
  opts: { fileSet: Set<string>; testSet: Set<string>; stackFrames: StackFrame[]; raw: string; line?: number }
): void {
  opts.fileSet.add(file);
  if (isTestFile(file)) opts.testSet.add(file);
  if (opts.stackFrames.length < 40) {
    opts.stackFrames.push({
      file,
      ...(opts.line && Number.isFinite(opts.line) ? { line: opts.line } : {}),
      raw: opts.raw.slice(0, 300)
    });
  }
}

export function extractLogEvidence(rawLog: string, options: ExtractLogEvidenceOptions = {}): LogEvidence {
  const sanitized = redactSecrets(rawLog);
  const lines = sanitized.split(/\r?\n/);
  const errorLines: string[] = [];
  const stackFrames: StackFrame[] = [];
  const fileSet = new Set<string>();
  const testSet = new Set<string>();
  const warnings: string[] = [];
  const repoRoot = options.repoRoot;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (ERROR_LINE_PATTERN.test(line) && errorLines.length < 60) {
      errorLines.push(line.slice(0, 500));
    }

    // file:// URLs in stack traces or TAP output (Node test runner emits absolute file URLs)
    for (const match of rawLine.matchAll(FILE_URL_PATTERN)) {
      const rawUrl = match[1]!;
      const lineMatch = /^(.*):(\d+)(?::\d+)?$/.exec(rawUrl);
      const file = normalizeCandidateFilePath(`file://${rawUrl}`, repoRoot);
      if (file) {
        const lineNumber = lineMatch ? Number(lineMatch[2]) : undefined;
        pushFileCandidate(file, { fileSet, testSet, stackFrames, raw: line, ...(lineNumber ? { line: lineNumber } : {}) });
      }
    }

    // TAP location: '/abs/path/test/file.test.js:5:1'
    const locationMatch = TAP_LOCATION_PATTERN.exec(rawLine);
    if (locationMatch) {
      const rawLocation = locationMatch[1]!;
      const lineMatch = /^(.*):(\d+)(?::\d+)?$/.exec(rawLocation);
      const file = normalizeCandidateFilePath(rawLocation, repoRoot);
      if (file) {
        const lineNumber = lineMatch ? Number(lineMatch[2]) : undefined;
        pushFileCandidate(file, { fileSet, testSet, stackFrames, raw: line, ...(lineNumber ? { line: lineNumber } : {}) });
      }
    }

    const isStack = STACK_FRAME_PATTERN.test(rawLine);
    if (isStack) {
      const frameMatch = /(?:\(|\s)((?:[\w@.-]+\/)*[\w@.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt))(?::(\d+))?(?::\d+)?\)?/.exec(
        rawLine
      );
      if (frameMatch) {
        const file = normalizeCandidateFilePath(frameMatch[1]!, repoRoot);
        if (file) {
          const lineNumber = frameMatch[2] ? Number(frameMatch[2]) : undefined;
          if (stackFrames.length < 40) {
            stackFrames.push({
              file,
              ...(lineNumber && Number.isFinite(lineNumber) ? { line: lineNumber } : {}),
              raw: line.slice(0, 300)
            });
          }
          fileSet.add(file);
          if (isTestFile(file)) testSet.add(file);
        }
      }
    }

    const fileMatches = line.matchAll(FILE_PATH_PATTERN);
    for (const match of fileMatches) {
      const file = normalizeCandidateFilePath(match[1]!, repoRoot);
      if (!file) continue;
      if (isTestFile(file) || /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt)$/.test(file)) {
        fileSet.add(file);
      }
      if (isTestFile(file)) testSet.add(file);
    }
  }

  if (lines.length === 0) {
    warnings.push("Log content was empty");
  }
  if (errorLines.length === 0 && lines.length > 0) {
    warnings.push("No explicit error lines matched in log output");
  }

  return {
    errorLines,
    stackFrames,
    candidateFiles: [...fileSet].sort((a, b) => a.localeCompare(b)),
    affectedTestFiles: [...testSet].sort((a, b) => a.localeCompare(b)),
    warnings
  };
}

/**
 * Finds repo-relative source files imported by test files (e.g. `import { x } from '../src/foo.js'`),
 * so investigation can point at the source under test when a stack trace only names the test file.
 */
export function discoverImportedSourceFiles(
  repoRoot: string,
  testFiles: readonly string[]
): string[] {
  const discovered = new Set<string>();
  const importPattern = /(?:from\s+|import\s*\(\s*|require\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
  for (const testFile of testFiles) {
    let resolvedTest: string;
    try {
      resolvedTest = resolveInsideRoot(repoRoot, testFile);
    } catch {
      continue;
    }
    if (!existsSync(resolvedTest)) continue;
    let content: string;
    try {
      content = readFileSync(resolvedTest, "utf8").slice(0, 50_000);
    } catch {
      continue;
    }
    const testDir = testFile.includes("/") ? testFile.slice(0, testFile.lastIndexOf("/")) : "";
    for (const match of content.matchAll(importPattern)) {
      const specifier = match[1]!;
      const joined = normalizePosix(`${testDir ? `${testDir}/` : ""}${specifier}`);
      if (!joined) continue;
      const candidates = [joined, `${joined}.js`, `${joined}.mjs`, `${joined}.cjs`, `${joined}.ts`, `${joined}/index.js`];
      for (const candidate of candidates) {
        try {
          const inside = resolveInsideRoot(repoRoot, candidate);
          if (existsSync(inside) && statSync(inside).isFile()) {
            if (!isTestFile(candidate)) discovered.add(candidate);
            break;
          }
        } catch {
          // ignore candidates outside the repo root
        }
      }
    }
  }
  return [...discovered].sort((a, b) => a.localeCompare(b));
}

function normalizePosix(input: string): string | undefined {
  const parts: string[] = [];
  for (const part of input.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.length > 0 ? parts.join("/") : undefined;
}

export interface SourceExcerptResult {
  excerpts: Record<string, string>;
  warnings: string[];
}

export function readSourceExcerpts(
  repoRoot: string,
  candidateFiles: readonly string[],
  options: { maxBytesPerFile?: number; maxFiles?: number } = {}
): SourceExcerptResult {
  const maxBytes = options.maxBytesPerFile ?? 20_000;
  const maxFiles = options.maxFiles ?? 5;
  const excerpts: Record<string, string> = {};
  const warnings: string[] = [];
  let readCount = 0;

  for (const candidate of candidateFiles) {
    if (readCount >= maxFiles) break;
    let resolved: string;
    try {
      resolved = resolveInsideRoot(repoRoot, candidate);
    } catch {
      warnings.push(`Skipped candidate file outside repository root: ${candidate}`);
      continue;
    }
    if (!existsSync(resolved)) {
      warnings.push(`Candidate file not found in local checkout: ${candidate}`);
      continue;
    }
    const stats = statSync(resolved);
    if (!stats.isFile()) continue;
    if (stats.size > maxBytes * 4) {
      warnings.push(`Skipped large file (${stats.size} bytes): ${candidate}`);
      continue;
    }
    try {
      const content = readFileSync(resolved, "utf8");
      excerpts[candidate] = redactSecrets(content.slice(0, maxBytes));
      readCount += 1;
    } catch (error) {
      warnings.push(
        `Unable to read candidate file ${candidate}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { excerpts, warnings };
}

export function toReproductionSchema(repro: ReproductionLike): ReproductionSchemaType {
  return {
    attempted: repro.attempted,
    reproduced: repro.reproduced,
    ...(repro.command ? { command: repro.command } : {}),
    ...(repro.exitCode !== undefined ? { exitCode: repro.exitCode } : {}),
    ...(repro.outputSnippet ? { outputSnippet: repro.outputSnippet } : {})
  };
}

export function filterForbiddenCandidates(files: readonly string[]): {
  allowed: string[];
  forbidden: string[];
} {
  const allowed: string[] = [];
  const forbidden: string[] = [];
  for (const file of files) {
    if (isForbiddenRepoPath(file)) {
      forbidden.push(file);
    } else {
      allowed.push(file);
    }
  }
  return { allowed, forbidden };
}
