import type { Metadata } from "next";
import { getRepositories } from "@/lib/queries";

export const metadata: Metadata = {
  title: "Repositories — Nightwatch"
};
export const dynamic = "force-dynamic";

export default async function RepositoriesPage() {
  const { items, error } = await getRepositories();
  return (
    <div className="space-y-6 px-6 py-8 lg:px-10">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Repositories</h1>
        <p className="text-sm text-zinc-400">
          Connected GitHub repositories and SonarQube Cloud projects.
        </p>
      </header>
      {error ? (
        <div className="rounded-lg border border-red-900/60 bg-red-950/20 px-4 py-3 text-xs text-red-300">
          Database error: {error}
        </div>
      ) : null}
      {items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-800 bg-[#111114] p-8 text-center">
          <p className="text-sm text-zinc-300">No repositories connected yet.</p>
          <p className="mt-1 text-xs text-zinc-500">
            Use the repository service to connect a GitHub repository and configure its SonarQube project.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((repo) => (
            <div key={repo.id} className="rounded-lg border border-zinc-800 bg-[#111114] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-medium text-zinc-100">{repo.fullName}</h2>
                  <div className="mt-0.5 text-xs text-zinc-500">
                    Default branch: {repo.defaultBranch}
                  </div>
                </div>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[11px] ${
                    repo.monitoringEnabled
                      ? "border-emerald-800 bg-emerald-950/40 text-emerald-400"
                      : "border-zinc-700 bg-zinc-900 text-zinc-400"
                  }`}
                >
                  {repo.monitoringEnabled ? "Monitoring enabled" : "Paused"}
                </span>
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                <div>
                  <dt className="text-zinc-500">GitHub ID</dt>
                  <dd className="mt-0.5 text-zinc-300">{repo.githubRepositoryId}</dd>
                </div>
                <div>
                  <dt className="text-zinc-500">SonarQube project</dt>
                  <dd className="mt-0.5 text-zinc-300">{repo.sonarProjectKey ?? "—"}</dd>
                </div>
                <div>
                  <dt className="text-zinc-500">SonarQube org</dt>
                  <dd className="mt-0.5 text-zinc-300">{repo.sonarOrganization ?? "—"}</dd>
                </div>
                <div>
                  <dt className="text-zinc-500">Last updated</dt>
                  <dd className="mt-0.5 text-zinc-300">{repo.updatedAt.toISOString()}</dd>
                </div>
              </dl>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
