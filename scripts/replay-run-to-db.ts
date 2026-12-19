/**
 * Replays an append-only runs/<date>-night-shift.jsonl event log into the PostgreSQL tables
 * that back the Nightwatch dashboard (sessions, tasks, agent executions, verifications, PRs,
 * audit events). Idempotent: safe to re-run on the same log.
 *
 * Usage:
 *   pnpm tsx scripts/replay-run-to-db.ts runs/2026-12-18-night-shift.jsonl
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function loadDotEnv(): void {
  const envPath = resolve(process.cwd(), ".env");
  if (existsSync(envPath)) process.loadEnvFile(envPath);
}
loadDotEnv();

import { eq } from "drizzle-orm";
import { getEnv } from "../src/config/env.js";
import { createDatabase, closeDatabase } from "../src/database/client.js";
import { RepositoryService } from "../src/services/repository/repository-service.js";
import { repositories } from "../src/database/schema/index.js";
import { SessionEventProjector } from "../src/orchestration/session/session-event-projector.js";
import type { LogEventRecord } from "../src/logging/logger.js";

async function main(): Promise<void> {
  const logPath = process.argv[2];
  if (!logPath) {
    throw new Error("Usage: pnpm tsx scripts/replay-run-to-db.ts <path-to-night-shift.jsonl>");
  }
  const env = getEnv();
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  if (!owner || !repo) throw new Error("GITHUB_OWNER and GITHUB_REPO must be set");
  const repositoryFullName = `${owner}/${repo}`;

  const events: LogEventRecord[] = [];
  for (const line of readFileSync(resolve(process.cwd(), logPath), "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed) as LogEventRecord);
    } catch {
      // skip malformed lines
    }
  }
  if (events.length === 0) throw new Error(`No events found in ${logPath}`);

  const db = createDatabase(env.DATABASE_URL);
  const repoService = new RepositoryService(db);
  // Preserve the real GitHub repository id if the repository row already exists.
  const [existingRepo] = await db
    .select({ githubRepositoryId: repositories.githubRepositoryId })
    .from(repositories)
    .where(eq(repositories.fullName, repositoryFullName))
    .limit(1);
  const connected = await repoService.connectRepository({
    githubRepositoryId: existingRepo?.githubRepositoryId ?? "replay",
    fullName: repositoryFullName,
    defaultBranch: "main",
    ...(env.NIGHTWATCH_LOCAL_CLONE_PATH ? { localClonePath: resolve(env.NIGHTWATCH_LOCAL_CLONE_PATH) } : {}),
    ...(env.SONAR_PROJECT_KEY ? { sonarProjectKey: env.SONAR_PROJECT_KEY } : {}),
    ...(env.SONAR_ORGANIZATION ? { sonarOrganization: env.SONAR_ORGANIZATION } : {})
  });

  const projector = new SessionEventProjector({
    db,
    repositoryId: connected.id,
    repositoryFullName,
    defaultBranch: "main"
  });

  let projected = 0;
  for (const event of events) {
    await projector.enqueue(event, { repositoryFullName });
    projected += 1;
  }
  await projector.flush();
  await closeDatabase();
  process.stdout.write(`Replayed ${projected} event(s) from ${logPath} into PostgreSQL for ${repositoryFullName}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
