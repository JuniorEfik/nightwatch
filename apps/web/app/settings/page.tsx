import type { Metadata } from "next";
import { getSettingsConnectionStatus } from "@/lib/queries";

export const metadata: Metadata = {
  title: "Settings — Nightwatch"
};
export const dynamic = "force-dynamic";

function badge(connected: boolean, label: string): { label: string; className: string } {
  return {
    label: connected ? "Configured" : label,
    className: connected
      ? "border-emerald-800 bg-emerald-950/40 text-emerald-400"
      : "border-amber-900 bg-amber-950/30 text-amber-300"
  };
}

export default async function SettingsPage() {
  const status = await getSettingsConnectionStatus();
  return (
    <div className="space-y-6 px-6 py-8 lg:px-10">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Settings</h1>
        <p className="text-sm text-zinc-400">
          Connection status, remediation safety policy, and scheduling configuration.
        </p>
      </header>

      <section className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
          <h2 className="text-sm font-medium text-zinc-200">Connections</h2>
          <ul className="mt-3 space-y-2 text-xs">
            {[
              ["PostgreSQL database", status.database],
              ["GitHub", status.github],
              ["SonarQube Cloud", status.sonarqube]
            ].map(([label, ok]) => {
              const b = badge(Boolean(ok), "Not configured");
              return (
                <li key={String(label)} className="flex items-center justify-between rounded border border-zinc-800/70 px-3 py-2">
                  <span className="text-zinc-300">{label}</span>
                  <span className={`rounded-full border px-2 py-0.5 text-[11px] ${b.className}`}>{b.label}</span>
                </li>
              );
            })}
          </ul>
          <dl className="mt-3 space-y-1 text-xs text-zinc-400">
            <div>GitHub owner/repo: {status.githubOwner ?? "—"}/{status.githubRepo ?? "—"}</div>
            <div>SonarQube org/project: {status.sonarOrganization ?? "—"}/{status.sonarProjectKey ?? "—"}</div>
          </dl>
        </div>

        <div className="rounded-lg border border-zinc-800 bg-[#111114] p-5">
          <h2 className="text-sm font-medium text-zinc-200">Execution configuration</h2>
          <dl className="mt-3 space-y-1.5 text-xs text-zinc-400">
            <div>Omega model provider: {status.omegaModelProvider ?? "unset"}</div>
            <div>Omega model id: {status.omegaModelId ?? "unset"}</div>
            <div>Tirion binary: {status.tirionBinary}</div>
            <div>Poll interval: {status.pollIntervalMs} ms</div>
            <div>Max remediation attempts: {status.maxRemediationAttempts}</div>
          </dl>
          <p className="mt-4 text-[11px] text-zinc-500">
            Credentials are stored only in server-side environment variables and are never exposed to the
            frontend.
          </p>
        </div>
      </section>
    </div>
  );
}
