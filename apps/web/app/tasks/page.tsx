import type { Metadata } from "next";
import Link from "next/link";
import { getTasks } from "@/lib/queries";

export const metadata: Metadata = {
  title: "Tasks — Nightwatch"
};
export const dynamic = "force-dynamic";

function tone(status: string): string {
  if (status === "pr_created" || status === "verified") return "text-emerald-400";
  if (status === "blocked") return "text-amber-400";
  if (status === "failed" || status === "verification_failed") return "text-red-400";
  return "text-zinc-300";
}

export default async function TasksPage() {
  const { items, error } = await getTasks();
  return (
    <div className="space-y-6 px-6 py-8 lg:px-10">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Tasks</h1>
        <p className="text-sm text-zinc-400">
          Normalized CI and SonarQube engineering tasks across the 15-state lifecycle.
        </p>
      </header>
      {error ? (
        <div className="rounded-lg border border-red-900/60 bg-red-950/20 px-4 py-3 text-xs text-red-300">
          Database error: {error}
        </div>
      ) : null}
      {items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-800 bg-[#111114] p-8 text-center">
          <p className="text-sm text-zinc-300">No engineering tasks yet.</p>
          <p className="mt-1 text-xs text-zinc-500">
            Tasks appear here once Sentinel discovers CI failures or SonarQube issues.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-[#111114]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-zinc-800 text-zinc-500">
              <tr>
                <th className="px-4 py-2.5 font-medium">Task</th>
                <th className="px-4 py-2.5 font-medium">Source</th>
                <th className="px-4 py-2.5 font-medium">Severity</th>
                <th className="px-4 py-2.5 font-medium">Risk</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 font-medium">Updated</th>
              </tr>
            </thead>
            <tbody>
              {items.map((task) => (
                <tr key={task.id} className="border-b border-zinc-800/60 last:border-0">
                  <td className="px-4 py-2.5">
                    <Link
                      href={`/tasks/${encodeURIComponent(task.id)}`}
                      className="text-zinc-200 hover:text-emerald-400"
                    >
                      {task.title}
                    </Link>
                    <div className="mt-0.5 font-mono text-[10px] text-zinc-600">{task.id}</div>
                  </td>
                  <td className="px-4 py-2.5 text-zinc-400">{task.source}</td>
                  <td className="px-4 py-2.5 text-zinc-300">{task.severity}</td>
                  <td className="px-4 py-2.5 text-zinc-300">{task.riskLevel}</td>
                  <td className={`px-4 py-2.5 ${tone(task.status)}`}>{task.status}</td>
                  <td className="px-4 py-2.5 text-zinc-500">{task.updatedAt.toISOString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
