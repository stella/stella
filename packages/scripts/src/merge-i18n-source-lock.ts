// Three-way key-level JSON merge driver for i18n-source-lock.json files.
//
// Disjoint key additions, updates, and deletions merge deterministically in
// sorted key order. Competing edits to the same key (or malformed inputs) fail
// closed with exit code 1 so Git falls back to manual conflict resolution.
//
// Git merge driver usage (.gitattributes: `**/i18n-source-lock.json merge=i18n-source-lock`):
//   git config merge.i18n-source-lock.driver \
//     "bun packages/scripts/src/merge-i18n-source-lock.ts %O %A %B"

import { Result, TaggedError } from "better-result";
import { readFileSync, writeFileSync } from "node:fs";
import * as v from "valibot";

import { serializeSourceLock, type SourceLock } from "./i18n-check";

const SourceLockSchema = v.record(v.string(), v.string());

export class SourceLockParseError extends TaggedError("SourceLockParseError")<{
  readonly label: string;
  readonly message: string;
}> {}

export class SourceLockConflictError extends TaggedError(
  "SourceLockConflictError",
)<{
  readonly keys: readonly string[];
  readonly message: string;
}> {}

const compareCodeUnit = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};

export const parseSourceLockJson = (
  text: string,
  label: string,
): Result<SourceLock, SourceLockParseError> => {
  const parsed = Result.try({
    try: (): unknown => JSON.parse(text),
    catch: (cause) =>
      new SourceLockParseError({
        label,
        message: `${label}: invalid JSON (${cause instanceof Error ? cause.message : String(cause)})`,
      }),
  });
  if (Result.isError(parsed)) {
    return parsed;
  }
  if (Array.isArray(parsed.value)) {
    return Result.err(
      new SourceLockParseError({
        label,
        message: `${label}: expected a flat JSON object of string values`,
      }),
    );
  }
  const validated = v.safeParse(SourceLockSchema, parsed.value);
  if (!validated.success) {
    return Result.err(
      new SourceLockParseError({
        label,
        message: `${label}: expected a flat JSON object of string values`,
      }),
    );
  }
  const entries = Object.entries(validated.output).toSorted(([a], [b]) =>
    compareCodeUnit(a, b),
  );
  return Result.ok(new Map(entries));
};

export type MergeSourceLockOptions = {
  readonly base: SourceLock;
  readonly ours: SourceLock;
  readonly theirs: SourceLock;
};

/** Pure three-way merge of flat string-map i18n source locks; fails closed on same-key collisions. */
export const mergeSourceLock = ({
  base,
  ours,
  theirs,
}: MergeSourceLockOptions): Result<SourceLock, SourceLockConflictError> => {
  const allKeys = [
    ...new Set([...base.keys(), ...ours.keys(), ...theirs.keys()]),
  ].toSorted(compareCodeUnit);

  const merged = new Map<string, string>();
  const conflicts: string[] = [];

  for (const key of allKeys) {
    const baseValue = base.get(key);
    const oursValue = ours.get(key);
    const theirsValue = theirs.get(key);

    if (oursValue === theirsValue) {
      if (oursValue !== undefined) {
        merged.set(key, oursValue);
      }
      continue;
    }
    if (oursValue === baseValue) {
      if (theirsValue !== undefined) {
        merged.set(key, theirsValue);
      }
      continue;
    }
    if (theirsValue === baseValue) {
      if (oursValue !== undefined) {
        merged.set(key, oursValue);
      }
      continue;
    }
    conflicts.push(key);
  }

  if (conflicts.length > 0) {
    return Result.err(
      new SourceLockConflictError({
        keys: conflicts,
        message: `Conflicting edits to ${String(conflicts.length)} i18n source lock key(s): ${conflicts.join(", ")}`,
      }),
    );
  }

  return Result.ok(merged);
};

export type RunMergeDriverOptions = {
  readonly basePath: string;
  readonly oursPath: string;
  readonly theirsPath: string;
};

/** Runs the Git merge driver contract: writes merged output to `oursPath` on success, leaves it untouched on conflict. */
export const runMergeDriver = ({
  basePath,
  oursPath,
  theirsPath,
}: RunMergeDriverOptions): Result<
  void,
  SourceLockParseError | SourceLockConflictError
> => {
  const readStage = (filePath: string, label: string) => {
    const text = Result.try({
      try: () => readFileSync(filePath, "utf-8"),
      catch: (cause) =>
        new SourceLockParseError({
          label,
          message: `${label}: could not read ${filePath} (${cause instanceof Error ? cause.message : String(cause)})`,
        }),
    });
    if (Result.isError(text)) {
      return Result.err(text.error);
    }
    return parseSourceLockJson(text.value, label);
  };

  const base = readStage(basePath, "base");
  if (Result.isError(base)) {
    return base;
  }
  const ours = readStage(oursPath, "ours");
  if (Result.isError(ours)) {
    return ours;
  }
  const theirs = readStage(theirsPath, "theirs");
  if (Result.isError(theirs)) {
    return theirs;
  }

  const merged = mergeSourceLock({
    base: base.value,
    ours: ours.value,
    theirs: theirs.value,
  });
  if (Result.isError(merged)) {
    return merged;
  }

  const writeResult = Result.try({
    try: () => {
      writeFileSync(oursPath, serializeSourceLock(merged.value), "utf-8");
    },
    catch: (cause) =>
      new SourceLockParseError({
        label: "ours",
        message: `ours: could not write merged lock to ${oursPath} (${cause instanceof Error ? cause.message : String(cause)})`,
      }),
  });
  return writeResult;
};

if (import.meta.main) {
  const [basePath, oursPath, theirsPath] = process.argv.slice(2);
  if (!basePath || !oursPath || !theirsPath) {
    process.stderr.write(
      "Usage: bun packages/scripts/src/merge-i18n-source-lock.ts <base> <ours> <theirs>\n",
    );
    process.exit(2);
  }
  const outcome = runMergeDriver({ basePath, oursPath, theirsPath });
  if (Result.isError(outcome)) {
    process.stderr.write(`merge-i18n-source-lock: ${outcome.error.message}\n`);
    process.exit(1);
  }
}
