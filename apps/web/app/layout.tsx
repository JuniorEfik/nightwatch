import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "Nightwatch — Your engineering team never sleeps",
  description: "Autonomous overnight engineering team powered by Future AGI Omega, Sonar Tirion, and SonarQube Cloud."
};

const NAV_ITEMS = [
  { href: "/dashboard", label: "Overview" },
  { href: "/repositories", label: "Repositories" },
  { href: "/sessions", label: "Night Shifts" },
  { href: "/tasks", label: "Tasks" },
  { href: "/pull-requests", label: "Pull Requests" },
  { href: "/reports", label: "Reports" },
  { href: "/settings", label: "Settings" }
] as const;

export default function RootLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-[#09090b] text-zinc-100 antialiased">
        <div className="mx-auto flex min-h-screen w-full max-w-[1440px]">
          <aside className="hidden w-60 shrink-0 flex-col border-r border-zinc-800 bg-[#0c0c0f] px-4 py-5 md:flex">
            <Link href="/" className="mb-8 flex items-center gap-2.5 px-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-md border border-zinc-700 bg-zinc-900 text-xs font-semibold tracking-tight text-emerald-400">
                N
              </span>
              <div className="leading-tight">
                <div className="text-sm font-semibold tracking-tight text-zinc-100">Nightwatch</div>
                <div className="text-[11px] text-zinc-500">Overnight engineering</div>
              </div>
            </Link>
            <nav className="flex flex-1 flex-col gap-1" aria-label="Main navigation">
              {NAV_ITEMS.map((item) => (
                <Link
                  key={item.href}
                  href={item.href}
                  className="rounded-md px-2.5 py-1.5 text-sm text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-zinc-100"
                >
                  {item.label}
                </Link>
              ))}
            </nav>
            <div className="mt-4 border-t border-zinc-800/80 px-2 pt-3 text-[11px] text-zinc-500">
              Omega + Tirion + SonarQube
            </div>
          </aside>
          <main className="min-w-0 flex-1">{children}</main>
        </div>
      </body>
    </html>
  );
}
