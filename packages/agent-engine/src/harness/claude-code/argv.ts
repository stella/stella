/**
 * The Claude Code CLI's command line, written in one place. Every value goes
 * out attached to its flag as one argument (`--model=<id>`), so a value that
 * begins with a dash is never read as a flag of its own and an empty value
 * (`--setting-sources=`) is never skipped. `--settings` is the one flag
 * written as two arguments: older releases ignore `--settings=`. Its value is
 * always a JSON object, so it begins with `{` and cannot be read as a flag.
 */

/** Flags without a value. */
export type ClaudeSwitch =
  | "--verbose"
  | "--strict-mcp-config"
  | "--replay-user-messages"
  | "--include-partial-messages"
  | "--fork-session"
  | "--disable-slash-commands"
  | "--no-session-persistence";

/** Flags with a value, written `--flag=value`. */
export type ClaudeValuedFlag =
  | "--output-format"
  | "--input-format"
  | "--permission-prompt-tool"
  | "--setting-sources"
  | "--permission-mode"
  | "--plugin-dir"
  | "--allowedTools"
  | "--tools"
  | "--json-schema"
  | "--session-id"
  | "--resume"
  | "--resume-session-at"
  | "--model"
  | "--effort";

/** The flag whose value is written as a separate argument. */
export const CLAUDE_SETTINGS_FLAG = "--settings";

/** One flag of the CLI's command line, with its value where it takes one. */
export type ClaudeArg =
  | { flag: ClaudeSwitch }
  | { flag: ClaudeValuedFlag; value: string }
  | {
      flag: typeof CLAUDE_SETTINGS_FLAG;
      settings: Readonly<Record<string, unknown>>;
    };

/** The command line `args` stand for; the only way stella writes one. */
export const claudeArgv = (args: readonly ClaudeArg[]): string[] =>
  args.flatMap((arg) => {
    if ("settings" in arg) {
      return [arg.flag, JSON.stringify(arg.settings)];
    }
    if ("value" in arg) {
      return [`${arg.flag}=${arg.value}`];
    }
    return [arg.flag];
  });

/**
 * The value `argv` gives `flag`, read the way `claudeArgv` writes it; `null`
 * when the flag is absent. The last occurrence wins, as in the CLI.
 */
export const claudeArgValue = (
  argv: readonly string[],
  flag: ClaudeValuedFlag | typeof CLAUDE_SETTINGS_FLAG,
): string | null => {
  if (flag === CLAUDE_SETTINGS_FLAG) {
    const index = argv.lastIndexOf(flag);
    return index === -1 ? null : (argv[index + 1] ?? null);
  }
  const prefix = `${flag}=`;
  const arg = argv.findLast((candidate) => candidate.startsWith(prefix));
  return arg === undefined ? null : arg.slice(prefix.length);
};

/** Whether `argv` carries `flag`, with or without a value. */
export const hasClaudeFlag = (
  argv: readonly string[],
  flag: ClaudeSwitch | ClaudeValuedFlag | typeof CLAUDE_SETTINGS_FLAG,
): boolean =>
  flag === CLAUDE_SETTINGS_FLAG
    ? argv.includes(flag)
    : argv.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
