import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getTaskById } from "@/lib/queries";

export const metadata: Metadata = {
  title: "Task — Nightwatch"
};
export const dynamic = "force-dynamic";

export default async function TaskDetailPage({
  params
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const data = await getTaskById(decodeURIComponent(id));
  if (!data) notFound();
  const { task, verifications, pullRequest, executions, auditEvents } = data;
  const investigation = (task.investigationData ?? {}) as Record<string, unknown>;
  const evidenceList = Array.isArray(investigation.supportingEvidence)
    ? (investigation.supportingEvidence as string[])
    : [];

  return (
    <div className="space-y-6 px-6 py-8 lg:px-10">
      <div>
        <Link href="/tasks" className="text-xs text-zinc-500 hover:text-zinc-300">
          ← Back to Tasks
        </Link>
      </div>
      <header className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">{task.title}</h1>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300">
            {task.status}
          </span>
          <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300">
            {task.source}
          </span>
          <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300">
            severity: {task.severity}
          </span>
          <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300">
            risk: {task.riskLevel}
          </span>
          <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300">
            confidence: {task.confidence.toFixed(2)}
          </span>
        </div>
        <div className="font-mono text-[11px] text-zinc-500">
          {task.id} · {task.externalReference}
        </div>
      </header>

      <section className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
          <h2 className="text-sm font-medium text-zinc-200">Original failure</h2>
          <p className="mt-2 text-xs leading-relaxed text-zinc-400">
            {task.description || "No failure description recorded."}
          </p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
          <h2 className="text-sm font-medium text-zinc-200">Investigation report</h2>
          <dl className="mt-2 space-y-1.5 text-xs">
            <div>
              <dt className="text-zinc-500">Diagnosis status</dt>
              <dd className="text-zinc-300">{String(investigation.diagnosisStatus ?? "—")}</dd>
            </div>
            <div>
              <dt className="text-zinc-500">Recommended fix</dt>
              <dd className="text-zinc-300">{String(investigation.recommendedFix ?? "—")}</dd>
            </div>
            <div>
              <dt className="text-zinc-500">Affected files</dt>
              <dd className="text-zinc-300">
                {Array.isArray(investigation.affectedFiles)
                  ? (investigation.affectedFiles as string[]).join(", ") || "—"
                  : "—"}
              </dd>
            </div>
          </dl>
        </div>
      </section>

      <section className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
        <h2 className="text-sm font-medium text-zinc-200">Supporting evidence</h2>
        {evidenceList.length === 0 ? (
          <p className="mt-2 text-xs text-zinc-500">No structured evidence saved yet.</p>
        ) : (
          <ul className="mt-2 space-y-1 text-xs text-zinc-400">
            {evidenceList.slice(0, 10).map((item, index) => (
              <li key={index} className="rounded border border-zinc-800/70 px-2.5 py-1.5 font-mono">
                {item}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
          <h2 className="text-sm font-medium text-zinc-200">Verification records</h2>
          {verifications.length === 0 ? (
            <p className="mt-2 text-xs text-zinc-500">No verification records yet.</p>
          ) : (
            <ul className="mt-3 space-y-2 text-xs">
              {verifications.map((v) => (
                <li key={v.id} className="rounded border border-zinc-800/70 px-3 py-2">
                  <div className="flex justify-between text-zinc-300">
                    <span>Attempt {v.attemptNumber}</span>
                    <span className="text-zinc-500">gate: {v.qualityGateStatus}</span>
                  </div>
                  <div className="mt-1 text-zinc-500">
                    tests {v.testStatus} · lint {v.lintStatus} · typecheck {v.typecheckStatus} · build{" "}
                    {v.buildStatus} · sonar {v.sonarStatus}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
          <h2 className="text-sm font-medium text-zinc-200">Pull request status</h2>
          {pullRequest ? (
            <div className="mt-2 space-y-1 text-xs text-zinc-300">
              <div>Status: {pullRequest.status}</div>
              <div>Branch: {pullRequest.branchName}</div>
              {pullRequest.githubPrUrl ? (
                <a
                  href={pullRequest.githubPrUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-emerald-400 hover:text-emerald-300"
                >
                  PR #{pullRequest.githubPrNumber} →
                </a>
              ) : null}
            </div>
          ) : (
            <p className="mt-2 text-xs text-zinc-500">No pull request recorded for this task.</p>
          )}
        </div>
      </section>

      <section className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
        <h2 className="text-sm font-medium text-zinc-200">Execution timeline</h2>
        {executions.length === 0 && auditEvents.length === 0 ? (
          <p className="mt-2 text-xs text-zinc-500">No execution or audit events recorded yet.</p>
        ) : (
          <ul className="mt-3 space-y-1.5 text-xs">
            {executions.map((exec) => (
              <li key={exec.id} className="flex justify-between rounded border border-zinc-800/70 px-3 py-1.5 text-zinc-400">
                <span className="text-zinc-300">{exec.agentName}</span>
                <span>
                  {exec.executionStatus} · {exec.startedAt.toISOString()}
                </span>
              </li>
            ))}
            {auditEvents.map((ev) => (
              <li key={ev.id} className="flex justify-between rounded border border-zinc-800/70 px-3 py-1.5 text-zinc-400">
                <span className="text-zinc-300">{ev.eventType}</span>
                <span>
                  {ev.actor} · {ev.timestamp.toISOString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
