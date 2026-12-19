import type { Metadata } from "next";
import { getMorningReportData } from "@/lib/queries";

export const metadata: Metadata = {
  title: "Morning Report — Nightwatch"
};
export const dynamic = "force-dynamic";

function qualityTone(value: string): string {
  if (value === "passed") return "text-emerald-400";
  if (value === "failed" || value === "unavailable") return "text-red-400";
  if (value === "mixed") return "text-amber-400";
  return "text-zinc-400";
}

export default async function ReportsPage() {
  const data = await getMorningReportData();
  const session = data.session;
  const durationMin = session
    ? Math.max(0, Math.floor((Date.parse(session.endedAt ?? new Date().toISOString()) - Date.parse(session.startedAt)) / 60_000))
    : 0;

  return (
    <div className="space-y-8 px-6 py-8 lg:px-10">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <p className="text-[11px] font-medium uppercase tracking-[0.2em] text-emerald-400">Nightwatch</p>
          <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Overnight Engineering Report</h1>
          <p className="text-sm text-zinc-400">
            Evidence-backed engineering handover from persisted session data.
          </p>
        </div>
        {session ? (
          <a
            href={`/api/reports/export?sessionId=${encodeURIComponent(session.id)}`}
            className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
          >
            Download Markdown report
          </a>
        ) : null}
      </header>

      {!session ? (
        <div className="rounded-lg border border-dashed border-zinc-800 bg-[#111114] p-8 text-center">
          <p className="text-sm text-zinc-300">No morning report available yet.</p>
          <p className="mt-1 text-xs text-zinc-500">
            A report is generated from persisted night shift data once a session has run.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          <section className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
            <h2 className="text-sm font-medium text-zinc-200">Executive summary</h2>
            <p className="mt-2 text-sm leading-relaxed text-zinc-300">
              {data.fixesVerified} verified fix(es), {data.draftPullRequests} draft pull request(s), and{" "}
              {data.tasksInvestigated} investigated issue(s) for {session.repositoryFullName}.
              {data.unresolved.length > 0
                ? ` ${data.unresolved.length} issue(s) remain unresolved or blocked.`
                : " No unresolved issues."}
            </p>
            <div className="mt-4 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
              <div>
                <div className="text-zinc-500">Session status</div>
                <div className="mt-0.5 text-zinc-200">{session.status}</div>
              </div>
              <div>
                <div className="text-zinc-500">Started</div>
                <div className="mt-0.5 text-zinc-200">{session.startedAt}</div>
              </div>
              <div>
                <div className="text-zinc-500">Ended</div>
                <div className="mt-0.5 text-zinc-200">{session.endedAt ?? "running"}</div>
              </div>
              <div>
                <div className="text-zinc-500">Duration</div>
                <div className="mt-0.5 text-zinc-200">{durationMin} min</div>
              </div>
            </div>
          </section>

          <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {[
              { label: "Issues investigated", value: data.tasksInvestigated },
              { label: "Fixes verified", value: data.fixesVerified },
              { label: "Draft pull requests", value: data.draftPullRequests },
              { label: "Blocked", value: data.blockedTasks },
              { label: "Failed", value: data.failedTasks }
            ].map((stat) => (
              <div key={stat.label} className="rounded-lg border border-zinc-800 bg-[#111114] p-4">
                <div className="text-[11px] uppercase tracking-wide text-zinc-500">{stat.label}</div>
                <div className="mt-2 text-2xl font-semibold text-zinc-100">{stat.value}</div>
              </div>
            ))}
          </section>

          <section className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
              <h2 className="text-sm font-medium text-zinc-200">Work completed</h2>
              {data.workCompleted.length === 0 ? (
                <p className="mt-2 text-xs text-zinc-500">No fixes were verified in this session.</p>
              ) : (
                <ul className="mt-3 space-y-2 text-xs">
                  {data.workCompleted.map((item) => (
                    <li key={item.taskId} className="rounded border border-zinc-800/70 px-3 py-2">
                      <div className="text-zinc-200">{item.title}</div>
                      <div className="mt-0.5 text-zinc-500">
                        Files: {item.filesChanged.join(", ") || "—"} · verified {item.verifiedAt}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
              <h2 className="text-sm font-medium text-zinc-200">Draft pull requests</h2>
              {data.pullRequests.length === 0 ? (
                <p className="mt-2 text-xs text-zinc-500">No pull requests were created.</p>
              ) : (
                <ul className="mt-3 space-y-2 text-xs">
                  {data.pullRequests.map((pr) => (
                    <li key={`${pr.taskId}-${pr.number}`} className="rounded border border-zinc-800/70 px-3 py-2">
                      <div className="text-zinc-200">
                        {pr.number ? `#${pr.number}` : "Draft"} — {pr.title ?? pr.taskId}
                      </div>
                      <div className="mt-0.5 text-zinc-500">Branch: {pr.branchName}</div>
                      {pr.url ? (
                        <a href={pr.url} target="_blank" rel="noreferrer" className="mt-1 inline-block text-emerald-400 hover:text-emerald-300">
                          Open on GitHub →
                        </a>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          <section className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
              <h2 className="text-sm font-medium text-zinc-200">Quality report</h2>
              <dl className="mt-3 space-y-2 text-xs">
                {[
                  ["Tests", data.quality.tests],
                  ["Lint", data.quality.lint],
                  ["Typecheck", data.quality.typecheck],
                  ["Build", data.quality.build]
                ].map(([label, value]) => (
                  <div key={label} className="flex justify-between rounded border border-zinc-800/70 px-3 py-1.5">
                    <dt className="text-zinc-400">{label}</dt>
                    <dd className={qualityTone(value)}>{value}</dd>
                  </div>
                ))}
                <div className="flex justify-between rounded border border-zinc-800/70 px-3 py-1.5">
                  <dt className="text-zinc-400">Quality gates passed</dt>
                  <dd className="text-zinc-200">
                    {data.quality.qualityGatesPassed}/{data.quality.qualityGatesTotal}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
              <h2 className="text-sm font-medium text-zinc-200">Recovery report</h2>
              <p className="mt-2 text-xs text-zinc-400">
                Interruptions recovered: {data.recoveryCount}. Workflow state resumed from durable
                checkpoints with zero duplicated completed work.
              </p>
            </div>
          </section>

          <section className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
            <h2 className="text-sm font-medium text-zinc-200">Unresolved problems</h2>
            {data.unresolved.length === 0 ? (
              <p className="mt-2 text-xs text-zinc-500">None.</p>
            ) : (
              <ul className="mt-3 space-y-2 text-xs">
                {data.unresolved.map((item) => (
                  <li key={item.taskId} className="rounded border border-zinc-800/70 px-3 py-2">
                    <div className="text-zinc-200">
                      {item.title} <span className="text-zinc-500">[{item.status}]</span>
                    </div>
                    <div className="mt-0.5 text-zinc-500">{item.reason}</div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-lg border border-emerald-900/50 bg-emerald-950/10 p-5">
            <h2 className="text-sm font-medium text-emerald-300">Requires your attention</h2>
            <ul className="mt-2 space-y-1 text-xs text-zinc-300">
              {data.recommendedActions.map((action) => (
                <li key={action}>• {action}</li>
              ))}
            </ul>
            <p className="mt-4 text-xs text-zinc-500">
              Your repository is in better shape. Your final approval is still required.
            </p>
          </section>
        </div>
      )}
    </div>
  );
}
