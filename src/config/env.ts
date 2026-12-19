import { z } from "zod";

const optionalNonEmpty = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().optional()
);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  DATABASE_URL: z
    .string()
    .url()
    .default("postgresql://nightwatch:nightwatch@localhost:5432/nightwatch"),

  GITHUB_TOKEN: optionalNonEmpty,
  GITHUB_APP_ID: optionalNonEmpty,
  GITHUB_APP_INSTALLATION_ID: optionalNonEmpty,
  GITHUB_APP_PRIVATE_KEY: optionalNonEmpty,
  GITHUB_WEBHOOK_SECRET: optionalNonEmpty,

  GITHUB_OWNER: optionalNonEmpty,
  GITHUB_REPO: optionalNonEmpty,
  NIGHTWATCH_LOCAL_CLONE_PATH: optionalNonEmpty,

  SONAR_TOKEN: optionalNonEmpty,
  SONAR_ORGANIZATION: optionalNonEmpty,
  SONAR_PROJECT_KEY: optionalNonEmpty,
  SONAR_HOST_URL: z.string().url().default("https://sonarcloud.io"),

  OMEGA_MODEL_PROVIDER: optionalNonEmpty,
  OMEGA_MODEL_ID: optionalNonEmpty,
  ANTHROPIC_API_KEY: optionalNonEmpty,
  OPENAI_API_KEY: optionalNonEmpty,
  OPENROUTER_API_KEY: optionalNonEmpty,
  NVIDIA_API_KEY: optionalNonEmpty,

  TIRION_BIN: z.string().min(1).default("tirion"),
  TIRION_HOME: optionalNonEmpty,
  TIRION_SETTINGS_PATH: optionalNonEmpty,
  TIRION_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(3600).default(600),
  TIRION_ACCESS_LEVEL: z.enum(["manual", "workspace", "auto", "full"]).default("workspace"),

  NIGHTWATCH_DATA_DIR: z.string().min(1).default(".nightwatch"),
  NIGHTWATCH_RUNS_DIR: z.string().min(1).default("runs"),
  NIGHTWATCH_POLL_INTERVAL_MS: z.coerce.number().int().min(10_000).default(300_000),
  NIGHTWATCH_MAX_REMEDIATION_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(2),
  NIGHTWATCH_SESSION_TARGET_HOURS: z.coerce.number().positive().default(6)
});

export type NightwatchEnv = z.infer<typeof envSchema>;

export function parseEnv(source: Record<string, string | undefined> = process.env): NightwatchEnv {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid Nightwatch environment configuration: ${issueSummary}`);
  }
  return parsed.data;
}

let cachedEnv: NightwatchEnv | undefined;

export function getEnv(): NightwatchEnv {
  cachedEnv ??= parseEnv();
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = undefined;
}
