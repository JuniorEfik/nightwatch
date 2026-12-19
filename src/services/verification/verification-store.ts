import { eq } from "drizzle-orm";
import type { Database } from "../../database/client.js";
import { verificationRecords } from "../../database/schema/index.js";
import type { VerificationReport } from "../../shared/domain.js";
import type {
  CheckOutcome,
  QualityGateStatus
} from "../../shared/domain.js";

function toCheckStatus(outcome: CheckOutcome): "passed" | "failed" | "skipped" | "unavailable" {
  return outcome;
}

export class VerificationRecordStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async save(taskId: string, report: VerificationReport, evidence: Record<string, unknown> = {}): Promise<string> {
    const [row] = await this.db
      .insert(verificationRecords)
      .values({
        taskId,
        attemptNumber: report.attemptNumber,
        testStatus: toCheckStatus(report.checks.test),
        lintStatus: toCheckStatus(report.checks.lint),
        typecheckStatus: toCheckStatus(report.checks.typecheck),
        buildStatus: toCheckStatus(report.checks.build),
        sonarStatus: toCheckStatus(report.checks.sonarqube),
        qualityGateStatus: report.qualityGateStatus satisfies QualityGateStatus,
        evidence: {
          ...evidence,
          accepted: report.accepted,
          diffPolicy: report.checks.diffPolicy,
          failureEvidence: report.failureEvidence,
          retryRecommended: report.retryRecommended,
          verifiedAt: report.verifiedAt
        },
        verifiedAt: new Date(report.verifiedAt)
      })
      .returning({ id: verificationRecords.id });
    return row!.id;
  }

  async listForTask(taskId: string) {
    return this.db
      .select()
      .from(verificationRecords)
      .where(eq(verificationRecords.taskId, taskId));
  }
}
