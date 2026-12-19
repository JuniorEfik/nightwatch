export interface AllowedCommandRule {
  readonly binary: string;
  readonly allowedSubcommands?: readonly string[];
  readonly forbiddenArgs?: readonly string[];
}

export const DEFAULT_COMMAND_ALLOWLIST: readonly AllowedCommandRule[] = [
  { binary: "git", allowedSubcommands: ["status", "diff", "worktree", "branch", "checkout", "add", "commit", "rev-parse", "ls-files", "push", "remote"], forbiddenArgs: ["--force", "--force-with-lease", "-f"] },
  { binary: "pnpm", allowedSubcommands: ["test", "lint", "typecheck", "build", "install"] },
  { binary: "npm", allowedSubcommands: ["test", "run"] },
  { binary: "npx", allowedSubcommands: ["vitest", "tsc", "eslint"] },
  { binary: "node" },
  { binary: "tirion" }
];

const SHELL_METACHARACTER_PATTERN = /[;&|`$<>]|\$\(|\r|\n/;

export class CommandNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandNotAllowedError";
  }
}

export function assertSafeCommand(
  binary: string,
  args: readonly string[],
  allowlist: readonly AllowedCommandRule[] = DEFAULT_COMMAND_ALLOWLIST
): void {
  if (SHELL_METACHARACTER_PATTERN.test(binary)) {
    throw new CommandNotAllowedError(`Binary contains disallowed shell characters: ${binary}`);
  }

  const basename = binary.includes("/") ? binary.slice(binary.lastIndexOf("/") + 1) : binary;
  const rule =
    allowlist.find((entry) => entry.binary === binary) ??
    allowlist.find((entry) => entry.binary === basename);
  if (!rule) {
    throw new CommandNotAllowedError(`Binary "${binary}" is not in the command allowlist`);
  }

  for (const arg of args) {
    if (arg.includes("\0")) {
      throw new CommandNotAllowedError("Command argument contains null byte");
    }
  }

  const firstArg = args[0];
  if (rule.allowedSubcommands && firstArg && !rule.allowedSubcommands.includes(firstArg)) {
    throw new CommandNotAllowedError(
      `Subcommand "${firstArg}" is not allowed for "${binary}"`
    );
  }

  if (rule.forbiddenArgs) {
    for (const arg of args) {
      for (const forbidden of rule.forbiddenArgs) {
        if (arg === forbidden) {
          throw new CommandNotAllowedError(`Argument "${arg}" is forbidden for "${binary}"`);
        }
      }
    }
  }
}
