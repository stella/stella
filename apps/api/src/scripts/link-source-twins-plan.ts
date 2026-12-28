import { panic, Result, TaggedError } from "better-result";
import { type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import { CASE_LAW_DECISION_ALIAS_PAIR_KIND } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  type BulkLoadGovernor,
  type ChunkGovernorHold,
  type ChunkGrant,
  createChunkGovernor,
  measuredMs,
  sleepUnlessStopped,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import type { SafeId } from "@/api/lib/branded-types";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { executedRows } from "@/api/lib/db/executed-rows";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { synchronizeAliasedDecisionsTx } from "@/api/scripts/aliased-decision-projection";
import {
  applyRepublishedDecisionBatch,
  type DecisionAliasPair,
  pairStateSql,
  reverseRepublishedDecisionBatch,
  stillMatchesSql,
} from "@/api/scripts/link-republished-decisions-plan";

/**
 * Plan for `link-source-twins.ts`: link, or unlink, the twins a file names.
 *
 * Twins are two documents one source publishes of one ruling. No column says
 * so; a comparison of their texts does, made elsewhere over the content the
 * documents held then. The file states that content by hash, and only a pair
 * whose stored rows still hold it is linked.
 *
 * This module has no entrypoint side effects, so the run can be exercised
 * against PostgreSQL.
 */

/** What a stored decision holds, by the canonical hash of its content. */
const TWIN_DOCUMENT = v.strictObject({
  sourceDocumentId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  contentHash: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
});
type TwinDocument = v.InferOutput<typeof TWIN_DOCUMENT>;

/** One line of the file: a document that stays and the twins it answers for. */
const SOURCE_TWIN_GROUP = v.pipe(
  v.string(),
  v.parseJson(),
  v.strictObject({
    canonical: TWIN_DOCUMENT,
    retired: v.pipe(v.array(TWIN_DOCUMENT), v.minLength(1)),
  }),
);

export type SourceTwinPair = { canonical: TwinDocument; retired: TwinDocument };

export class SourceTwinFileError extends TaggedError("SourceTwinFileError")<{
  message: string;
  line: number;
}> {}

/**
 * The pairs of a file, in its order. A document named twice is refused: a
 * twin has one canonical, and a canonical is nobody's twin.
 */
export const parseSourceTwinPairs = (
  text: string,
): Result<SourceTwinPair[], SourceTwinFileError> => {
  const pairs: SourceTwinPair[] = [];
  const named = new Set<string>();
  for (const [index, raw] of text.split("\n").entries()) {
    if (raw === "") {
      continue;
    }
    const line = index + 1;
    const group = v.safeParse(SOURCE_TWIN_GROUP, raw);
    if (!group.success) {
      return Result.err(
        new SourceTwinFileError({
          message: `Line ${line} is no twin group: ${v.summarize(group.issues)}`,
          line,
        }),
      );
    }
    const { canonical, retired } = group.output;
    for (const { sourceDocumentId } of [canonical, ...retired]) {
      if (named.has(sourceDocumentId)) {
        return Result.err(
          new SourceTwinFileError({
            message: `Line ${line} names document ${sourceDocumentId}, which the file already names`,
            line,
          }),
        );
      }
      named.add(sourceDocumentId);
    }
    for (const twin of retired) {
      pairs.push({ canonical, retired: twin });
    }
  }
  return Result.ok(pairs);
};

const PAIRS_KEY =
  /(?:^|\/)(?<runId>[a-z0-9][a-z0-9.-]*)\/twins\/(?<part>[a-z0-9][a-z0-9-]*)\/twin-pairs\.ndjson$/u;

export class SourceTwinKeyError extends TaggedError("SourceTwinKeyError")<{
  message: string;
}> {}

/**
 * The transform run and extract part a file's key names: the load a link waits
 * for. Undoing waits for none, so its file may be kept under any key.
 */
export const sourceTwinPartOf = ({
  action,
  pairsKey,
}: {
  action: SourceTwinAction;
  pairsKey: string;
}): Result<{ runId: string; part: string } | null, SourceTwinKeyError> => {
  if (action === "unlink") {
    return Result.ok(null);
  }
  const { runId, part } = PAIRS_KEY.exec(pairsKey)?.groups ?? {};
  return runId === undefined || part === undefined
    ? Result.err(
        new SourceTwinKeyError({
          message: `To link, --pairs-key is <run>/twins/<part>/twin-pairs.ndjson, not ${pairsKey}`,
        }),
      )
    : Result.ok({ runId, part });
};

/** Where a named pair stands in the database, the first that applies. */
const SOURCE_TWIN_STATES = [
  /** One of the two documents has no stored decision. */
  "not-stored",
  /** Linked as twins, as the file names them. */
  "linked",
  /** One of the two was taken down. */
  "erased",
  /** The document to retire is itself the canonical of an alias. */
  "alias-survivor",
  /** One of the two is already retired, into something else. */
  "retired-elsewhere",
  /** No publisher identity names the document to retire. */
  "no-identity",
  /** One of the two no longer holds the content that was compared. */
  "changed",
  /** Both hold it: the pair can be linked. */
  "ready",
] as const;
type SourceTwinState = (typeof SOURCE_TWIN_STATES)[number];

const SURVEYED_PAIRS = v.array(
  v.strictObject({
    retiredId: v.nullable(v.string()),
    canonicalId: v.nullable(v.string()),
    state: v.picklist(SOURCE_TWIN_STATES),
  }),
);

const textArray = (values: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

type SurveyedTwin = { pair: SourceTwinPair; state: SourceTwinState } & (
  { stored: DecisionAliasPair } | { stored: null }
);

/** Where each pair stands, in the order asked. Read-only. */
export const surveySourceTwinsTx = async (
  tx: Pick<Transaction, "execute">,
  sourceId: SafeId<"caseLawSource">,
  pairs: readonly SourceTwinPair[],
  grant: ChunkGrant,
): Promise<SurveyedTwin[]> => {
  grant.assertCovers(pairs.length);
  if (pairs.length === 0) {
    return [];
  }
  const { alreadyRetired, survivor } = pairStateSql(
    sql`retired.id`,
    sql`canonical.id`,
  );
  const rows = v.parse(
    SURVEYED_PAIRS,
    executedRows(
      // sql-perf-allow: bounded by the page's pairs, each read by its unique (source, document) index
      await tx.execute(sql`
        SELECT retired.id AS "retiredId", canonical.id AS "canonicalId",
               CASE
                 WHEN retired.id IS NULL OR canonical.id IS NULL THEN 'not-stored'
                 WHEN EXISTS (
                   SELECT 1 FROM case_law_decision_aliases linked
                    WHERE linked.retired_decision_id = retired.id
                      AND linked.canonical_decision_id = canonical.id
                      AND linked.pair_kind = ${CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin}
                 ) THEN 'linked'
                 WHEN retired.redacted_at IS NOT NULL
                   OR canonical.redacted_at IS NOT NULL THEN 'erased'
                 WHEN ${survivor} THEN 'alias-survivor'
                 WHEN ${alreadyRetired} THEN 'retired-elsewhere'
                 WHEN NOT EXISTS (
                   SELECT 1 FROM case_law_decision_source_identities identity
                    WHERE identity.decision_id = retired.id
                 ) THEN 'no-identity'
                 WHEN NOT ${stillMatchesSql(CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin)} THEN 'changed'
                 ELSE 'ready'
               END AS state
          FROM unnest(
                 ${textArray(pairs.map(({ retired }) => retired.sourceDocumentId))},
                 ${textArray(pairs.map(({ canonical }) => canonical.sourceDocumentId))},
                 ${textArray(pairs.map(({ retired }) => retired.contentHash))},
                 ${textArray(pairs.map(({ canonical }) => canonical.contentHash))}
               ) WITH ORDINALITY AS requested(
                 retired_document, canonical_document,
                 retired_content, canonical_content, ordinality
               )
          LEFT JOIN case_law_decisions retired
            ON retired.source_id = ${sourceId}
           AND retired.source_document_id = requested.retired_document
          LEFT JOIN case_law_decisions canonical
            ON canonical.source_id = ${sourceId}
           AND canonical.source_document_id = requested.canonical_document
         ORDER BY requested.ordinality
      `),
    ),
  );
  if (rows.length !== pairs.length) {
    return panic("A twin survey answers every pair once");
  }
  return pairs.map((pair, at) => {
    const { canonicalId, retiredId, state } =
      rows.at(at) ?? panic("A twin survey answers every pair once");
    return {
      pair,
      state,
      stored:
        canonicalId === null || retiredId === null
          ? null
          : {
              canonical: { id: brandPersistedCaseLawDecisionId(canonicalId) },
              duplicate: { id: brandPersistedCaseLawDecisionId(retiredId) },
            },
    };
  });
};

export const SOURCE_TWIN_ACTIONS = ["link", "unlink"] as const;
export type SourceTwinAction = (typeof SOURCE_TWIN_ACTIONS)[number];

/** The state a pair must be in for an action to write it. */
const ACTS_ON = {
  link: "ready",
  unlink: "linked",
} as const satisfies Record<SourceTwinAction, SourceTwinState>;

/** The state an action leaves a pair in, so that one already there is done. */
const ENDS_IN = {
  link: "linked",
  unlink: "ready",
} as const satisfies Record<SourceTwinAction, SourceTwinState>;

/** What became of the pairs an action wrote or tried to. */
type SourceTwinWritten =
  | "written"
  /** The pair moved between the survey and the write. */
  | "skipped"
  | "refused-withdrawn"
  | "refused-erased"
  | "refused-unrestorable";

/** How many pairs ended in each state or outcome, by its name. */
export type SourceTwinCounts = Readonly<Record<string, number>>;

export type SourceTwinRun = { counts: SourceTwinCounts } & (
  | { type: "complete" }
  | { type: "stopped"; stop: "governor" | "lane-busy"; nextPair: number }
  | { type: "refused"; refusal: "part-not-loaded" }
);

type SourceTwinWrite = <T>(
  work: (tx: ExclusiveCitationGraphTransaction<Transaction>) => Promise<T>,
) => Promise<{ type: "ran"; value: T } | { type: "busy" }>;

export type SourceTwinRunOptions = {
  pairs: readonly SourceTwinPair[];
  sourceId: SafeId<"caseLawSource">;
  action: SourceTwinAction;
  dryRun: boolean;
  /**
   * Whether the load of the file's part ended and stands. The compared
   * content does not tell: a row an older parser read may hold it already, and
   * once retired it is no longer the load's to replace. Asked before the run
   * and again in every page's transaction.
   */
  isPartLoaded: (tx: Transaction) => Promise<boolean>;
  /** The most pairs one transaction writes. */
  pageSize: number;
  read: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  /** One transaction under the maintenance lane and the exclusive graph. */
  write: SourceTwinWrite;
  governor: BulkLoadGovernor;
  log: (event: string, fields: Record<string, unknown>) => void;
  signal?: AbortSignal;
};

type StoredTwin = { pair: SourceTwinPair; stored: DecisionAliasPair };

/** Link or unlink one page, and say what became of each pair. */
const writePageTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  action: SourceTwinAction,
  twins: readonly StoredTwin[],
): Promise<SourceTwinWritten[]> => {
  const pairs = twins.map(({ stored }) => stored);
  const synchronize = async (written: readonly DecisionAliasPair[]) =>
    await synchronizeAliasedDecisionsTx(tx, written);
  const outcomes = new Map<string, SourceTwinWritten>();
  switch (action) {
    case "link": {
      const applied = await applyRepublishedDecisionBatch(
        tx,
        {
          type: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
          comparedContentHash: new Map(
            twins.flatMap(({ pair, stored }) => [
              [stored.canonical.id, pair.canonical.contentHash] as const,
              [stored.duplicate.id, pair.retired.contentHash] as const,
            ]),
          ),
        },
        pairs,
        synchronize,
      );
      for (const { retiredId, type } of applied) {
        outcomes.set(retiredId, type === "linked" ? "written" : "skipped");
      }
      break;
    }
    case "unlink": {
      const reversed = await reverseRepublishedDecisionBatch(
        tx,
        CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
        { type: "pairs", pairs },
        synchronize,
      );
      for (const { retiredId, type } of reversed) {
        outcomes.set(retiredId, UNLINKED[type]);
      }
      break;
    }
    default:
      action satisfies never;
      return panic(`Unhandled twin action: ${String(action)}`);
  }
  // A pair the statement says nothing about is one it did not write.
  return pairs.map(({ duplicate }) => outcomes.get(duplicate.id) ?? "skipped");
};

const UNLINKED = {
  reversed: "written",
  refused_withdrawn: "refused-withdrawn",
  refused_erased: "refused-erased",
  refused_unrestorable: "refused-unrestorable",
} as const satisfies Record<
  Awaited<ReturnType<typeof reverseRepublishedDecisionBatch>>[number]["type"],
  SourceTwinWritten
>;

/**
 * Link or unlink every pair of a file, one page per transaction, each page
 * admitted and sized by the shared load governor, and checked by it again
 * once the lane lets the page in. The aliases are the run's
 * only state: a pair that already stands as the action leaves it is counted
 * and passed, so a stopped run resumes by running again. A dry run surveys the
 * same pages under the same governor and writes none. Neither links, nor
 * counts for it, before the part's load ended or once a restore wrote over
 * it; unlinking is always possible.
 */
export const runSourceTwins = async ({
  pairs,
  sourceId,
  action,
  dryRun,
  isPartLoaded,
  pageSize,
  read,
  write,
  governor,
  log,
  signal,
}: SourceTwinRunOptions): Promise<SourceTwinRun> => {
  const tallies = new Map<SourceTwinState | SourceTwinWritten, number>();
  const counts = (): SourceTwinCounts => Object.fromEntries(tallies);
  const tally = (
    pair: SourceTwinPair,
    outcome: SourceTwinState | SourceTwinWritten,
  ) => {
    tallies.set(outcome, (tallies.get(outcome) ?? 0) + 1);
    if (
      outcome !== "written" &&
      outcome !== ACTS_ON[action] &&
      outcome !== ENDS_IN[action]
    ) {
      log("case_law.source_twins.pair_left", {
        action,
        outcome,
        retired: pair.retired.sourceDocumentId,
        canonical: pair.canonical.sourceDocumentId,
      });
    }
  };
  signal?.throwIfAborted();
  if (action === "link" && !(await read(isPartLoaded))) {
    return { type: "refused", refusal: "part-not-loaded", counts: counts() };
  }
  const chunks = createChunkGovernor({
    governor,
    initialSize: pageSize,
    minSize: 1,
    ...(signal && { signal }),
    onHold: (hold: ChunkGovernorHold) => {
      log("case_law.source_twins.governor_held", hold);
    },
  });
  const startedAt = governor.clock();
  let nextPair = 0;
  /**
   * The size the recheck in the lane last allowed, until the run moves on: an
   * admission that keeps allowing more cannot re-survey the same page
   * forever, since every refusal shrinks the next page, down to one pair.
   */
  let sizeCap = pageSize;
  while (nextPair < pairs.length) {
    signal?.throwIfAborted();
    const admission = await chunks.admit();
    if (admission.type === "stopped") {
      return { type: "stopped", stop: "governor", nextPair, counts: counts() };
    }
    const page = pairs.slice(
      nextPair,
      nextPair + Math.min(admission.size, sizeCap),
    );
    const readingAt = governor.clock();
    // db-await-in-loop: one survey per page, read right before the page's write
    const surveyed = await read(async (tx) =>
      // A page that writes nothing never asks in the write below.
      action === "link" && !(await isPartLoaded(tx))
        ? null
        : await surveySourceTwinsTx(tx, sourceId, page, admission.grant),
    );
    if (surveyed === null) {
      return { type: "refused", refusal: "part-not-loaded", counts: counts() };
    }
    const readMs = measuredMs(governor.clock, readingAt);
    const twins = surveyed.flatMap(({ pair, state, stored }) =>
      state === ACTS_ON[action] && stored !== null ? [{ pair, stored }] : [],
    );
    if (dryRun || twins.length === 0) {
      for (const { pair, state } of surveyed) {
        tally(pair, state);
      }
      chunks.surveyed(readMs);
      nextPair += page.length;
      sizeCap = pageSize;
      if (dryRun) {
        log("case_law.source_twins.survey_progress", {
          pairs: nextPair,
          partPairs: pairs.length,
          elapsedMs: Math.max(0, governor.clock() - startedAt),
        });
      }
      if (nextPair < pairs.length) {
        await sleepUnlessStopped(governor.sleep, admission.sleepMs, signal);
      }
      continue;
    }
    let admittedAt: number | undefined;
    // db-await-in-loop: one page per transaction under the exclusive graph gate, as the governor admits them
    const ran = await write(async (tx) => {
      // The lane may have kept the page waiting past the verdict that
      // admitted it: the page is written only on the verdict of now.
      const recheck = await chunks.recheck();
      signal?.throwIfAborted();
      if (recheck.type !== "run" || recheck.size < page.length) {
        return { type: "deferred" as const, recheck };
      }
      // A restore marks the part in a transaction that holds this same
      // exclusive graph gate, so its mark is either committed and read here
      // or waits until the page is: the ledger rows need no lock of their own.
      if (action === "link" && !(await isPartLoaded(tx))) {
        return { type: "part-not-loaded" as const };
      }
      admittedAt = governor.clock();
      return {
        type: "written" as const,
        outcomes: await writePageTx(tx, action, twins),
        sleepMs: recheck.sleepMs,
      };
    });
    if (ran.type === "busy") {
      return { type: "stopped", stop: "lane-busy", nextPair, counts: counts() };
    }
    if (ran.value.type === "part-not-loaded") {
      return { type: "refused", refusal: "part-not-loaded", counts: counts() };
    }
    if (ran.value.type === "deferred") {
      chunks.refused();
      const { recheck } = ran.value;
      switch (recheck.type) {
        case "stopped":
          return {
            type: "stopped",
            stop: "governor",
            nextPair,
            counts: counts(),
          };
        case "hold":
          await sleepUnlessStopped(
            governor.sleep,
            Math.max(0, recheck.until - governor.clock()),
            signal,
          );
          continue;
        // A smaller page than the one surveyed: survey that many again.
        case "run":
          sizeCap = recheck.size;
          continue;
        default:
          recheck satisfies never;
          return panic("Unhandled governor recheck");
      }
    }
    const { outcomes, sleepMs } = ran.value;
    chunks.committed(
      measuredMs(
        governor.clock,
        admittedAt ?? panic("A written page held the graph"),
      ),
    );
    for (const { pair, state } of surveyed) {
      if (state !== ACTS_ON[action]) {
        tally(pair, state);
      }
    }
    for (const [at, { pair }] of twins.entries()) {
      tally(pair, outcomes.at(at) ?? panic("A page answers every pair"));
    }
    nextPair += page.length;
    sizeCap = pageSize;
    log("case_law.source_twins.page_committed", {
      action,
      nextPair,
      ...counts(),
    });
    if (nextPair < pairs.length) {
      await sleepUnlessStopped(governor.sleep, sleepMs, signal);
    }
  }
  return { type: "complete", counts: counts() };
};
