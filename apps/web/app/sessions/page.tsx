import type { Metadata } from "next";
import Link from "next/link";
import { getSessions } from "@/lib/queries";

export const metadata: Metadata = {
  title: "Night Shifts — Nightwatch"
};
export const dynamic = "force-dynamic";

function statusTone(status: string): string {
  if (status === "running" || status === "recovering" || status === "completed") return "text-emerald-400";
  if (status === "failed") return "text-red-400";
  return "text-amber-400";
}

export default async function SessionsPage() {
  const { items, error } = await getSessions();
  return (
    <div className="space-y-6 px-6 py-8 lg:px-10">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Night Shifts</h1>
        <p className="text-sm text-zinc-400">
          Active and completed overnight engineering sessions with agent timelines.
        </p>
      </header>
      {error ? (
        <div className="rounded-lg border border-red-900/60 bg-red-950/20 px-4 py-3 text-xs text-red-300">
          Database error: {error}
        </div>
      ) : null}
      {items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-800 bg-[#111114] p-8 text-center">
          <p className="text-sm text-zinc-300">No night shift sessions recorded yet.</p>
          <p className="mt-1 text-xs text-zinc-500">
            Sessions appear here once a night shift starts and persists durable state.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((session) => (
            <div key={session.id} className="rounded-lg border border-zinc-800 bg-[#111114] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-medium text-zinc-100">
                    {session.repositoryFullName ?? "Repository session"}
                  </h2>
                  <div className="mt-0.5 font-mono text-[11px] text-zinc-500">{session.id}</div>
                </div>
                <span className={`text-xs font-medium ${statusTone(session.status)}`}>
                  {session.status}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                <div>
                  <div className="text-zinc-500">Started</div>
                  <div className="mt-0.5 text-zinc-300">{session.startedAt.toISOString()}</div>
                </div>
                <div>
                  <div className="text-zinc-500">Ended</div>
                  <div className="mt-0.5 text-zinc-300">{session.endedAt?.toISOString() ?? "running"}</div>
                </div>
                <div>
                  <div className="text-zinc-500">Recoveries</div>
                  <div className="mt-0.5 text-zinc-300">{session.recoveryCount}</div>
                </div>
                <div>
                  <div className="text-zinc-500">Last checkpoint</div>
                  <div className="mt-0.5 text-zinc-300">{session.lastCheckpointAt?.toISOString() ?? "—"}</div>
                </div>
              </div>
              <div className="mt-3">
                <Link
                  href={`/sessions/${session.id}`}
                  className="text-xs font-medium text-emerald-400 hover:text-emerald-300"
                >
                  View agent timeline →
                </Link>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
