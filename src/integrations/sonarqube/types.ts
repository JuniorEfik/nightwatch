import { z } from "zod";

export const SonarSeveritySchema = z.enum(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]);
export type SonarSeverity = z.infer<typeof SonarSeveritySchema>;

export const SonarIssueTypeSchema = z.enum(["BUG", "VULNERABILITY", "CODE_SMELL", "SECURITY_HOTSPOT"]);
export type SonarIssueType = z.infer<typeof SonarIssueTypeSchema>;

export const SonarIssueSchema = z.object({
  key: z.string().min(1),
  rule: z.string(),
  severity: SonarSeveritySchema,
  type: SonarIssueTypeSchema,
  component: z.string(),
  project: z.string(),
  message: z.string(),
  status: z.string(),
  line: z.number().int().positive().optional(),
  filePath: z.string().optional(),
  htmlUrl: z.string().url().optional(),
  creationDate: z.string().optional(),
  updateDate: z.string().optional(),
  tags: z.array(z.string()).default([])
});
export type SonarIssue = z.infer<typeof SonarIssueSchema>;

export const SonarQualityGateConditionSchema = z.object({
  status: z.string(),
  metricKey: z.string(),
  comparator: z.string().optional(),
  errorThreshold: z.string().optional(),
  actualValue: z.string().optional()
});
export type SonarQualityGateCondition = z.infer<typeof SonarQualityGateConditionSchema>;

export const SonarQualityGateResultSchema = z.object({
  status: z.enum(["OK", "ERROR", "NONE", "UNAVAILABLE"]),
  conditions: z.array(SonarQualityGateConditionSchema).default([]),
  branch: z.string().optional(),
  projectKey: z.string()
});
export type SonarQualityGateResult = z.infer<typeof SonarQualityGateResultSchema>;

export const SonarMeasuresSchema = z.object({
  projectKey: z.string(),
  measures: z.record(z.string(), z.string()),
  metrics: z.array(
    z.object({
      metric: z.string(),
      value: z.string(),
      bestValue: z.boolean().optional()
    })
  ).default([])
});
export type SonarMeasures = z.infer<typeof SonarMeasuresSchema>;

export const SonarCeStatusSchema = z.object({
  status: z.enum(["PENDING", "IN_PROGRESS", "FAILED", "SUCCESS", "NONE", "UNAVAILABLE"]),
  taskId: z.string().optional(),
  submittedAt: z.string().optional(),
  executedAt: z.string().optional(),
  errorMessage: z.string().optional()
});
export type SonarCeStatus = z.infer<typeof SonarCeStatusSchema>;

export class SonarQubeUnavailableError extends Error {
  readonly operation: string;
  readonly statusCode?: number;

  constructor(operation: string, message: string, statusCode?: number) {
    super(`SonarQube ${operation} unavailable: ${message}`);
    this.name = "SonarQubeUnavailableError";
    this.operation = operation;
    this.statusCode = statusCode;
  }
}

export class SonarQubeApiError extends Error {
  readonly operation: string;
  readonly statusCode: number;

  constructor(operation: string, message: string, statusCode: number) {
    super(`SonarQube ${operation} failed (${statusCode}): ${message}`);
    this.name = "SonarQubeApiError";
    this.operation = operation;
    this.statusCode = statusCode;
  }
}
