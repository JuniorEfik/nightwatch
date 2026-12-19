import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getSessionAgents, getSessions } from "@/lib/queries";

export const metadata: Metadata = {
  title: "Night Shift — Nightwatch"
};
export const dynamic = "force-dynamic";

const AGENTS = [
  { name: "sentinel", label: "Sentinel", responsibility: "Repository monitoring and event detection" },
  { name: "investigator", label: "Investigator", responsibility: "Root-cause analysis" },
  { name: "engineer", label: "Engineer", responsibility: "Isolated code remediation via Tirion" },
  { name: "inspector", label: "Inspector", responsibility: "Independent verification" },
  { name: "morning-brief", label: "Morning Brief", responsibility: "Engineering handover report" }
] as const;

export default async function SessionDetailPage({
  params
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { items } = await getSessions();
  const session = items.find((s) => s.id === id);
  if (!session) notFound();
  const agents = await getSessionAgents(id);

  return (
    <div className="space-y-6 px-6 py-8 lg:px-10">
      <div>
        <Link href="/sessions" className="text-xs text-zinc-500 hover:text-zinc-300">
          ← Back to Night Shifts
        </Link>
      </div>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
          {session.repositoryFullName ?? "Night shift session"}
        </h1>
        <p className="text-sm text-zinc-400">
          Status: <span className="text-zinc-200">{session.status}</span> · Started{" "}
          {session.startedAt.toISOString()} · Recoveries {session.recoveryCount}
        </p>
      </header>

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {AGENTS.map((agent) => {
          const executions = agents.filter((a) => a.agentName === agent.name);
          const latest = executions[0];
          return (
            <div key={agent.name} className="rounded-lg border border-zinc-800 bg-[#111114] p-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-medium text-zinc-100">{agent.label}</h2>
                <span className="text-[11px] text-zinc-500">
                  {latest ? latest.executionStatus : "idle"}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-zinc-500">{agent.responsibility}</p>
              <div className="mt-3 text-xs text-zinc-400">
                {latest
                  ? `Last activity: ${latest.startedAt.toISOString()}`
                  : "No executions recorded for this session."}
              </div>
            </div>
          );
        })}
      </section>

      <section className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
        <h2 className="text-sm font-medium text-zinc-200">Execution log</h2>
        {agents.length === 0 ? (
          <p className="mt-2 text-xs text-zinc-500">No agent execution records yet.</p>
        ) : (
          <ul className="mt-3 space-y-2 text-xs">
            {agents.map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-zinc-800/80 px-3 py-2"
              >
                <div className="text-zinc-300">
                  <span className="font-medium">{event.agentName}</span>
                  {event.taskId ? (
                    <>
                      {" "}·{" "}
                      <Link
                        href={`/tasks/${encodeURIComponent(event.taskId)}`}
                        className="text-emerald-400 hover:text-emerald-300"
                      >
                        {event.taskId}
                      </Link>
                    </>
                  ) : null}
                </div>
                <div className="text-zinc-500">
                  {event.startedAt.toISOString()} · {event.executionStatus}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
