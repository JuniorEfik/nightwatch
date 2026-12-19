import { describe, expect, it } from "vitest";
import { CommandNotAllowedError, assertSafeCommand } from "@/security/command-allowlist.js";

describe("command allowlist", () => {
  it("allows approved binaries and subcommands", () => {
    expect(() => assertSafeCommand("tirion", ["--version"])).not.toThrow();
    expect(() => assertSafeCommand("git", ["status", "--porcelain"])).not.toThrow();
    expect(() => assertSafeCommand("pnpm", ["test"])).not.toThrow();
  });

  it("rejects binaries outside the allowlist", () => {
    expect(() => assertSafeCommand("rm", ["-rf", "/"])).toThrow(CommandNotAllowedError);
    expect(() => assertSafeCommand("curl", ["http://evil.example"])).toThrow(
      CommandNotAllowedError
    );
  });

  it("rejects disallowed subcommands, forbidden flags, and shell metacharacters", () => {
    expect(() => assertSafeCommand("git", ["push", "--force", "origin", "main"])).toThrow(
      CommandNotAllowedError
    );
    expect(() => assertSafeCommand("git", ["push", "-f", "origin", "main"])).toThrow(
      CommandNotAllowedError
    );
    expect(() => assertSafeCommand("git", ["reset", "--hard"])).toThrow(CommandNotAllowedError);
    expect(() => assertSafeCommand("tirion;rm", ["--version"])).toThrow(CommandNotAllowedError);
    expect(() => assertSafeCommand("node", ["-e", "bad\0arg"])).toThrow(CommandNotAllowedError);
  });

  it("allows the guarded push/remote subcommands used by the PR service", () => {
    expect(() => assertSafeCommand("git", ["push", "-u", "origin", "nightwatch/task-1"])).not.toThrow();
    expect(() => assertSafeCommand("git", ["remote"])).not.toThrow();
  });
});
