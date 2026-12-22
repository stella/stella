// A host-wide store of module summaries, shared by every checkout on the
// machine. A summary depends only on its module's name, its source text and
// the code that reads it, so an edit to one module leaves every other summary
// valid. Generation reads it; the drift checks (`--check`) never do.
import { Result } from "better-result";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { PARSER_VERSION } from "@stll/scripts/src/syntax-tree";
import { sha256Hex } from "@stll/sha256/bun";

import { scriptSourceHash } from "./compiler-input-stamp";
import type {
  ModuleSummary,
  ModuleSummaryStore,
} from "./feature-access-declarations";
import { removeAbandonedTemporaries } from "./generated-output-store";

const FORMAT = 1;
// One checkout needs about 5,000; the rest covers what siblings changed.
export const MAX_STORED_SUMMARIES = 10_000;
// One file per version of the reading code. Sibling checkouts on another
// version keep theirs; the least recently written go first.
export const KEEP_STORE_FILES = 4;

const namesSchema = v.array(v.string());
const nameSetSchema = v.pipe(
  namesSchema,
  v.transform((names): ReadonlySet<string> => new Set(names)),
);
const summarySchema = v.strictObject({
  dynamicImports: namesSchema,
  dependencies: v.array(
    v.strictObject({
      specifier: v.string(),
      plan: v.variant("type", [
        v.strictObject({ type: v.literal("module") }),
        v.strictObject({ type: v.literal("symbols"), names: namesSchema }),
      ]),
    }),
  ),
  exports: v.array(
    v.variant("type", [
      v.strictObject({
        type: v.literal("declaration"),
        names: nameSetSchema,
        constants: nameSetSchema,
      }),
      v.strictObject({
        type: v.literal("list"),
        // JSON has no undefined: a list without a source leaves the key out.
        source: v.optional(v.string()),
        specifiers: v.array(
          v.strictObject({ exported: v.string(), local: v.string() }),
        ),
      }),
      v.strictObject({ type: v.literal("all"), source: v.string() }),
    ]),
  ),
  namedImports: v.array(
    v.strictObject({
      local: v.string(),
      imported: v.string(),
      specifier: v.string(),
    }),
  ),
  querySymbols: nameSetSchema,
  texts: nameSetSchema,
});
const fileSchema = v.strictObject({
  digest: v.string(),
  // Serialized summaries by key, parsed only when a module asks for one.
  summaries: v.record(v.string(), v.string()),
});

const serializeSummary = (summary: ModuleSummary) =>
  JSON.stringify(summary, (_key, value: unknown) =>
    value instanceof Set ? [...value] : value,
  );

const parseSummary = (serialized: string): ModuleSummary => {
  const { exports, ...summary } = v.parse(
    summarySchema,
    JSON.parse(serialized),
  );
  return {
    ...summary,
    exports: exports.map((statement) =>
      statement.type === "list"
        ? { ...statement, source: statement.source }
        : statement,
    ),
  };
};

const summaryKey = (file: string, source: string) =>
  sha256Hex(JSON.stringify([file, source]));

const digestOf = (summaries: Record<string, string>) =>
  sha256Hex(JSON.stringify(summaries));

/** Everything besides a module's name and text that decides its summary. */
export const moduleSummaryContext = (
  reader = path.join(import.meta.dir, "feature-access-declarations.ts"),
) =>
  sha256Hex(
    JSON.stringify({
      format: FORMAT,
      bun: Bun.version,
      parser: PARSER_VERSION,
      platform: [process.platform, process.arch],
      reader: scriptSourceHash(reader),
      store: scriptSourceHash(import.meta.path),
    }),
  );

const readSummaries = (file: string): Record<string, string> => {
  // A missing, torn or altered file only means every summary is read anew.
  const read = Result.try(() =>
    v.parse(fileSchema, JSON.parse(readFileSync(file, "utf-8"))),
  );
  return read.isOk() && digestOf(read.value.summaries) === read.value.digest
    ? read.value.summaries
    : {};
};

const pruneStoreFiles = (directory: string) => {
  // Another run's temporary file is neither a store file nor stale.
  const files = readdirSync(directory)
    .filter((name) => !name.startsWith("."))
    .map((name) => {
      const file = path.join(directory, name);
      const written = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      return { file, written };
    })
    .toSorted((left, right) => right.written - left.written);
  for (const { file } of files.slice(KEEP_STORE_FILES)) {
    rmSync(file, { force: true });
  }
  removeAbandonedTemporaries(directory);
};

/**
 * Opens the store for one generation. `save` writes a new file only when a
 * module had no stored summary, and renames it into place, so a reader sees
 * the previous file or the new one. Of two concurrent saves the later wins;
 * what the other added is computed again when next needed.
 */
export const openModuleSummaryStore = ({
  directory,
  context = moduleSummaryContext(),
}: {
  directory: string;
  context?: string;
}): ModuleSummaryStore & { save: () => void } => {
  const file = path.join(directory, `${context}.json`);
  const stored = new Map(Object.entries(readSummaries(file)));
  const used = new Map<string, string>();
  let added = false;
  return {
    read: (name, source) => {
      const key = summaryKey(name, source);
      const serialized = stored.get(key);
      if (serialized === undefined) {
        return undefined;
      }
      used.set(key, serialized);
      return parseSummary(serialized);
    },
    write: (name, source, summary) => {
      used.set(summaryKey(name, source), serializeSummary(summary));
      added = true;
    },
    save: () => {
      if (!added) {
        return;
      }
      // This run's modules first, then what other checkouts stored.
      const summaries = Object.fromEntries(
        [...new Map([...used, ...stored])].slice(0, MAX_STORED_SUMMARIES),
      );
      mkdirSync(directory, { recursive: true });
      const temporary = path.join(directory, `.${context}.${process.pid}.tmp`);
      try {
        writeFileSync(
          temporary,
          JSON.stringify({ digest: digestOf(summaries), summaries }),
        );
        renameSync(temporary, file);
      } finally {
        rmSync(temporary, { force: true });
      }
      pruneStoreFiles(directory);
    },
  };
};
