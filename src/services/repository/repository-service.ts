import { eq } from "drizzle-orm";
import type { Database } from "../../database/client.js";
import { repositories } from "../../database/schema/index.js";
import type { GitHubClient } from "../../integrations/github/client.js";

export interface ConnectRepositoryInput {
  githubRepositoryId: string;
  fullName: string;
  defaultBranch: string;
  installationId?: string;
  sonarProjectKey?: string;
  sonarOrganization?: string;
  localClonePath?: string;
  monitoringEnabled?: boolean;
  configuration?: Record<string, unknown>;
}

export interface RepositorySyncResult {
  id: string;
  githubRepositoryId: string;
  fullName: string;
  defaultBranch: string;
  monitoringEnabled: boolean;
  syncedAt: string;
}

export class RepositoryService {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async connectRepository(input: ConnectRepositoryInput): Promise<RepositorySyncResult> {
    const now = new Date();
    const existing = await this.db
      .select()
      .from(repositories)
      .where(eq(repositories.fullName, input.fullName))
      .limit(1);

    if (existing[0]) {
      const [updated] = await this.db
        .update(repositories)
        .set({
          githubRepositoryId: input.githubRepositoryId,
          defaultBranch: input.defaultBranch,
          installationId: input.installationId ?? existing[0].installationId,
          sonarProjectKey: input.sonarProjectKey ?? existing[0].sonarProjectKey,
          sonarOrganization: input.sonarOrganization ?? existing[0].sonarOrganization,
          localClonePath: input.localClonePath ?? existing[0].localClonePath,
          monitoringEnabled: input.monitoringEnabled ?? existing[0].monitoringEnabled,
          configuration: input.configuration ?? existing[0].configuration,
          updatedAt: now
        })
        .where(eq(repositories.id, existing[0].id))
        .returning();
      return {
        id: updated!.id,
        githubRepositoryId: updated!.githubRepositoryId,
        fullName: updated!.fullName,
        defaultBranch: updated!.defaultBranch,
        monitoringEnabled: updated!.monitoringEnabled,
        syncedAt: now.toISOString()
      };
    }

    const [inserted] = await this.db
      .insert(repositories)
      .values({
        githubRepositoryId: input.githubRepositoryId,
        fullName: input.fullName,
        defaultBranch: input.defaultBranch,
        installationId: input.installationId ?? null,
        sonarProjectKey: input.sonarProjectKey ?? null,
        sonarOrganization: input.sonarOrganization ?? null,
        localClonePath: input.localClonePath ?? null,
        monitoringEnabled: input.monitoringEnabled ?? true,
        configuration: input.configuration ?? {},
        updatedAt: now
      })
      .returning();

    return {
      id: inserted!.id,
      githubRepositoryId: inserted!.githubRepositoryId,
      fullName: inserted!.fullName,
      defaultBranch: inserted!.defaultBranch,
      monitoringEnabled: inserted!.monitoringEnabled,
      syncedAt: now.toISOString()
    };
  }

  async syncFromGitHub(
    client: GitHubClient,
    extras: Partial<ConnectRepositoryInput> = {}
  ): Promise<RepositorySyncResult> {
    const metadata = await client.getRepositoryMetadata();
    return this.connectRepository({
      githubRepositoryId: String(metadata.id),
      fullName: metadata.fullName,
      defaultBranch: metadata.defaultBranch,
      ...extras
    });
  }
}
