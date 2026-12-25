import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import type { ReviewFlag } from "@stll/api-contract";
import { RESOURCE_TYPE } from "@stll/api-contract";

import { documentReviewRunPollInterval } from "@/components/ai-suggestions/document-review-run.logic";
import { refetchDocxSuggestionsList } from "@/components/ai-suggestions/docx-suggestion-cache";
import { finishPaidRead } from "@/lib/ai-execution/paid-read";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { stringCursorSeed } from "@/lib/infinite-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const DOCUMENT_REVIEW_SOURCE_LIMIT = 20;

// The restore decision only ever looks at the newest runs for one document
// (the active one, else the newest completed one), so the facet never pages
// through a document's whole review history.
const DOCUMENT_REVIEW_RUN_HISTORY_LIMIT = 10;

const documentReviewSourceKeys = {
  all: (workspaceId: string) =>
    ["document-review-sources", workspaceId] as const,
  search: (workspaceId: string, q: string) =>
    [...documentReviewSourceKeys.all(workspaceId), { q }] as const,
};

/** One document's review history: the target the runs belong to. */
export type DocumentReviewRunTarget = {
  workspaceId: string;
  entityId: string;
  fileFieldId: string;
};

type DocumentReviewPartiesMode = "cached" | "detect";

/** One durable run, by id. */
type DocumentReviewRunRef = {
  workspaceId: string;
  runId: string;
};

// Both members take the whole key object the query function reads, so the key
// expression names exactly the value the fetch closes over rather than a
// hand-listed subset of its fields.
const documentReviewRunKeys = {
  all: (workspaceId: string) => ["document-review-runs", workspaceId] as const,
  /** Every document's history in a workspace, for a refresh across them. */
  histories: (workspaceId: string) =>
    [...documentReviewRunKeys.all(workspaceId), "history"] as const,
  history: (target: DocumentReviewRunTarget) =>
    [
      ...documentReviewRunKeys.histories(target.workspaceId),
      { entityId: target.entityId, fileFieldId: target.fileFieldId },
    ] as const,
  detail: (ref: DocumentReviewRunRef) =>
    [
      ...documentReviewRunKeys.all(ref.workspaceId),
      "detail",
      ref.runId,
    ] as const,
};

/** One document's sides, keyed by the document rather than by a run: the
 *  answer is a property of the file's current version, and the launcher asks
 *  for it before any run exists. */
export const documentReviewPartiesKeys = {
  all: (workspaceId: string) =>
    ["document-review-parties", workspaceId] as const,
  target: (target: DocumentReviewRunTarget, mode: DocumentReviewPartiesMode) =>
    [
      ...documentReviewPartiesKeys.all(target.workspaceId),
      mode,
      { entityId: target.entityId, fileFieldId: target.fileFieldId },
    ] as const,
};

/**
 * Which sides the reviewed document has, so "We act for" can be answered on
 * the launcher instead of after a proposal has already been paid for.
 *
 * The server caches the detection per document version. `cached` is for
 * document-open prefetches; `detect` is reserved for the review launcher, the
 * user's first explicit request to use AI on the document.
 */
const fetchDocumentReviewParties = async (
  {
    workspaceId,
    entityId,
    fileFieldId,
    mode,
  }: DocumentReviewRunTarget & {
    mode: DocumentReviewPartiesMode;
  },
  signal?: AbortSignal,
) => {
  const workspaceApi = api.workspaces({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });
  return unwrapApiResponse(
    await workspaceApi["document-reviews"].parties.post(
      {
        mode,
        target: {
          entityId: toSafeId<"entity">(entityId),
          fileFieldId: toSafeId<"field">(fileFieldId),
        },
      },
      { fetch: { signal: signal ?? null } },
    ),
  );
};

const documentReviewPartiesQuery = (
  target: DocumentReviewRunTarget,
  mode: DocumentReviewPartiesMode,
) => ({
  queryKey: documentReviewPartiesKeys.target(target, mode),
  // Detection can spend usage on a miss. Failures surface through the
  // launcher's existing retry affordance instead of retrying automatically.
  retry: false,
  // The detection is pinned to a document version; a new version changes the
  // document on screen, which is a navigation, not a refetch.
  staleTime: Number.POSITIVE_INFINITY,
});

/** The sides a detection already found, for a document as it opens. */
export const documentReviewCachedPartiesOptions = (
  target: DocumentReviewRunTarget,
) =>
  resourceQueryOptions(
    queryOptions({
      ...documentReviewPartiesQuery(target, "cached"),
      queryFn: async ({ signal }) =>
        await fetchDocumentReviewParties({ ...target, mode: "cached" }, signal),
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.ENTITY_VERSION],
      scope: { type: "workspace", workspaceId: target.workspaceId },
    },
  );

/**
 * The launcher's explicit detection, seeded from a positive document-open
 * read so cached parties show without a second request. A `not-detected`
 * read seeds nothing, so opening the launcher still detects.
 */
export const documentReviewPartiesDetectOptions = (
  target: DocumentReviewRunTarget,
  queryClient: QueryClient,
) =>
  resourceQueryOptions(
    queryOptions({
      ...documentReviewPartiesQuery(target, "detect"),
      queryFn: finishPaidRead(
        async () =>
          await fetchDocumentReviewParties({ ...target, mode: "detect" }),
      ),
      initialData: () => {
        const cached = queryClient.getQueryData(
          documentReviewCachedPartiesOptions(target).queryKey,
        );
        return cached?.type === "cached" ? cached : undefined;
      },
    }),
    { type: "no-live-refresh" },
  );

export const documentReviewSourcesOptions = ({
  workspaceId,
  q,
}: {
  workspaceId: string;
  q: string;
}) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: documentReviewSourceKeys.search(workspaceId, q),
      queryFn: async ({ pageParam, signal }) => {
        const workspaceApi = api.workspaces({
          workspaceId: toSafeId<"workspace">(workspaceId),
        });

        const response = await workspaceApi["document-reviews"].sources.get({
          fetch: { signal },
          query: {
            q,
            limit: DOCUMENT_REVIEW_SOURCE_LIMIT,
            ...(pageParam ? { cursor: pageParam } : {}),
          },
        });
        return unwrapApiResponse(response);
      },
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.FIELD],
      scope: { type: "workspace", workspaceId },
    },
  );

type FetchDocumentReviewRunsOptions = {
  /** Answer with the newest run's findings as well. The facet needs both the
   *  history and the run it restores, and the run's id is only known from this
   *  answer — asking for it afterwards is a second sequential round. */
  includeLatest?: boolean;
  signal?: AbortSignal;
};

/**
 * A document's review history, newest first. Exported as a plain call as well
 * as query options: when a create loses the race to an already active run
 * (409), the store reads the history directly to attach to that run — and
 * wants nothing but the run ids, so it leaves `includeLatest` off.
 */
export const fetchDocumentReviewRuns = async (
  { workspaceId, entityId, fileFieldId }: DocumentReviewRunTarget,
  { includeLatest = false, signal }: FetchDocumentReviewRunsOptions = {},
) => {
  const workspaceApi = api.workspaces({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });
  return unwrapApiResponse(
    await workspaceApi["document-reviews"].runs.get({
      query: {
        entityId: toSafeId<"entity">(entityId),
        fileFieldId: toSafeId<"field">(fileFieldId),
        limit: DOCUMENT_REVIEW_RUN_HISTORY_LIMIT,
        includeLatest,
      },
      ...(signal === undefined ? {} : { fetch: { signal } }),
    }),
  );
};

export type DocumentReviewRunPage = Awaited<
  ReturnType<typeof fetchDocumentReviewRuns>
>;
export type DocumentReviewRunSummary = DocumentReviewRunPage["items"][number];
export type DocumentReviewRunStatus = DocumentReviewRunSummary["status"];

/**
 * The run-detail cache entries a history page can fill on its own: one pair
 * per run the page answered in full, carrying the same options the run panel
 * reads.
 *
 * The return type is stated rather than inferred, and that is the point: the
 * second member is the *point read's* type, so a `latest` projection that
 * drifted from `runs/:runId` fails here instead of seeding the cache with a
 * shape the panel cannot read.
 */
export type DocumentReviewRunDetailSeed = readonly [
  ReturnType<typeof documentReviewRunOptions>,
  DocumentReviewRunDetail,
];

export const documentReviewRunDetailSeeds = (
  workspaceId: string,
  page: Pick<DocumentReviewRunPage, "latest">,
): DocumentReviewRunDetailSeed[] => {
  const { latest } = page;
  if (latest === null) {
    return [];
  }
  return [
    [documentReviewRunOptions({ workspaceId, runId: latest.run.id }), latest],
  ];
};

type RefreshSuggestionsOnRunCompletionArgs = {
  client: QueryClient;
  workspaceId: string;
  read: DocumentReviewRunDetail;
};

type CompletionMemory = {
  /** Runs this client read unfinished and has not refreshed the list for. */
  awaiting: Set<string>;
  /** Runs whose completion already refreshed the list. */
  refreshed: Set<string>;
  /** Runs whose end already refreshed the document's review history. */
  historyRefreshed: Set<string>;
};

/**
 * Lives beside the cache rather than in it, so a run detail the cache evicted
 * while the review was closed still refreshes the list when the reopened run
 * reads completed.
 */
const completionMemories = new WeakMap<QueryClient, CompletionMemory>();

const completionMemory = (client: QueryClient): CompletionMemory => {
  const known = completionMemories.get(client);
  if (known !== undefined) {
    return known;
  }
  const created: CompletionMemory = {
    awaiting: new Set(),
    refreshed: new Set(),
    historyRefreshed: new Set(),
  };
  completionMemories.set(client, created);
  return created;
};

/**
 * A run's fixes become pending suggestions in the transaction that marks it
 * completed, so a list read while the run was active cannot hold them. Call
 * before the read lands in the cache: only a run this client last saw unfinished
 * refreshes the list, once, however many reads report its completion, so
 * reopening a finished review costs no extra request.
 */
const refreshSuggestionsOnRunCompletion = ({
  client,
  workspaceId,
  read: { run },
}: RefreshSuggestionsOnRunCompletionArgs) => {
  const { awaiting, refreshed } = completionMemory(client);
  if (run.status !== "completed") {
    awaiting.add(run.id);
    return;
  }
  // A detail seeded straight into the cache never passed through here, so an
  // unfinished cached read also counts as having seen the run unfinished.
  const cached = client.getQueryData(
    documentReviewRunOptions({ workspaceId, runId: run.id }).queryKey,
  );
  const seenUnfinished =
    awaiting.has(run.id) ||
    (cached !== undefined && cached.run.status !== "completed");
  awaiting.delete(run.id);
  // The history and detail reads can both report this completion before
  // either lands in the cache; only the first refreshes the list.
  if (!seenUnfinished || refreshed.has(run.id)) {
    return;
  }
  refreshed.add(run.id);
  detached(
    refetchDocxSuggestionsList({
      queryClient: client,
      workspaceId,
      entityId: run.entityId,
    }),
    "document-review-queries.refresh-suggestions-on-completion",
  );
};

export const documentReviewRunsOptions = (target: DocumentReviewRunTarget) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: documentReviewRunKeys.history(target),
      queryFn: async ({ client, signal }) => {
        const page = await fetchDocumentReviewRuns(target, {
          includeLatest: true,
          signal,
        });
        // Fill the detail cache before the page is handed back, so the panel
        // that mounts on this answer finds its run already there. Done here
        // rather than at a call site because the route loader starts this read
        // too, and the seed has to land whoever asked.
        for (const [options, detail] of documentReviewRunDetailSeeds(
          target.workspaceId,
          page,
        )) {
          refreshSuggestionsOnRunCompletion({
            client,
            workspaceId: target.workspaceId,
            read: detail,
          });
          client.setQueryData(options.queryKey, detail);
        }
        return page;
      },
      // The facet reads this once per open to decide what to restore; a stale
      // answer would resurrect a run the user has already moved past.
      staleTime: 0,
    }),
    // Whether each reference document may be read depends on its matter. The run
    // itself is polled while it works and patched by the decisions taken here.
    {
      resources: [RESOURCE_TYPE.WORKSPACE],
      scope: { type: "workspace", workspaceId: target.workspaceId },
      organizationReads: [RESOURCE_TYPE.WORKSPACE],
    },
  );

/** How long a run detail seeded from the history read counts as current. Just
 *  wide enough to cover the mount that consumes it: re-reading the run the
 *  same answer already carried asks the same question twice in one breath.
 *  Progress does not depend on it — the poll below is not gated by staleness. */
const DOCUMENT_REVIEW_RUN_DETAIL_FRESH_MS = 2000;

const fetchDocumentReviewRun = async (
  { workspaceId, runId }: DocumentReviewRunRef,
  signal?: AbortSignal,
) => {
  const workspaceApi = api.workspaces({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });
  return unwrapApiResponse(
    await workspaceApi["document-reviews"]
      .runs({
        runId: toSafeId<"documentReviewRun">(runId),
      })
      .get({ ...(signal === undefined ? {} : { fetch: { signal } }) }),
  );
};

export type DocumentReviewRunDetail = Awaited<
  ReturnType<typeof fetchDocumentReviewRun>
>;
export type DocumentReviewRunRow = DocumentReviewRunDetail["run"];
export type DocumentReviewFindingRow =
  DocumentReviewRunDetail["findings"][number];

/** What the run was measured against, read back from the row's own pin. */
export type DocumentReviewRunBasis = DocumentReviewRunRow["basis"];

/** The engine's judgment for one position, exactly as the run persisted it.
 *  Inferred from the run read rather than restated, so a card cannot drift
 *  from the shape the engine writes. */
export type ReviewFinding = DocumentReviewFindingRow["payload"]["finding"];

export type ReviewVerdict = NonNullable<ReviewFinding["verdict"]>;
export type ReviewSeverity = ReviewFinding["severity"];

/** What a reviewer decided about one finding, and how many findings sit in
 *  each decision. Both read back from the run itself, so the client cannot
 *  name a disposition the endpoint does not accept. */
export type DocumentReviewDecision = DocumentReviewFindingRow["decision"];
export type DocumentReviewApplicationStatus =
  DocumentReviewFindingRow["applicationStatus"];
export type DocumentReviewDecisionCounts =
  DocumentReviewRunRow["decisionCounts"];

/**
 * The decision vocabulary as named constants. Keyed by the uppercased union,
 * so a decision added on the server fails typecheck here rather than leaving
 * the client with a value it never mentions.
 */
export const REVIEW_DECISION = {
  OPEN: "open",
  ACCEPTED: "accepted",
  DISMISSED: "dismissed",
} as const satisfies Record<
  Uppercase<DocumentReviewDecision>,
  DocumentReviewDecision
>;

/** A decision the reviewer has actually taken: everything the vocabulary holds
 *  except the state a finding is born in. */
export type DecidedReviewDecision = Exclude<
  DocumentReviewDecision,
  typeof REVIEW_DECISION.OPEN
>;

type DecideReviewFindingArgs = {
  workspaceId: string;
  /** The one finding row behind the card being decided: a run holds exactly
   *  one finding per confirmed position. */
  findingId: DocumentReviewFindingRow["id"];
  decision: DocumentReviewDecision;
  /** The finding's whole flag set, when this write changes it. Omitted leaves
   *  the flags as they are, so a decision and a flag stay two gestures. */
  flags?: readonly ReviewFlag[];
};

/**
 * Record one reviewer answer against one finding: the disposition, the flags,
 * or both.
 *
 * `decision` is always sent, current value included: the route's schema
 * requires it. The endpoint treats a restated
 * decision as the no-op it is and leaves the decider and the moment alone.
 */
export const decideReviewFinding = async ({
  workspaceId,
  findingId,
  decision,
  flags,
}: DecideReviewFindingArgs) => {
  const workspaceApi = api.workspaces({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });
  return unwrapApiResponse(
    await workspaceApi["document-reviews"]
      .findings({ findingId })
      .patch({ decision, ...(flags !== undefined && { flags: [...flags] }) }),
  );
};

/** One recorded decision as the endpoint answers it. */
export type DecidedReviewFinding = Awaited<
  ReturnType<typeof decideReviewFinding>
>;

/**
 * The history list is read once per open and keeps the row it read, so a run
 * that ends while the review stays open would still read as running there.
 * Call from the point read before it lands in the cache: the first read that
 * reports the end of a run this client saw unfinished refreshes the document's
 * history, once.
 */
const refreshHistoryOnRunEnd = ({
  client,
  workspaceId,
  read: { run },
}: RefreshSuggestionsOnRunCompletionArgs) => {
  if (documentReviewRunPollInterval(run.status) !== false) {
    return;
  }
  const { historyRefreshed } = completionMemory(client);
  const cached = client.getQueryData(
    documentReviewRunOptions({ workspaceId, runId: run.id }).queryKey,
  );
  const seenUnfinished =
    cached !== undefined &&
    documentReviewRunPollInterval(cached.run.status) !== false;
  if (!seenUnfinished || historyRefreshed.has(run.id)) {
    return;
  }
  historyRefreshed.add(run.id);
  const historiesKey = documentReviewRunKeys.histories(workspaceId);
  detached(
    client.invalidateQueries({
      queryKey: documentReviewRunKeys.histories(workspaceId),
      predicate: ({ queryKey }) => {
        const target = queryKey[historiesKey.length];
        return (
          typeof target === "object" &&
          target !== null &&
          "entityId" in target &&
          target.entityId === run.entityId
        );
      },
    }),
    "document-review-queries.refresh-history-on-run-end",
  );
};

export const documentReviewRunOptions = (ref: DocumentReviewRunRef) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: documentReviewRunKeys.detail(ref),
      queryFn: async ({ client, signal }) => {
        const detail = await fetchDocumentReviewRun(ref, signal);
        refreshHistoryOnRunEnd({
          client,
          workspaceId: ref.workspaceId,
          read: detail,
        });
        refreshSuggestionsOnRunCompletion({
          client,
          workspaceId: ref.workspaceId,
          read: detail,
        });
        return detail;
      },
      staleTime: DOCUMENT_REVIEW_RUN_DETAIL_FRESH_MS,
      // Progress and findings arrive while the worker executes, and this read
      // answers with both — so the poll that advances the progress line is the
      // same one that brings the next batch of findings in.
      //
      // Kept running while the tab is hidden: a reviewer who starts a run and
      // switches away must come back to the findings that landed meanwhile, not
      // to the progress state the run left when the tab lost focus.
      refetchIntervalInBackground: true,
      // Polling stops on the first terminal status the run reports.
      refetchInterval: (query) => {
        const run = query.state.data?.run;
        if (run === undefined) {
          return false;
        }
        return documentReviewRunPollInterval(run.status);
      },
    }),
    // Whether each reference document may be read depends on its matter. The run
    // itself is polled while it works and patched by the decisions taken here.
    {
      resources: [RESOURCE_TYPE.WORKSPACE],
      scope: { type: "workspace", workspaceId: ref.workspaceId },
      organizationReads: [RESOURCE_TYPE.WORKSPACE],
    },
  );

const SAVE_AS_PLAYBOOK_TIMEOUT_MS = 20_000;

type SaveRunAsPlaybookArgs = {
  workspaceId: string;
  runId: string;
  name?: string | undefined;
};

/** Keep the positions a run was executed against as an org playbook. The run
 *  snapshot is the whole input: the endpoint reads it through the caller's own
 *  workspace access and copies it into a draft definition. */
export const saveRunAsPlaybook = async (
  { workspaceId, runId, name }: SaveRunAsPlaybookArgs,
  request: IdempotentRequest,
) =>
  unwrapApiResponse(
    await api.playbooks["from-run"].post(
      {
        workspaceId: toSafeId<"workspace">(workspaceId),
        runId: toSafeId<"documentReviewRun">(runId),
        ...(name === undefined ? {} : { name }),
      },
      {
        ...request,
        fetch: { signal: AbortSignal.timeout(SAVE_AS_PLAYBOOK_TIMEOUT_MS) },
      },
    ),
  );
