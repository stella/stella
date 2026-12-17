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
import { detached } from "@/api/lib/analytics/capture";
import { runInProcessScope } from "@/api/lib/async-context/context-stores";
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
 * fails the same way on the next build, and re-reading a whole edition per
 * screening would put that cost on every check. Screenings meanwhile use the
 * last built index, or answer the list unavailable when there is none.
 */
export const SANCTIONS_INDEX_FAILURE_MEMO_MS = 60_000;

export type SanctionsActiveEdition = NonNullable<
  SanctionsSourceFreshness["edition"]
>;

/**
 * No index to screen: the source's first build is running (`warming`), or its
 * edition could not be read in full (`load-failed`). The caller reports the
 * list unavailable for that reason.
 */
type SanctionsIndexLookupError = { code: "warming" | "load-failed" };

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

type LoadIndexProps = Pick<CacheProps, "db" | "source" | "edition"> & {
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
  /** When the source last confirmed `edition` current at its publisher. */
  verifiedAt: string;
};

/** The edition an index was built from, as a screening reports it. */
export type SanctionsIndexedEdition = {
  editionId: SanctionsActiveEdition["id"];
  publishedAt: string;
  verifiedAt: string;
};

type IndexLookup = Result<
  { index: ScreeningIndex; edition: SanctionsIndexedEdition },
  SanctionsIndexLookupError
>;

export type SanctionsIndexCache = {
  /**
   * The source's last built index, never a wait. When it predates `edition`,
   * or no index is built yet, this starts the process's build of `edition`;
   * the answer names the edition the index was built from. With nothing
   * built, a source answers `warming` while its build runs and `load-failed`
   * while a failed load is remembered.
   */
  get: (props: CacheProps) => IndexLookup;
  /**
   * For process work that must screen `edition` itself: waits for the
   * process's build of it, starting it when none runs, and answers only from
   * that edition's index.
   */
  getEdition: (props: CacheProps) => Promise<IndexLookup>;
  /**
   * Build a newly activated edition ahead of the next screening, for a source
   * this process already screens against, and wait for that build. A source
   * it has not screened yet stays cold, so a process that never screens holds
   * no index.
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

type SourceIndexState = {
  built: { edition: SanctionsIndexedEdition; index: ScreeningIndex } | null;
  /** The edition the process is building; at most one per source. */
  building: SanctionsActiveEdition["id"] | null;
  /** The newest edition noticed while a build ran; it is built next. */
  next: CacheProps | null;
  failed: { editionId: SanctionsActiveEdition["id"]; at: number } | null;
  /** Process work waiting until an edition is no longer building or next. */
  waiters: { editionId: SanctionsActiveEdition["id"]; wake: () => void }[];
};

const indexedEdition = ({
  edition,
  verifiedAt,
}: Pick<CacheProps, "edition" | "verifiedAt">): SanctionsIndexedEdition => ({
  editionId: edition.id,
  publishedAt: edition.publishedAt,
  verifiedAt,
});

/**
 * One screening index per source, replaced when the source activates a newer
 * edition. Editions are immutable, so an index stays valid for the edition it
 * names.
 *
 * Each source has at most one build, owned by the process and run outside
 * every request scope. Whichever path first meets a new edition starts it:
 * the scheduled refresh or a screening that reads the source's active
 * edition. An edition met while a build runs is built after it, so a source
 * holds at most one index and one build. A screening never waits for a build:
 * it screens the last built index, which names its edition, or answers
 * `warming` when there is none yet.
 *
 * A failed load is reported and remembered for `failureMemoMs`: no build of
 * that edition starts in that window, and the first screening after it starts
 * one again.
 */
export const createSanctionsIndexCache = ({
  build = buildGivingWay,
  failureMemoMs = SANCTIONS_INDEX_FAILURE_MEMO_MS,
  nowMs = () => Temporal.Now.instant().epochMilliseconds,
  reportFailure = observeLoadFailure,
}: CreateSanctionsIndexCacheOptions = {}): SanctionsIndexCache => {
  const sources = new Map<SanctionsSource, SourceIndexState>();

  const stateOf = (source: SanctionsSource): SourceIndexState => {
    const existing = sources.get(source);
    if (existing !== undefined) {
      return existing;
    }
    const created: SourceIndexState = {
      built: null,
      building: null,
      next: null,
      failed: null,
      waiters: [],
    };
    sources.set(source, created);
    return created;
  };

  const isPending = (
    state: SourceIndexState,
    editionId: SanctionsActiveEdition["id"],
  ) => state.building === editionId || state.next?.edition.id === editionId;

  const isRememberedFailure = (
    state: SourceIndexState,
    editionId: SanctionsActiveEdition["id"],
  ) =>
    state.failed?.editionId === editionId &&
    nowMs() - state.failed.at < failureMemoMs;

  const settle = (
    state: SourceIndexState,
    props: CacheProps,
    loaded: Result<ScreeningIndex, SanctionsIndexLoadFailure>,
  ) => {
    const { source, edition } = props;
    state.building = null;
    if (loaded.isErr()) {
      state.failed = { editionId: edition.id, at: nowMs() };
      reportFailure(loaded.error, { source, editionId: edition.id });
    } else {
      if (state.failed?.editionId === edition.id) {
        state.failed = null;
      }
      state.built = { edition: indexedEdition(props), index: loaded.value };
    }
    const { next } = state;
    state.next = null;
    if (next !== null) {
      notice(next);
    }
    const waiting = state.waiters;
    state.waiters = [];
    for (const waiter of waiting) {
      if (isPending(state, waiter.editionId)) {
        state.waiters.push(waiter);
      } else {
        waiter.wake();
      }
    }
  };

  /** Start the process's build of `props.edition`, unless it has one. */
  const notice = (props: CacheProps): void => {
    const state = stateOf(props.source);
    const editionId = props.edition.id;
    if (
      state.built?.edition.editionId === editionId ||
      state.building === editionId ||
      isRememberedFailure(state, editionId)
    ) {
      return;
    }
    if (state.building !== null) {
      state.next = props;
      return;
    }
    state.building = editionId;
    runInProcessScope(() => {
      detached(async () => {
        settle(state, props, await loadIndex({ ...props, build }));
      }, "sanctions.index-build");
    });
  };

  const settledBuild = async (props: CacheProps): Promise<void> => {
    const state = stateOf(props.source);
    if (!isPending(state, props.edition.id)) {
      return;
    }
    const { promise, resolve } = Promise.withResolvers<undefined>();
    state.waiters.push({
      editionId: props.edition.id,
      wake: () => {
        resolve(undefined);
      },
    });
    await promise;
  };

  const lookUp = (
    props: CacheProps,
    accepts: "last-built" | "this-edition",
  ): IndexLookup => {
    const state = stateOf(props.source);
    const { built } = state;
    if (built !== null && built.edition.editionId === props.edition.id) {
      built.edition = indexedEdition(props);
      return Result.ok(built);
    }
    if (built !== null && accepts === "last-built") {
      return Result.ok(built);
    }
    return Result.err({
      code: isRememberedFailure(state, props.edition.id)
        ? "load-failed"
        : "warming",
    });
  };

  return {
    get: (props) => {
      notice(props);
      return lookUp(props, "last-built");
    },
    getEdition: async (props) => {
      notice(props);
      await settledBuild(props);
      return lookUp(props, "this-edition");
    },
    refresh: async (props) => {
      const state = stateOf(props.source);
      if (state.built === null && state.building === null) {
        return;
      }
      // A failed rebuild is reported and remembered like any other;
      // screenings keep the last built index meanwhile.
      notice(props);
      await settledBuild(props);
    },
  };
};

/** Shared by signed-in screening callers in this process. */
export const sharedSanctionsIndexCache: SanctionsIndexCache =
  createSanctionsIndexCache();
