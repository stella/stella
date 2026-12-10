// Startup decides whether to keep the per-origin registry cache current before
// dispatching (spec 051 S5.3). The `tools/list` round-trip only earns its cost
// when the invoked command actually consumes the server-derived command tree.
// The hand-wired top-level routes (`auth`, `compatibility`, `tools`) and the
// global `--help`/`--version` flags run entirely from local state, so they must
// never pay a network call. The generated domain commands, the `reference`
// resource commands and every command that runs a capability (`upload`
// included) read the registry: a capability call carries the digest of the
// caller's current capability catalog.

/**
 * Top-level routes that run without any server-derived registry data. Every
 * other top-level command (the generated domain routes plus `reference`)
 * consumes the command tree and therefore benefits from a fresh cache.
 */
const LOCAL_COMMAND_ROUTES: ReadonlySet<string> = new Set([
  "auth",
  "compatibility",
  "tools",
  "update",
  "doctor",
]);

/**
 * Whether the invoked command needs the server registry (and so warrants a
 * startup cache refresh). A root invocation (help), a leading global flag
 * (`--help`, `--version`), and the local routes above all resolve to `false`
 * so purely local commands never round-trip to the server.
 */
export const commandNeedsRegistry = (argv: readonly string[]): boolean => {
  let index = 0;
  while (index < argv.length) {
    const arg = argv.at(index);
    if (arg === "--server") {
      index += 2;
    } else if (arg?.startsWith("--server=")) {
      index += 1;
    } else {
      break;
    }
  }
  const first = argv.at(index);
  if (first === undefined || first.startsWith("-")) {
    return false;
  }
  return !LOCAL_COMMAND_ROUTES.has(first);
};

/** Startup flags end at the parser's positional-argument terminator. */
export const argumentsBeforeTerminator = (
  argv: readonly string[],
): readonly string[] => {
  const terminator = argv.indexOf("--");
  return terminator === -1 ? argv : argv.slice(0, terminator);
};
