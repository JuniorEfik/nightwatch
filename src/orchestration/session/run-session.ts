import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

function loadDotEnv(): void {
  const envPath = resolve(process.cwd(), ".env");
  if (!existsSync(envPath)) return;
  process.loadEnvFile(envPath);
}
loadDotEnv();

import { getEnv } from "../../config/env.js";
import { createGitHubClient, authConfigFromEnv } from "../../integrations/github/auth.js";
import { GitHubClient } from "../../integrations/github/client.js";
import { GitHubEventPoller } from "../../integrations/github/poller.js";
import { SafeGitWorktreeManager } from "../../integrations/github/worktree.js";
import { TirionExecutor } from "../../integrations/tirion/executor.js";
import { EngineerService } from "../../integrations/tirion/engineer-service.js";
import { createSonarQubeClientFromEnv } from "../../integrations/sonarqube/client.js";
import { SonarQubeEventPoller } from "../../integrations/sonarqube/events.js";
import { createSentinelAgent } from "../../agents/sentinel/prompt.js";
import { createInvestigatorAgent } from "../../agents/investigator/prompt.js";
import { createEngineerAgent } from "../../agents/engineer/prompt.js";
import { createInspectorAgent } from "../../agents/inspector/prompt.js";
import { createMorningBriefAgent } from "../../agents/morning-brief/prompt.js";
import { FileArtifactStore } from "../artifacts.js";
import { CheckpointStore } from "../checkpoints/checkpoint-store.js";
import { JsonlLogger } from "../../logging/logger.js";
import { NightwatchMemory } from "../memory.js";
import { NightwatchScheduler } from "../scheduling/scheduler.js";
import { createNightwatchRuntime, createNightwatchModelProvider, resolveModelSpecFromEnv } from "../runtime.js";
import { FileTaskDedupeStore, PostgresTaskDedupeStore } from "../../services/task/task-store.js";
import { SentinelMonitor } from "../../services/investigation/sentinel-monitor.js";
import { InvestigationService } from "../../services/investigation/investigation-service.js";
import { InspectorService } from "../../services/verification/inspector-service.js";
import { PullRequestService } from "../../services/pr/pull-request-service.js";
import { SessionStateStore } from "./session-store.js";
import { SessionEventProjector } from "./session-event-projector.js";
import { NightShiftOrchestrator } from "./orchestrator.js";
import { createDatabase, closeDatabase } from "../../database/client.js";
import { RepositoryService } from "../../services/repository/repository-service.js";

async function main(): Promise<void> {
  const env = getEnv();
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  if (!owner || !repo) {
    throw new Error("GITHUB_OWNER and GITHUB_REPO must be set to run a night shift session");
  }
  if (!env.NIGHTWATCH_LOCAL_CLONE_PATH) {
    throw new Error("NIGHTWATCH_LOCAL_CLONE_PATH must point to a local clone of the target repository");
  }

  // Resolve every filesystem path to an absolute path so child processes (Tirion runs with
  // --cd <worktree>, git worktrees, artifact stores) never resolve relative paths against the wrong cwd.
  const dataDir = resolve(env.NIGHTWATCH_DATA_DIR);
  const runsDir = resolve(env.NIGHTWATCH_RUNS_DIR);
  const localClonePath = resolve(env.NIGHTWATCH_LOCAL_CLONE_PATH);
  mkdirSync(join(dataDir, "omega"), { recursive: true });

  const octokit = createGitHubClient({ auth: authConfigFromEnv(env) });
  const githubClient = new GitHubClient({ octokit, owner, repo });
  const metadata = await githubClient.getRepositoryMetadata();
  const sonarClient = createSonarQubeClientFromEnv(env);

  const artifacts = new FileArtifactStore(join(dataDir, "artifacts"));
  const checkpointStore = new CheckpointStore({ baseDir: join(dataDir, "omega") });
  const logger = new JsonlLogger({
    runsDir,
    mirrorToConsole: true,
    onEvent: (record) => {
      if (projector) {
        void projector.enqueue(record, { repositoryFullName: metadata.fullName });
      }
    }
  });
  const memory = new NightwatchMemory({ dataDir, repositoryFullName: metadata.fullName });

  // Register repository & session in PostgreSQL if available
  let repositoryId = `local:${metadata.fullName}`;
  let sessionId = `nw-session-${Date.now()}`;
  let db: ReturnType<typeof createDatabase> | undefined;
  let projector: SessionEventProjector | undefined;
  try {
    db = createDatabase(env.DATABASE_URL);
    const repoService = new RepositoryService(db);
    const connected = await repoService.connectRepository({
      githubRepositoryId: String(metadata.id),
      fullName: metadata.fullName,
      defaultBranch: metadata.defaultBranch,
      localClonePath,
      ...(env.SONAR_PROJECT_KEY ? { sonarProjectKey: env.SONAR_PROJECT_KEY } : {}),
      ...(env.SONAR_ORGANIZATION ? { sonarOrganization: env.SONAR_ORGANIZATION } : {})
    });
    repositoryId = connected.id;
    projector = new SessionEventProjector({
      db,
      repositoryId,
      repositoryFullName: metadata.fullName,
      defaultBranch: metadata.defaultBranch
    });
  } catch (error) {
    logger.logEvent({
      sessionId,
      agent: "orchestrator",
      eventType: "database.unavailable",
      operation: "Continuing with file-backed state; PostgreSQL unavailable",
      result: "blocked",
      error: error instanceof Error ? error.message : String(error)
    });
  }

  const dedupeStore = db && repositoryId !== `local:${metadata.fullName}`
    ? (() => {
        // session row must exist for FK insert; create via service if possible
        return new FileTaskDedupeStore(join(dataDir, "omega", "dedupe.json"));
      })()
    : new FileTaskDedupeStore(join(dataDir, "omega", "dedupe.json"));
  void PostgresTaskDedupeStore;

  const scheduler = new NightwatchScheduler({
    stateFilePath: join(dataDir, "omega", "schedule.json"),
    pollIntervalMs: env.NIGHTWATCH_POLL_INTERVAL_MS
  });
  const poller = new GitHubEventPoller({
    client: githubClient,
    dedupeStore,
    repositoryId,
    repositoryFullName: metadata.fullName,
    defaultBranch: metadata.defaultBranch
  });
  const sonarPoller =
    env.SONAR_TOKEN && env.SONAR_PROJECT_KEY
      ? new SonarQubeEventPoller({
          client: sonarClient,
          dedupeStore,
          repositoryId,
          repositoryFullName: metadata.fullName
        })
      : undefined;
  const monitor = new SentinelMonitor({
    sessionId,
    poller,
    ...(sonarPoller ? { sonarPoller } : {}),
    artifacts,
    logger
  });
  const investigationService = new InvestigationService({
    sessionId,
    artifacts,
    logger,
    githubClient,
    localRepoPath: localClonePath,
    memory,
    ...(env.SONAR_TOKEN ? {} : {})
  });

  const worktreeManager = new SafeGitWorktreeManager({ defaultBranch: metadata.defaultBranch });
  const worktreesRoot = join(dataDir, "worktrees");
  const engineerService = new EngineerService({
    sessionId,
    artifacts,
    logger,
    mainRepoPath: localClonePath,
    worktreesRoot,
    defaultBranch: metadata.defaultBranch,
    worktreeManager,
    executorFactory: (worktreePath, sessionStorePath) =>
      new TirionExecutor({
        binary: env.TIRION_BIN,
        workdir: worktreePath,
        sessionStorePath,
        timeoutSeconds: env.TIRION_TIMEOUT_SECONDS,
        accessLevel: env.TIRION_ACCESS_LEVEL,
        ...(env.TIRION_HOME ? { tirionHome: env.TIRION_HOME } : {}),
        ...(env.TIRION_SETTINGS_PATH ? { tirionSettingsPath: env.TIRION_SETTINGS_PATH } : {})
      })
  });

  const pullRequestService = new PullRequestService({
    sessionId,
    artifacts,
    logger,
    githubClient,
    worktreeManager,
    intentStorePath: join(dataDir, "omega", "pr-intents.json"),
    defaultBranch: metadata.defaultBranch,
    worktreesRoot
  });

  const modelSpec = resolveModelSpecFromEnv(env);
  const modelProvider = modelSpec ? createNightwatchModelProvider(modelSpec) : undefined;
  const runtime = modelProvider
    ? createNightwatchRuntime({ modelProvider, memory })
    : createNightwatchRuntime({
        modelProvider: {
          id: "nightwatch-noop",
          supports: ["text"],
          generate: async () => ({ content: "No LLM model configured; deterministic pipeline active." })
        } as never,
        memory
      });

  const agents = [
    createSentinelAgent(modelSpec || "echo").spec,
    createInvestigatorAgent(modelSpec || "echo").spec,
    createEngineerAgent(modelSpec || "echo").spec,
    createInspectorAgent(modelSpec || "echo").spec,
    createMorningBriefAgent(modelSpec || "echo").spec
  ];

  const sessionStateStore = new SessionStateStore(join(dataDir, "omega", "session-state.json"));
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());

  const orchestrator = new NightShiftOrchestrator({
    repositoryId,
    repositoryFullName: metadata.fullName,
    defaultBranch: metadata.defaultBranch,
    sessionId,
    mainRepoPath: localClonePath,
    worktreesRoot,
    artifacts,
    checkpointStore,
    logger,
    runtime,
    agents,
    memory,
    scheduler,
    poller,
    dedupeStore,
    monitor,
    investigationService,
    engineerService,
    inspectorServiceFactory: (worktreePath) =>
      new InspectorService({
        sessionId,
        artifacts,
        logger,
        worktreePath,
        sonarClient: env.SONAR_TOKEN ? sonarClient : undefined,
        requireSonarQube: Boolean(env.SONAR_TOKEN),
        sonarBranch: metadata.defaultBranch
      }),
    pullRequestService,
    sessionStateStore,
    maxAttempts: env.NIGHTWATCH_MAX_REMEDIATION_ATTEMPTS,
    pollIntervalMs: env.NIGHTWATCH_POLL_INTERVAL_MS,
    targetDurationMs: env.NIGHTWATCH_SESSION_TARGET_HOURS * 60 * 60 * 1000,
    signal: controller.signal,

  });

  sessionId = orchestrator.currentState.sessionId;
  const result = await orchestrator.run();
  if (projector) {
    await projector.flush();
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);

  if (db) {
    await closeDatabase();
  }
}

main().catch((error) => {
  process.stderr.write(`Nightwatch session failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
