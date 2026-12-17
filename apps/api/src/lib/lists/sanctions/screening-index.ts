import { Result, TaggedError } from "better-result";
import type { TaggedErrorClass } from "better-result";
import { and, asc, eq, gt } from "drizzle-orm";

import { createEventLoopSlicer } from "@stll/concurrency/event-loop";
import { declareFingerprintFields } from "@stll/errors";
import { buildScreeningIndexCooperatively } from "@stll/sanctions";
import type {
  ParsedList,
  SanctionsEntry,
  SanctionsSource,
  ScreeningIndex,
} from "@stll/sanctions";
import { Temporal } from "@stll/time";

import {
  sanctionsEditionEntries,
  sanctionsEntryPayloads,
} from "@/api/db/schema";
import type { SanctionsSourceFreshness } from "@/api/lib/lists/sanctions/freshness";
import type { SanctionsReadDb } from "@/api/lib/lists/sanctions/read-db";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

// Entries are read in keyset pages so no single statement carries a whole
// list; the largest list holds tens of thousands of entries. Each page is an
// await, so a long read yields to other requests between pages. Building the
// index of a large list takes seconds of CPU, so it is built cooperatively,
// giving way to requests between entries, on a cache miss and on a refresh.
const ENTRY_PAGE_SIZE = 2000;

/**
 * How long a failed load is remembered. A stored edition that cannot be read
 * fails the same way on the next request, and re-reading a whole edition per
 * screening would put that cost on every check. The list stays unavailable in
 * the meantime, as it would be anyway.
 */
export const SANCTIONS_INDEX_FAILURE_MEMO_MS = 60_000;

export type SanctionsActiveEdition = NonNullable<
  SanctionsSourceFreshness["edition"]
>;

/** The edition could not be read in full; the caller reports the list unavailable. */
type SanctionsIndexLoadError = { code: "load-failed" };

type IndexResult = Result<ScreeningIndex, SanctionsIndexLoadError>;

type LoadStage = "read-failed" | "short-read" | "build-failed";

const SanctionsIndexLoadFailureBase: TaggedErrorClass<"SanctionsIndexLoadFailure"> =
  TaggedError("SanctionsIndexLoadFailure");

/** Why an edition's index could not be built; reported to error telemetry. */
class SanctionsIndexLoadFailure extends SanctionsIndexLoadFailureBase<{
  stage: LoadStage;
  message: string;
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["stage"]);
  }
}

type LoadEditionEntriesOptions = {
  db: SanctionsReadDb;
  edition: SanctionsActiveEdition;
  signal?: AbortSignal;
};

export const loadEditionEntries = async ({
  db,
  edition,
  signal,
}: LoadEditionEntriesOptions): Promise<SanctionsEntry[]> => {
  const entries: SanctionsEntry[] = [];
  const loadPage = async (cursor: string | null): Promise<void> => {
    if (signal?.aborted) {
      return;
    }
    const page = await db(async (tx) => {
      // Acquiring a transaction may outlive cancellation; never issue its page.
      if (signal?.aborted) {
        return [];
      }
      return await tx
        .select({
          sourceEntryId: sanctionsEditionEntries.sourceEntryId,
          payload: sanctionsEntryPayloads.payload,
        })
        .from(sanctionsEditionEntries)
        .innerJoin(
          sanctionsEntryPayloads,
          eq(
            sanctionsEditionEntries.contentHash,
            sanctionsEntryPayloads.contentHash,
          ),
        )
        .where(
          and(
            eq(sanctionsEditionEntries.editionId, edition.id),
            cursor === null
              ? undefined
              : gt(sanctionsEditionEntries.sourceEntryId, cursor),
          ),
        )
        .orderBy(asc(sanctionsEditionEntries.sourceEntryId))
        .limit(ENTRY_PAGE_SIZE);
    });
    if (signal?.aborted) {
      return;
    }
    for (const row of page) {
      entries.push(row.payload);
    }
    const last = page.at(-1);
    if (page.length === ENTRY_PAGE_SIZE && last !== undefined) {
      await loadPage(last.sourceEntryId);
    }
  };
  await loadPage(null);
  return entries;
};

type BuildSanctionsIndex = (
  lists: readonly ParsedList[],
) => ScreeningIndex | Promise<ScreeningIndex>;

type LoadIndexProps = {
  db: SanctionsReadDb;
  source: SanctionsSource;
  edition: SanctionsActiveEdition;
  build: BuildSanctionsIndex;
};

const loadIndex = async ({
  db,
  source,
  edition,
  build,
}: LoadIndexProps): Promise<
  Result<ScreeningIndex, SanctionsIndexLoadFailure>
> => {
  const loaded = await Result.tryPromise({
    try: async () => await loadEditionEntries({ db, edition }),
    catch: (cause) =>
      new SanctionsIndexLoadFailure({
        stage: "read-failed",
        message: "The edition's entries could not be read",
        cause,
      }),
  });
  if (loaded.isErr()) {
    return Result.err(loaded.error);
  }
  // A ready edition is complete by construction; a short read means the
  // stored edition is not the one that was verified, so it is not used.
  if (loaded.value.length !== edition.entryCount) {
    return Result.err(
      new SanctionsIndexLoadFailure({
        stage: "short-read",
        message: `Read ${loaded.value.length} of ${edition.entryCount} entries`,
      }),
    );
  }
  const entries = loaded.value;
  return await Result.tryPromise({
    try: async () =>
      await build([
        {
          version: {
            source,
            publishedAt: edition.publishedAt,
            fileId: edition.fileId,
          },
          entries,
        },
      ]),
    catch: (cause) =>
      new SanctionsIndexLoadFailure({
        stage: "build-failed",
        message: "The edition's index could not be built",
        cause,
      }),
  });
};

type CacheProps = {
  db: SanctionsReadDb;
  source: SanctionsSource;
  edition: SanctionsActiveEdition;
};

export type SanctionsIndexCache = {
  /**
   * The index of one source's active edition, kept once built. Never rejects:
   * a load that fails for any reason is a `load-failed` error.
   */
  get: (props: CacheProps) => Promise<IndexResult>;
  /**
   * Build the index of a newly activated edition ahead of the next screening,
   * for a source this process already screens against. A source it has not
   * screened yet stays cold, so a process that never screens holds no index.
   */
  refresh: (props: CacheProps) => Promise<void>;
};

type CreateSanctionsIndexCacheOptions = {
  /** Defaults to a build that gives way to requests; tests may count builds. */
  build?: BuildSanctionsIndex | undefined;
  failureMemoMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  /** Where a failed load is reported. List and edition ids only, never a subject. */
  reportFailure?:
    | ((
        failure: SanctionsIndexLoadFailure,
        ids: { source: SanctionsSource; editionId: string },
      ) => void)
    | undefined;
};

const INDEX_LOAD_FAILURE_SINK = failureSink({
  event: "sanctions.index_load_failed",
  expected: [],
});

const observeLoadFailure: NonNullable<
  CreateSanctionsIndexCacheOptions["reportFailure"]
> = (failure, { source, editionId }) => {
  observeFailure(failure, {
    sink: INDEX_LOAD_FAILURE_SINK,
    ctx: {
      feature: "sanctions.index_load",
      source,
      versionId: editionId,
      stage: failure.stage,
    },
  });
};

const buildGivingWay: BuildSanctionsIndex = async (lists) =>
  await buildScreeningIndexCooperatively(lists, createEventLoopSlicer());

/**
 * One screening index per source, keyed by the active edition it was built
 * from. Editions are immutable, so an index stays valid until the source
 * activates another edition; the next screening then replaces it.
 *
 * Only built indexes are kept. A screening that finds none builds one under
 * its own read and deadline, never waiting on another caller's build, so
 * concurrent first screenings of an edition each build it; the newest edition
 * asked for keeps its index. `refresh` builds a new edition before screenings
 * meet it, so that cost falls on a process's first screenings only.
 *
 * A failed load is reported and remembered for `failureMemoMs`: screenings in
 * that window answer `load-failed` without re-reading the edition, and the
 * first one after it tries again.
 */
export const createSanctionsIndexCache = ({
  build = buildGivingWay,
  failureMemoMs = SANCTIONS_INDEX_FAILURE_MEMO_MS,
  nowMs = () => Temporal.Now.instant().epochMilliseconds,
  reportFailure = observeLoadFailure,
}: CreateSanctionsIndexCacheOptions = {}): SanctionsIndexCache => {
  const bySource = new Map<
    SanctionsSource,
    { editionId: SanctionsActiveEdition["id"]; index: ScreeningIndex }
  >();
  // The edition each source's latest load asked for: an older edition's load
  // that settles after it does not replace the newer index.
  const requestedEdition = new Map<
    SanctionsSource,
    SanctionsActiveEdition["id"]
  >();
  const failedAt = new Map<
    SanctionsSource,
    { editionId: SanctionsActiveEdition["id"]; at: number }
  >();

  const start = async ({
    db,
    source,
    edition,
  }: CacheProps): Promise<IndexResult> => {
    requestedEdition.set(source, edition.id);
    const loaded = await loadIndex({ db, source, edition, build });
    if (loaded.isErr()) {
      failedAt.set(source, { editionId: edition.id, at: nowMs() });
      reportFailure(loaded.error, { source, editionId: edition.id });
      return Result.err({ code: "load-failed" });
    }
    if (failedAt.get(source)?.editionId === edition.id) {
      failedAt.delete(source);
    }
    if (requestedEdition.get(source) === edition.id) {
      bySource.set(source, { editionId: edition.id, index: loaded.value });
    }
    return Result.ok(loaded.value);
  };

  return {
    get: async (props) => {
      const { source, edition } = props;
      const cached = bySource.get(source);
      if (cached !== undefined && cached.editionId === edition.id) {
        return Result.ok(cached.index);
      }
      const failure = failedAt.get(source);
      if (
        failure !== undefined &&
        failure.editionId === edition.id &&
        nowMs() - failure.at < failureMemoMs
      ) {
        return Result.err({ code: "load-failed" });
      }
      return await start(props);
    },
    refresh: async (props) => {
      const cached = bySource.get(props.source);
      if (cached === undefined || cached.editionId === props.edition.id) {
        return;
      }
      // A failed rebuild is reported and remembered like any other; the next
      // screening answers from the memo or tries again.
      await start(props);
    },
  };
};

/** Shared by signed-in screening callers in this process. */
export const sharedSanctionsIndexCache: SanctionsIndexCache =
  createSanctionsIndexCache();
