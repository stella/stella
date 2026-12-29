// A merge group plans its jobs against the target branch, so every entry
// repeats the jobs the entries ahead of it need. The jobs below read only the
// files of their scope: when an entry changes none of those, their result is
// the one the entry ahead has. That entry's own round must have it green
// before either merges, which holds only while the queue merges ALLGREEN
// groups. A failed or removed entry gives the ones behind it a new round.
//
// Every doubt keeps the target branch: this can drop a job, never add one.

import type { ScopeOutput } from "./ci-plan-scope";

/** The outputs planned against the entry ahead; the rest stay on the target. */
export const ENTRY_SCOPED_OUTPUTS = [
  "desktop_rust_checks_required",
  "desktop_windows_dry_run_required",
] as const satisfies readonly ScopeOutput[];

const RULES_PAGE_SIZE = 100;
const RULES_TIMEOUT_MS = 60_000;
const GIT_TIMEOUT_MS = 20_000;
const COMMIT = /^[0-9a-f]{40}$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Whether the branch's live rules merge only entries whose own round passed. */
export const requiresEveryEntryGreen = (rulesText: string) => {
  const rules = parsedJson(rulesText);
  // A full page may continue on the next one.
  if (!Array.isArray(rules) || rules.length >= RULES_PAGE_SIZE) {
    return false;
  }
  const queues = rules.filter(
    (rule: unknown) => isRecord(rule) && rule["type"] === "merge_queue",
  );
  return (
    queues.length > 0 &&
    queues.every(
      (rule: unknown) =>
        isRecord(rule) &&
        isRecord(rule["parameters"]) &&
        rule["parameters"]["grouping_strategy"] === "ALLGREEN",
    )
  );
};

export type EntryBase =
  { type: "entry"; base: string } | { type: "target"; reason: string };

export type EntryBaseOptions = {
  eventName: string;
  /** The commit of the entry ahead, from the merge group event. */
  entryBase: string;
  /** What the plan compares against today. */
  targetBase: string;
  isAncestor: (ancestor: string, descendant: string) => boolean;
  /** The branch's rules as the API returns them; undefined when unreadable. */
  readRules: () => string | undefined;
};

/** The commit the entry-scoped outputs compare against, or why not. */
export const resolveEntryBase = ({
  eventName,
  entryBase,
  targetBase,
  isAncestor,
  readRules,
}: EntryBaseOptions): EntryBase => {
  const target = (reason: string) => ({ type: "target", reason }) as const;
  if (eventName !== "merge_group") {
    return target("not a merge group");
  }
  if (!COMMIT.test(entryBase) || !COMMIT.test(targetBase)) {
    return target("the entry ahead or the target base is unknown");
  }
  if (entryBase === targetBase) {
    return target("first in line");
  }
  if (!isAncestor(targetBase, entryBase) || !isAncestor(entryBase, "HEAD")) {
    return target(`${entryBase} is not between the target base and this entry`);
  }
  const rules = readRules();
  if (rules === undefined) {
    return target("the merge queue rule is unreadable");
  }
  if (!requiresEveryEntryGreen(rules)) {
    return target("the merge queue does not clearly require ALLGREEN");
  }
  return { type: "entry", base: entryBase };
};

/** `target` with each entry-scoped output off that `entry` does not need. */
export const narrowToEntry = <Scope extends Record<ScopeOutput, string>>(
  target: Scope,
  entry: Readonly<Record<ScopeOutput, string>>,
): Scope => {
  const scope = { ...target };
  for (const output of ENTRY_SCOPED_OUTPUTS) {
    if (entry[output] === "false") {
      Object.assign(scope, { [output]: "false" });
    }
  }
  return scope;
};

export const gitIsAncestor = (ancestor: string, descendant: string) =>
  Bun.spawnSync(["git", "merge-base", "--is-ancestor", ancestor, descendant], {
    stdout: "ignore",
    stderr: "inherit",
    timeout: GIT_TIMEOUT_MS,
  }).exitCode === 0;

/** Reads the live rules through the retry wrapper; undefined on any failure. */
export const readBranchRules = (env: Record<string, string | undefined>) => {
  const repository = env["GITHUB_REPOSITORY"] ?? "";
  const branch = (env["MERGE_GROUP_BASE_REF"] ?? "").replace(
    /^refs\/heads\//u,
    "",
  );
  if (repository === "" || branch === "" || !env["GH_TOKEN"]) {
    return undefined;
  }
  const result = Bun.spawnSync(
    [
      "bash",
      env["GH_RETRY_SCRIPT"] ?? "scripts/gh-retry.sh",
      "api",
      `repos/${repository}/rules/branches/${encodeURIComponent(branch)}?per_page=${String(RULES_PAGE_SIZE)}`,
    ],
    { stdout: "pipe", stderr: "inherit", timeout: RULES_TIMEOUT_MS },
  );
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
};
