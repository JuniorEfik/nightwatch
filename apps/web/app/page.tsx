import Link from "next/link";

export default function HomePage() {
  return (
    <section className="flex min-h-screen flex-col items-center justify-center px-6 py-16 text-center">
      <div className="max-w-xl space-y-6">
        <span className="inline-flex items-center rounded-full border border-zinc-800 bg-zinc-900/60 px-3 py-1 text-xs font-medium text-zinc-400">
          WeMakeDevs NightShift 2026
        </span>
        <h1 className="text-4xl font-semibold tracking-tight text-zinc-50 sm:text-5xl">
          Your engineering team never sleeps.
        </h1>
        <p className="text-base leading-relaxed text-zinc-400">
          Nightwatch monitors your repositories overnight, investigates failing CI pipelines and
          SonarQube findings, delegates verified fixes through Tirion, and hands you evidence-backed
          draft pull requests in the morning.
        </p>
        <div className="flex items-center justify-center gap-3 pt-2">
          <Link
            href="/dashboard"
            className="rounded-md bg-emerald-500 px-4 py-2 text-sm font-medium text-zinc-950 transition-colors hover:bg-emerald-400"
          >
            Open Overview
          </Link>
          <Link
            href="/reports"
            className="rounded-md border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-200 transition-colors hover:bg-zinc-800"
          >
            Morning Report
          </Link>
        </div>
      </div>
    </section>
  );
}
