/**
 * The online indexes that wait for their reader. An online index is built
 * after the rollout that ships it, and no release may read it until a
 * promoted release carries its entry, so its reader can only land with the
 * change that finalizes the entry. Until then the index is listed here, by
 * name, and `checkIndexReaders` asks it for no query plan.
 *
 * The list excuses nothing else. A listed index is non-unique, its entry is
 * pending and no committed plan scans it; an index the base already held to
 * the rule, by a plan or by the ledger, is never listed; and an index that
 * `AWAITING_READER_RELEASES` promoted releases have shipped without a reader
 * fails. Every comparison goes by index name, so the entry file that declares
 * it may be renamed.
 */
import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import {
  type BaseIndexLedger,
  INDEX_LEDGER_FILE,
  type IndexLedger,
  PLAN_CONTRACTS_FILE,
  type ReaderIndex,
  readRepoFileAt,
} from "./check-migration-safety";
import {
  ENTRY_REGISTRY_FILE,
  indexesBuiltBy,
  parseEntryRegistry,
} from "./online-migration-entry-registry";
import { selectPromotedRelease } from "./promoted-release-policy";

export const AWAITING_READER_FILE =
  "scripts/migration-index-awaiting-reader.json";

/** How many promoted releases may ship an index before its reader lands. */
export const AWAITING_READER_RELEASES = 5;

const awaitingReaderSchema = v.array(v.pipe(v.string(), v.minLength(1)));

/** The list as a commit holds it: index names, sorted, without repeats. */
export const parseAwaitingReader = (
  value: unknown,
  label: string,
): string[] => {
  const parsed = v.safeParse(awaitingReaderSchema, value);
  if (!parsed.success) {
    return panic(`${label} must be a list of index names`);
  }
  const canonical = [...new Set(parsed.output)].toSorted();
  return canonical.length === parsed.output.length &&
    canonical.every((name, at) => name === parsed.output[at])
    ? canonical
    : panic(`${label} must list each index once, in order`);
};

export type AwaitingReaderBase = {
  awaitingReader: readonly string[];
  /** The indexes the base's entry registry builds; null before it existed. */
  onlineIndexes: ReadonlySet<string> | null;
  scannedIndexes: ReadonlySet<string>;
  ledger: BaseIndexLedger | null;
};

export type AwaitingReaderInput = {
  awaitingReader: readonly string[];
  /** The online indexes on high-volume tables. */
  indexes: readonly ReaderIndex[];
  scannedIndexes: ReadonlySet<string>;
  ledger: IndexLedger;
  /** What the merge base held; null when the run compares with no base. */
  base: AwaitingReaderBase | null;
  /** The list at the newest promoted releases, newest first. */
  releases: readonly { ref: string; awaitingReader: readonly string[] }[];
};

const misplacedReason = (
  name: string,
  { indexes, scannedIndexes, ledger }: AwaitingReaderInput,
): string | null => {
  const index = indexes.find((candidate) => candidate.name === name);
  if (index === undefined) {
    return "no online index on a high-volume table has that name";
  }
  if (index.isUnique) {
    return "a unique index needs no reader";
  }
  if (index.pending !== true) {
    return "its entry is not pending";
  }
  if (scannedIndexes.has(name)) {
    return "a query-plan contract scans it";
  }
  return ledger.unproven.includes(name)
    ? `${INDEX_LEDGER_FILE} lists it`
    : null;
};

export const checkAwaitingReader = (input: AwaitingReaderInput): string[] => {
  const { awaitingReader, base, releases } = input;
  const problems: string[] = [];
  for (const name of awaitingReader) {
    const misplaced = misplacedReason(name, input);
    if (misplaced !== null) {
      problems.push(
        `${AWAITING_READER_FILE} lists ${name}, but ${misplaced}: remove the entry.`,
      );
      continue;
    }
    if (
      base !== null &&
      !base.awaitingReader.includes(name) &&
      // An index the base builds without listing it is held to its reader.
      (base.onlineIndexes?.has(name) === true ||
        base.scannedIndexes.has(name) ||
        base.ledger?.unproven?.includes(name) === true ||
        // Built by a schema migration there, by an online entry here.
        base.ledger?.schemaUnproven?.includes(name) === true)
    ) {
      problems.push(
        `${AWAITING_READER_FILE} gained ${name}, which the base already held to a reader: keep its query plan in ${PLAN_CONTRACTS_FILE} or its entry in ${INDEX_LEDGER_FILE}.`,
      );
    }
    const shippedIn = releases.filter((release) =>
      release.awaitingReader.includes(name),
    );
    const first = shippedIn.at(-1);
    if (first !== undefined && shippedIn.length >= AWAITING_READER_RELEASES) {
      problems.push(
        `${name} waits for its reader since ${first.ref}, and ${shippedIn.length} promoted releases shipped it without one: finalize its entry with the query that scans it and its plan in ${PLAN_CONTRACTS_FILE}, or drop the index.`,
      );
    }
  }
  return problems;
};

const contractsSchema = v.record(
  v.string(),
  v.object({
    // A scan that reads no index names none, or null.
    scans: v.array(v.object({ index: v.nullish(v.string()) })),
  }),
);

/** The indexes the committed plans of a contracts file scan. */
export const scannedIndexesOf = (contracts: unknown): ReadonlySet<string> =>
  new Set(
    Object.values(v.parse(contractsSchema, contracts)).flatMap(({ scans }) =>
      scans.flatMap(({ index }) => (typeof index === "string" ? [index] : [])),
    ),
  );

/** A commit from before the list existed excused no index. */
export const readAwaitingReaderAt = (commit: string): string[] => {
  const text = readRepoFileAt(commit, AWAITING_READER_FILE);
  return text === null
    ? []
    : parseAwaitingReader(
        JSON.parse(text),
        path.posix.join(commit, AWAITING_READER_FILE),
      );
};

/** The names a commit's entry registry builds, or null before it existed. */
export const readOnlineIndexesAt = (
  commit: string,
): ReadonlySet<string> | null => {
  const text = readRepoFileAt(commit, ENTRY_REGISTRY_FILE);
  return text === null
    ? null
    : new Set(
        parseEntryRegistry(
          text,
          path.posix.join(commit, ENTRY_REGISTRY_FILE),
        ).flatMap((entry) => indexesBuiltBy(entry).map(({ name }) => name)),
      );
};

type ReleasesAwaitingReaderOptions = {
  /** The release publication manifest. */
  manifest: unknown;
  /** The list as a release's tag holds it. */
  readAt: (release: string) => readonly string[];
};

/** The list at the newest promoted releases, newest first. */
export const releasesAwaitingReader = ({
  manifest,
  readAt,
}: ReleasesAwaitingReaderOptions): AwaitingReaderInput["releases"] => {
  const selected = selectPromotedRelease(manifest);
  if (selected.status !== "resolved") {
    return panic(selected.message);
  }
  return selected.promotions
    .slice(0, AWAITING_READER_RELEASES)
    .map(({ ref }) => ({ ref, awaitingReader: readAt(ref) }));
};

export const readScannedIndexesAt = (commit: string): ReadonlySet<string> => {
  const text = readRepoFileAt(commit, PLAN_CONTRACTS_FILE);
  return text === null ? new Set() : scannedIndexesOf(JSON.parse(text));
};
