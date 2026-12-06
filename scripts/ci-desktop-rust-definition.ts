// The desktop Rust jobs run steps from ci.yml and package.json scripts they
// call with `bun run`. A change to either file selects those jobs only when it
// changes what they run, so an unrelated script or workflow edit stays cheap.

import { TaggedError } from "better-result";
import path from "node:path";
import * as v from "valibot";

const WORKFLOW = ".github/workflows/ci.yml";
const MANIFEST = "package.json";
export const DESKTOP_RUST_DEFINITION_FILES = [WORKFLOW, MANIFEST] as const;
const SCOPE_OUTPUT = "needs.ci-plan.outputs.desktop_rust_checks_required";
const SCRIPT_CALL = /\bbun run ([\w:.-]+)/gu;

const workflowSchema = v.object({ jobs: v.record(v.string(), v.unknown()) });
const jobSchema = v.looseObject({ if: v.optional(v.unknown()) });
const manifestSchema = v.object({
  scripts: v.optional(v.record(v.string(), v.string()), {}),
});

class DesktopRustDefinitionError extends TaggedError(
  "DesktopRustDefinitionError",
)<{ message: string }> {}

type RevisionReader = (revision: string, file: string) => string;

const gitRevisionReader =
  (root: string): RevisionReader =>
  (revision, file) => {
    const result = Bun.spawnSync(["git", "show", `${revision}:${file}`], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new DesktopRustDefinitionError({
        message: `git show ${revision}:${file} exited ${String(result.exitCode)}: ${result.stderr.toString().trim()}`,
      });
    }
    return result.stdout.toString();
  };

type RunDefinition = {
  jobs: Readonly<Record<string, unknown>>;
  scripts: ReadonlyMap<string, string>;
};

/** The jobs gated on the desktop Rust scope and every script they reach. */
const runDefinition = (
  read: RevisionReader,
  revision: string,
): RunDefinition => {
  const { jobs } = v.parse(
    workflowSchema,
    Bun.YAML.parse(read(revision, WORKFLOW)),
  );
  const { scripts } = v.parse(
    manifestSchema,
    JSON.parse(read(revision, MANIFEST)),
  );
  const rustJobs = Object.fromEntries(
    Object.entries(jobs).filter(([, job]) =>
      JSON.stringify(v.parse(jobSchema, job).if ?? "").includes(SCOPE_OUTPUT),
    ),
  );
  if (Object.keys(rustJobs).length === 0) {
    throw new DesktopRustDefinitionError({
      message: `${WORKFLOW} at ${revision} has no job gated on ${SCOPE_OUTPUT}`,
    });
  }
  const reached = new Map<string, string>();
  const pending = [...JSON.stringify(rustJobs).matchAll(SCRIPT_CALL)].flatMap(
    (match) => match[1] ?? [],
  );
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const command = scripts[name];
    if (command === undefined || reached.has(name)) {
      continue;
    }
    reached.set(name, command);
    pending.push(
      ...[...command.matchAll(SCRIPT_CALL)].flatMap((match) => match[1] ?? []),
    );
  }
  return { jobs: rustJobs, scripts: reached };
};

const sameDefinition = (base: RunDefinition, head: RunDefinition) =>
  JSON.stringify(base.jobs) === JSON.stringify(head.jobs) &&
  [...base.scripts.keys(), ...head.scripts.keys()].every(
    (name) => base.scripts.get(name) === head.scripts.get(name),
  );

type DesktopRustDefinitionOptions = {
  base: string;
  head: string;
  root?: string | undefined;
  read?: RevisionReader;
};

/**
 * Whether the desktop Rust jobs' workflow definition, or a package.json
 * script they run, differs between `base` and `head`. Throws when either
 * side cannot be read, so the planner fails closed.
 */
export const desktopRustDefinitionChanged = ({
  base,
  head,
  root = path.resolve(import.meta.dirname, ".."),
  read = gitRevisionReader(root),
}: DesktopRustDefinitionOptions) => {
  if (base === "") {
    throw new DesktopRustDefinitionError({
      message: "no comparison base to compare the desktop Rust jobs against",
    });
  }
  return !sameDefinition(runDefinition(read, base), runDefinition(read, head));
};
