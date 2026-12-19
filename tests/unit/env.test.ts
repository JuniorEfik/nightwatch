import { describe, expect, it } from "vitest";
import { parseEnv } from "@/config/env.js";

describe("environment validation", () => {
  it("applies safe local defaults when optional credentials are absent", () => {
    const env = parseEnv({});
    expect(env.NODE_ENV).toBe("development");
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.DATABASE_URL).toContain("postgresql://nightwatch:nightwatch@localhost:5432/nightwatch");
    expect(env.TIRION_BIN).toBe("tirion");
    expect(env.TIRION_ACCESS_LEVEL).toBe("workspace");
    expect(env.NIGHTWATCH_POLL_INTERVAL_MS).toBe(300_000);
    expect(env.NIGHTWATCH_MAX_REMEDIATION_ATTEMPTS).toBe(2);
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("treats whitespace-only secrets as undefined", () => {
    const env = parseEnv({ GITHUB_TOKEN: "   ", SONAR_TOKEN: "" });
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.SONAR_TOKEN).toBeUndefined();
  });

  it("rejects invalid numeric bounds", () => {
    expect(() => parseEnv({ NIGHTWATCH_POLL_INTERVAL_MS: "100" })).toThrow(
      /Invalid Nightwatch environment configuration/
    );
    expect(() => parseEnv({ NIGHTWATCH_MAX_REMEDIATION_ATTEMPTS: "99" })).toThrow(
      /Invalid Nightwatch environment configuration/
    );
    expect(() => parseEnv({ TIRION_ACCESS_LEVEL: "unrestricted" })).toThrow(
      /Invalid Nightwatch environment configuration/
    );
  });
});
