import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";

export interface GitHubAuthConfig {
  token?: string;
  appId?: string;
  installationId?: string;
  privateKey?: string;
}

export interface GitHubClientFactoryOptions {
  auth: GitHubAuthConfig;
  fetch?: typeof fetch;
  baseUrl?: string;
  userAgent?: string;
}

export class GitHubAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubAuthError";
  }
}

export function createGitHubClient(options: GitHubClientFactoryOptions): Octokit {
  const { auth, fetch, baseUrl, userAgent } = options;
  const hasAppCredentials = Boolean(auth.appId && auth.installationId && auth.privateKey);
  const hasToken = Boolean(auth.token && auth.token.trim().length > 0);

  if (!hasAppCredentials && !hasToken) {
    throw new GitHubAuthError(
      "GitHub authentication is not configured: provide GITHUB_TOKEN or GitHub App credentials (GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY)"
    );
  }

  const common = {
    userAgent: userAgent ?? "nightwatch/0.1.0",
    ...(baseUrl ? { baseUrl } : {}),
    ...(fetch ? { request: { fetch } } : {})
  };

  if (hasAppCredentials) {
    return new Octokit({
      ...common,
      authStrategy: createAppAuth,
      auth: {
        appId: auth.appId!,
        installationId: auth.installationId!,
        privateKey: auth.privateKey!.replace(/\\n/g, "\n")
      }
    });
  }

  return new Octokit({
    ...common,
    auth: auth.token!.trim()
  });
}

export function authConfigFromEnv(env: {
  GITHUB_TOKEN?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
}): GitHubAuthConfig {
  return {
    token: env.GITHUB_TOKEN,
    appId: env.GITHUB_APP_ID,
    installationId: env.GITHUB_APP_INSTALLATION_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY
  };
}
