import type { Metadata } from "next";
import Link from "next/link";
import { getDashboardSummary } from "@/lib/queries";

export const metadata: Metadata = {
  title: "Overview — Nightwatch"
};
export const dynamic = "force-dynamic";

function statusTone(status: string): string {
  if (status === "running" || status === "recovering") return "text-emerald-400";
  if (status === "completed") return "text-emerald-400";
  if (status === "failed") return "text-red-400";
  if (status === "paused" || status === "stopped") return "text-amber-400";
  return "text-zinc-400";
}

export default async function DashboardPage() {
  const summary = await getDashboardSummary();
  const stats = [
    { label: "Session status", value: summary.sessionStatus, tone: statusTone(summary.sessionStatus) },
    { label: "Monitored repositories", value: String(summary.repositoryCount) },
    { label: "Tasks investigated", value: String(summary.tasksInvestigated) },
    { label: "Fixes verified", value: String(summary.fixesVerified) },
    { label: "Draft pull requests", value: String(summary.draftPullRequests) },
    { label: "Blocked tasks", value: String(summary.blockedTasks) }
  ];

  return (
    <div className="space-y-8 px-6 py-8 lg:px-10">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Overview</h1>
          <p className="text-sm text-zinc-400">
            Live operational visibility into the overnight engineering session.
          </p>
        </div>
        {summary.repositoryFullName ? (
          <div className="text-xs text-zinc-500">
            Repository: <span className="text-zinc-300">{summary.repositoryFullName}</span>
          </div>
        ) : null}
      </header>

      {!summary.dbConfigured ? (
        <div className="rounded-lg border border-amber-900/60 bg-amber-950/20 px-4 py-3 text-xs text-amber-300">
          PostgreSQL is not configured (DATABASE_URL missing). Showing empty session state until the
          database is connected.
        </div>
      ) : null}
      {summary.dbError ? (
        <div className="rounded-lg border border-red-900/60 bg-red-950/20 px-4 py-3 text-xs text-red-300">
          Unable to query the database: {summary.dbError}
        </div>
      ) : null}

      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {stats.map((stat) => (
          <div key={stat.label} className="rounded-lg border border-zinc-800 bg-[#111114] p-4">
            <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              {stat.label}
            </div>
            <div className={`mt-2 text-2xl font-semibold ${stat.tone ?? "text-zinc-100"}`}>
              {stat.value}
            </div>
          </div>
        ))}
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
          <h2 className="text-sm font-medium text-zinc-200">Agent roster</h2>
          <p className="mt-1 text-xs text-zinc-500">
            Five specialized Omega agents coordinate every night shift.
          </p>
          <ul className="mt-4 grid gap-2 text-sm text-zinc-300 sm:grid-cols-2">
            {[
              ["Sentinel", "Repo monitoring & dedupe"],
              ["Investigator", "Root-cause analysis"],
              ["Engineer", "Tirion coding remediation"],
              ["Inspector", "Tests + SonarQube verification"],
              ["Morning Brief", "Evidence-backed handover"]
            ].map(([name, role]) => (
              <li key={name} className="rounded-md border border-zinc-800 bg-zinc-900/50 px-3 py-2">
                <div className="text-zinc-100">{name}</div>
                <div className="mt-0.5 text-[11px] text-zinc-500">{role}</div>
              </li>
            ))}
          </ul>
        </div>

        <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
          <h2 className="text-sm font-medium text-zinc-200">Last checkpoint</h2>
          <p className="mt-2 text-xs text-zinc-400">
            {summary.lastCheckpointAt
              ? `Last successful checkpoint: ${summary.lastCheckpointAt}`
              : "No checkpoint recorded yet."}
          </p>
          <div className="mt-4 space-y-2">
            <h3 className="text-xs font-medium uppercase tracking-wide text-zinc-500">Recent agent activity</h3>
            {summary.recentActivity.length === 0 ? (
              <p className="text-xs text-zinc-500">No agent executions recorded yet.</p>
            ) : (
              <ul className="space-y-1.5 text-xs">
                {summary.recentActivity.map((event) => (
                  <li key={event.id} className="flex items-center justify-between gap-3 rounded border border-zinc-800/80 px-2.5 py-1.5">
                    <span className="text-zinc-300">{event.agentName}</span>
                    <span className="text-zinc-500">
                      {event.taskId ? (
                        <Link href={`/tasks/${encodeURIComponent(event.taskId)}`} className="text-zinc-400 hover:text-zinc-200">
                          {event.taskId}
                        </Link>
                      ) : null}{" "}
                      · {event.executionStatus}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
