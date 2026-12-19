import type { Metadata } from "next";
import Link from "next/link";
import { getPullRequests } from "@/lib/queries";

export const metadata: Metadata = {
  title: "Pull Requests — Nightwatch"
};
export const dynamic = "force-dynamic";

export default async function PullRequestsPage() {
  const { items, error } = await getPullRequests();
  return (
    <div className="space-y-6 px-6 py-8 lg:px-10">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Pull Requests</h1>
        <p className="text-sm text-zinc-400">
          Draft pull requests prepared for human approval. Nightwatch never merges automatically.
        </p>
      </header>
      {error ? (
        <div className="rounded-lg border border-red-900/60 bg-red-950/20 px-4 py-3 text-xs text-red-300">
          Database error: {error}
        </div>
      ) : null}
      {items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-800 bg-[#111114] p-8 text-center">
          <p className="text-sm text-zinc-300">No draft pull requests prepared yet.</p>
          <p className="mt-1 text-xs text-zinc-500">
            Verified fixes produce draft pull requests here for human review.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((pr) => (
            <div key={pr.id} className="rounded-lg border border-zinc-800 bg-[#111114] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-medium text-zinc-100">
                    {pr.githubPrNumber ? `PR #${pr.githubPrNumber}` : "Pull request intent"} —{" "}
                    {pr.taskTitle ?? pr.taskId}
                  </h2>
                  <div className="mt-0.5 text-xs text-zinc-500">Branch: {pr.branchName}</div>
                </div>
                <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300">
                  {pr.status}
                </span>
              </div>
              <div className="mt-2 flex items-center gap-3 text-xs">
                {pr.githubPrUrl ? (
                  <a
                    href={pr.githubPrUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-emerald-400 hover:text-emerald-300"
                  >
                    Open on GitHub →
                  </a>
                ) : null}
                <Link
                  href={`/tasks/${encodeURIComponent(pr.taskId)}`}
                  className="text-zinc-400 hover:text-zinc-200"
                >
                  View task
                </Link>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
