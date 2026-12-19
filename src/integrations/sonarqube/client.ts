import {
  SonarCeStatusSchema,
  SonarIssueSchema,
  SonarMeasuresSchema,
  SonarQualityGateConditionSchema,
  SonarQualityGateResultSchema,
  SonarQubeApiError,
  SonarQubeUnavailableError,
  SonarSeveritySchema,
  SonarIssueTypeSchema,
  type SonarCeStatus,
  type SonarIssue,
  type SonarMeasures,
  type SonarQualityGateResult
} from "./types.js";

export interface SonarQubeClientOptions {
  hostUrl?: string;
  token?: string;
  organization?: string;
  projectKey?: string;
  fetch?: typeof fetch;
  maxRetries?: number;
  baseBackoffMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ListIssuesOptions {
  severities?: string[];
  types?: ("BUG" | "VULNERABILITY" | "CODE_SMELL")[];
  pageSize?: number;
  page?: number;
  resolved?: boolean;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHost(hostUrl: string): string {
  let host = hostUrl;
  while (host.endsWith("/")) host = host.slice(0, -1);
  return host;
}

/** Include the underlying cause (e.g. ENOTFOUND/EAI_AGAIN/ECONNRESET) that fetch hides behind "fetch failed". */
function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  let causeText = "";
  if (cause instanceof Error) {
    causeText = (cause as { code?: string }).code ?? cause.message;
  } else if (typeof cause === "string") {
    causeText = cause;
  } else if (cause && typeof cause === "object" && "code" in cause) {
    causeText = String((cause as { code?: unknown }).code);
  }
  return causeText ? `${error.message} (${causeText})` : error.message;
}

function severityWeight(severity: string): number {
  switch (severity.toUpperCase()) {
    case "BLOCKER":
      return 5;
    case "CRITICAL":
      return 4;
    case "MAJOR":
      return 3;
    case "MINOR":
      return 2;
    case "INFO":
      return 1;
    default:
      return 0;
  }
}

export class SonarQubeClient {
  readonly hostUrl: string;
  readonly organization?: string;
  readonly projectKey?: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: SonarQubeClientOptions = {}) {
    this.hostUrl = normalizeHost(options.hostUrl ?? "https://sonarcloud.io");
    this.organization = options.organization;
    this.projectKey = options.projectKey;
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
    // Retry transient network/DNS failures across a ~30s window (2s, 4s, 8s, 16s) before
    // declaring SonarQube unavailable, so a brief connectivity blip does not block a task.
    this.maxRetries = options.maxRetries ?? 4;
    this.baseBackoffMs = options.baseBackoffMs ?? 2000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.sleep = options.sleep ?? defaultSleep;
  }

  private requireProjectKey(override?: string): string {
    const key = override ?? this.projectKey;
    if (!key) {
      throw new SonarQubeUnavailableError("configuration", "SONAR_PROJECT_KEY is not configured");
    }
    return key;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "nightwatch/0.1.0"
    };
    if (this.token && this.token.trim().length > 0) {
      headers.Authorization = `Bearer ${this.token.trim()}`;
    }
    return headers;
  }

  private async requestJson<T>(operation: string, path: string): Promise<T> {
    const url = `${this.hostUrl}${path}`;
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(url, {
          method: "GET",
          headers: this.buildHeaders(),
          signal: controller.signal
        });
        clearTimeout(timer);
        const text = await response.text();

        if (response.status === 401 || response.status === 403) {
          throw new SonarQubeApiError(operation, "Authentication/authorization failed", response.status);
        }
        if (response.status === 404) {
          throw new SonarQubeApiError(operation, "Resource not found", response.status);
        }
        if (!response.ok) {
          lastError = new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
          if (response.status >= 500 || response.status === 429) {
            if (attempt < this.maxRetries) {
              await this.sleep(this.baseBackoffMs * 2 ** attempt);
              continue;
            }
          }
          throw new SonarQubeApiError(operation, String(lastError instanceof Error ? lastError.message : lastError), response.status);
        }
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new SonarQubeUnavailableError(operation, "Invalid JSON response from SonarQube");
        }
      } catch (error) {
        clearTimeout(timer);
        if (error instanceof SonarQubeApiError || error instanceof SonarQubeUnavailableError) {
          throw error;
        }
        lastError = error;
        if (attempt < this.maxRetries) {
          await this.sleep(this.baseBackoffMs * 2 ** attempt);
          continue;
        }
        throw new SonarQubeUnavailableError(operation, describeNetworkError(error));
      }
    }
    throw new SonarQubeUnavailableError(
      operation,
      lastError ? describeNetworkError(lastError) : "Unknown network failure"
    );
  }

  async listOpenIssues(options: ListIssuesOptions = {}): Promise<{ issues: SonarIssue[]; total: number }> {
    const projectKey = this.requireProjectKey();
    const params = new URLSearchParams();
    params.set("componentKeys", projectKey);
    if (this.organization) params.set("organization", this.organization);
    params.set("resolved", String(options.resolved ?? false));
    params.set("ps", String(options.pageSize ?? 50));
    params.set("p", String(options.page ?? 1));
    if (options.severities?.length) params.set("severities", options.severities.join(","));
    if (options.types?.length) params.set("types", options.types.join(","));

    const raw = await this.requestJson<{
      total?: number;
      issues?: Array<Record<string, unknown>>;
      components?: Array<{ key?: string; path?: string; name?: string }>;
    }>("listOpenIssues", `/api/issues/search?${params.toString()}`);

    const componentsByKey = new Map<string, string>();
    for (const component of raw.components ?? []) {
      if (component.key && component.path) {
        componentsByKey.set(component.key, component.path);
      }
    }

    const issues: SonarIssue[] = [];
    for (const item of raw.issues ?? []) {
      const textRange = item.textRange as { startLine?: number } | undefined;
      const component = typeof item.component === "string" ? item.component : "";
      const project = typeof item.project === "string" ? item.project : projectKey;
      const line =
        typeof item.line === "number"
          ? item.line
          : typeof textRange?.startLine === "number"
            ? textRange.startLine
            : undefined;
      const filePath = componentsByKey.get(component) ?? this.deriveRelativePath(component, project);

      const severityRaw = String(item.severity ?? "MAJOR").toUpperCase();
      const severityParsed = SonarSeveritySchema.safeParse(severityRaw);
      const typeRaw = String(item.type ?? "CODE_SMELL").toUpperCase();
      const typeParsed = SonarIssueTypeSchema.safeParse(typeRaw);

      const parsed = SonarIssueSchema.parse({
        key: String(item.key ?? ""),
        rule: String(item.rule ?? ""),
        severity: severityParsed.success ? severityParsed.data : "MAJOR",
        type: typeParsed.success ? typeParsed.data : "CODE_SMELL",
        component,
        project,
        message: String(item.message ?? ""),
        status: String(item.status ?? "OPEN"),
        ...(line ? { line } : {}),
        ...(filePath ? { filePath } : {}),
        ...(typeof item.creationDate === "string" ? { creationDate: item.creationDate } : {}),
        ...(typeof item.updateDate === "string" ? { updateDate: item.updateDate } : {}),
        tags: Array.isArray(item.tags) ? item.tags.map(String) : []
      });
      issues.push(parsed);
    }

    issues.sort((a, b) => severityWeight(b.severity) - severityWeight(a.severity));
    return { issues, total: typeof raw.total === "number" ? raw.total : issues.length };
  }

  private deriveRelativePath(component: string, project: string): string | undefined {
    const prefix = `${project}:`;
    if (component.startsWith(prefix)) {
      return component.slice(prefix.length);
    }
    const colonIndex = component.indexOf(":");
    if (colonIndex >= 0) return component.slice(colonIndex + 1);
    return undefined;
  }

  async getQualityGateStatus(options: { projectKey?: string; branch?: string; pullRequest?: string } = {}): Promise<SonarQualityGateResult> {
    const projectKey = this.requireProjectKey(options.projectKey);
    const params = new URLSearchParams();
    params.set("projectKey", projectKey);
    if (options.branch) params.set("branch", options.branch);
    if (options.pullRequest) params.set("pullRequest", options.pullRequest);

    const raw = await this.requestJson<{
      projectStatus?: {
        status?: string;
        conditions?: Array<Record<string, unknown>>;
      };
    }>("getQualityGateStatus", `/api/qualitygates/project_status?${params.toString()}`);

    const statusRaw = String(raw.projectStatus?.status ?? "NONE").toUpperCase();
    const status = statusRaw === "OK" || statusRaw === "ERROR" || statusRaw === "NONE" ? statusRaw : "NONE";
    const conditions = (raw.projectStatus?.conditions ?? []).map((condition) =>
      SonarQualityGateConditionSchema.parse({
        status: String(condition.status ?? "UNKNOWN"),
        metricKey: String(condition.metricKey ?? ""),
        ...(typeof condition.comparator === "string" ? { comparator: condition.comparator } : {}),
        ...(typeof condition.errorThreshold === "string" ? { errorThreshold: condition.errorThreshold } : {}),
        ...(typeof condition.actualValue === "string" ? { actualValue: condition.actualValue } : {})
      })
    );

    return SonarQualityGateResultSchema.parse({
      status,
      conditions,
      projectKey,
      ...(options.branch ? { branch: options.branch } : {})
    });
  }

  async getComponentMeasures(options: { projectKey?: string; metricKeys?: string[] } = {}): Promise<SonarMeasures> {
    const projectKey = this.requireProjectKey(options.projectKey);
    const params = new URLSearchParams();
    params.set("component", projectKey);
    params.set("metricKeys", (options.metricKeys ?? ["bugs", "vulnerabilities", "code_smells", "coverage"]).join(","));

    const raw = await this.requestJson<{
      component?: {
        key?: string;
        measures?: Array<{ metric?: string; value?: string; bestValue?: boolean }>;
      };
    }>("getComponentMeasures", `/api/measures/component?${params.toString()}`);

    const measures: Record<string, string> = {};
    const metrics: Array<{ metric: string; value: string; bestValue?: boolean }> = [];
    for (const measure of raw.component?.measures ?? []) {
      if (!measure.metric) continue;
      const value = String(measure.value ?? "");
      measures[measure.metric] = value;
      metrics.push({
        metric: measure.metric,
        value,
        ...(measure.bestValue !== undefined ? { bestValue: measure.bestValue } : {})
      });
    }

    return SonarMeasuresSchema.parse({
      projectKey: raw.component?.key ?? projectKey,
      measures,
      metrics
    });
  }

  async getCeComponentStatus(options: { projectKey?: string } = {}): Promise<SonarCeStatus> {
    const projectKey = this.requireProjectKey(options.projectKey);
    const params = new URLSearchParams();
    params.set("component", projectKey);

    const raw = await this.requestJson<{
      current?: {
        id?: string;
        status?: string;
        submittedAt?: string;
        executedAt?: string;
        errorMessage?: string;
      };
      queue?: Array<{ id?: string; status?: string; submittedAt?: string }>;
    }>("getCeComponentStatus", `/api/ce/component?${params.toString()}`);

    const activeTask = raw.current ?? raw.queue?.[0];
    if (!activeTask) {
      return SonarCeStatusSchema.parse({ status: "NONE" });
    }
    const statusRaw = String(activeTask.status ?? "NONE").toUpperCase();
    const status =
      statusRaw === "PENDING" || statusRaw === "IN_PROGRESS" || statusRaw === "FAILED" || statusRaw === "SUCCESS"
        ? statusRaw
        : "NONE";
    return SonarCeStatusSchema.parse({
      status,
      ...(activeTask.id ? { taskId: activeTask.id } : {}),
      ...(activeTask.submittedAt ? { submittedAt: activeTask.submittedAt } : {}),
      ...("executedAt" in activeTask && typeof activeTask.executedAt === "string"
        ? { executedAt: activeTask.executedAt }
        : {}),
      ...("errorMessage" in activeTask && typeof activeTask.errorMessage === "string"
        ? { errorMessage: activeTask.errorMessage }
        : {})
    });
  }

  async waitForAnalysis(options: { projectKey?: string; timeoutMs?: number; pollIntervalMs?: number } = {}): Promise<SonarCeStatus> {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const pollIntervalMs = options.pollIntervalMs ?? 3_000;
    const deadline = Date.now() + timeoutMs;

    let status = await this.getCeComponentStatus({ ...(options.projectKey ? { projectKey: options.projectKey } : {}) });
    while (status.status === "PENDING" || status.status === "IN_PROGRESS") {
      if (Date.now() >= deadline) {
        return status;
      }
      await this.sleep(pollIntervalMs);
      status = await this.getCeComponentStatus({ ...(options.projectKey ? { projectKey: options.projectKey } : {}) });
    }
    return status;
  }
}

export function createSonarQubeClientFromEnv(env: {
  SONAR_HOST_URL?: string;
  SONAR_TOKEN?: string;
  SONAR_ORGANIZATION?: string;
  SONAR_PROJECT_KEY?: string;
}, overrides: Partial<SonarQubeClientOptions> = {}): SonarQubeClient {
  return new SonarQubeClient({
    hostUrl: env.SONAR_HOST_URL ?? "https://sonarcloud.io",
    token: env.SONAR_TOKEN,
    organization: env.SONAR_ORGANIZATION,
    projectKey: env.SONAR_PROJECT_KEY,
    ...overrides
  });
}
