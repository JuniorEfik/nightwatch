import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PathValidationError,
  isForbiddenRepoPath,
  normalizeRepoRelativePath,
  resolveInsideRoot
} from "@/security/path-validator.js";

describe("path validation", () => {
  it("resolves valid paths inside the root directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "nightwatch-path-"));
    const nested = path.join(root, "src");
    mkdirSync(nested);
    expect(resolveInsideRoot(root, "src")).toBe(path.resolve(nested));
  });

  it("rejects path traversal and absolute paths", () => {
    const root = mkdtempSync(path.join(tmpdir(), "nightwatch-path-"));
    expect(() => resolveInsideRoot(root, "../outside")).toThrow(PathValidationError);
    expect(() => resolveInsideRoot(root, "/etc/passwd")).toThrow(PathValidationError);
    expect(() => resolveInsideRoot(root, "a\0b")).toThrow(PathValidationError);
  });

  it("rejects symlinks that escape the root", () => {
    const root = mkdtempSync(path.join(tmpdir(), "nightwatch-path-"));
    const outside = mkdtempSync(path.join(tmpdir(), "nightwatch-outside-"));
    symlinkSync(outside, path.join(root, "escape-link"));
    expect(() => resolveInsideRoot(root, "escape-link")).toThrow(PathValidationError);
  });

  it("normalizes repo-relative paths and blocks traversal", () => {
    expect(normalizeRepoRelativePath("./src/index.ts")).toBe("src/index.ts");
    expect(() => normalizeRepoRelativePath("../../etc/passwd")).toThrow(PathValidationError);
    expect(() => normalizeRepoRelativePath("/etc/passwd")).toThrow(PathValidationError);
  });

  it("identifies default forbidden paths", () => {
    expect(isForbiddenRepoPath(".github/workflows/ci.yml")).toBe(true);
    expect(isForbiddenRepoPath(".env")).toBe(true);
    expect(isForbiddenRepoPath("sonar-project.properties")).toBe(true);
    expect(isForbiddenRepoPath("src/auth/session.ts")).toBe(true);
    expect(isForbiddenRepoPath("src/utils/math.ts")).toBe(false);
    expect(isForbiddenRepoPath("src/custom/file.ts", ["src/custom"])).toBe(true);
  });
});
