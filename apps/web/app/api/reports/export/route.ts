import { NextResponse } from "next/server";
import { getMorningReportData } from "@/lib/queries";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const format = url.searchParams.get("format") ?? "md";
  const data = await getMorningReportData();

  if (!data.session) {
    return NextResponse.json({ error: "No session data available for report export" }, { status: 404 });
  }

  const report = {
    session: data.session,
    summary: {
      tasksInvestigated: data.tasksInvestigated,
      fixesVerified: data.fixesVerified,
      draftPullRequests: data.draftPullRequests,
      blockedTasks: data.blockedTasks,
      failedTasks: data.failedTasks
    },
    workCompleted: data.workCompleted,
    pullRequests: data.pullRequests,
    unresolved: data.unresolved,
    quality: data.quality,
    recoveryCount: data.recoveryCount,
    recommendedActions: data.recommendedActions
  };

  if (format === "json") {
    return new NextResponse(JSON.stringify(report, null, 2), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="nightwatch-morning-report-${data.session.id}.json"`
      }
    });
  }

  const lines: string[] = [
    "# NIGHTWATCH",
    "# OVERNIGHT ENGINEERING REPORT",
    "",
    `Repository: ${data.session.repositoryFullName}`,
    `Session status: ${data.session.status}`,
    `Started: ${data.session.startedAt}`,
    `Ended: ${data.session.endedAt ?? "running"}`,
    `Recoveries: ${data.recoveryCount}`,
    "",
    "## Overnight activity",
    `- ${data.tasksInvestigated} issues investigated`,
    `- ${data.fixesVerified} fixes verified`,
    `- ${data.draftPullRequests} draft pull requests created`,
    `- ${data.blockedTasks} blocked tasks`,
    `- ${data.failedTasks} failed tasks`,
    "",
    "## Work completed",
    ...(data.workCompleted.length > 0
      ? data.workCompleted.map((w) => `- ${w.taskId}: ${w.title} (files: ${w.filesChanged.join(", ") || "—"})`)
      : ["- No verified fixes recorded."]),
    "",
    "## Draft pull requests",
    ...(data.pullRequests.length > 0
      ? data.pullRequests.map((pr) => `- #${pr.number ?? "draft"} ${pr.url ?? ""} (${pr.branchName})`)
      : ["- No pull requests created."]),
    "",
    "## Quality",
    `- Tests: ${data.quality.tests}`,
    `- Lint: ${data.quality.lint}`,
    `- Typecheck: ${data.quality.typecheck}`,
    `- Build: ${data.quality.build}`,
    `- Quality gates passed: ${data.quality.qualityGatesPassed}/${data.quality.qualityGatesTotal}`,
    "",
    "## Unresolved problems",
    ...(data.unresolved.length > 0
      ? data.unresolved.map((u) => `- [${u.status}] ${u.title}: ${u.reason}`)
      : ["- None."]),
    "",
    "## Requires your attention",
    ...data.recommendedActions.map((a) => `- ${a}`),
    "",
    "Your repository is in better shape.",
    "Your final approval is still required."
  ];

  return new NextResponse(lines.join("\n"), {
    status: 200,
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename="nightwatch-morning-report-${data.session.id}.md"`
    }
  });
}
