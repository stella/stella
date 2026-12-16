/**
 * What a replacement whose process died leaves, and how its next start goes
 * on: run by the in-process suite and, for the row locks and lease takeover
 * only a real server orders, by the PostgreSQL one.
 */
import { panic, Result, TaggedError } from "better-result";
import { expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawBulkLoadShards,
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
} from "@/api/db/schema";
import type { BulkLoadRunOptions } from "@/api/handlers/case-law/ingestion/bulk-load/runner";
import { CORPUS_UPLOAD_INTENT_LEASE_MS } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import {
  childCounts,
  decisionChildren,
} from "@/api/tests/helpers/case-law-decision-children";
import {
  type Corpus,
  corpusOf,
  editedCorpus,
  loadedSummary,
  openDoor,
  replaceLoader,
  type ReplaceLoadScope,
  stated,
} from "@/api/tests/helpers/case-law-replace-load";

class ProcessGoneError extends TaggedError("ProcessGoneError")<{
  message: string;
}> {}

const processGone = () =>
  new ProcessGoneError({ message: "The process is gone" });

/** Far more transactions than the run below makes. */
const MAX_TRANSACTIONS = 200;

/** Two shards, the first in two chunks. */
const CUT_NUMBERS = [1, 2, 3, 4, 5];

/** Runs a case over its own tables; each `fresh` call empties them again. */
type RunIn = (
  test: (fresh: () => Promise<ReplaceLoadScope>) => Promise<void>,
) => Promise<void>;

/**
 * A load whose process dies once its packs have landed: from then on it
 * reaches the database no more, not even to release what it reserved.
 */
const dyingAfterUpload = (
  scopedDb: ScopedDb,
): Pick<BulkLoadRunOptions, "putPacks" | "write"> => {
  const loader = { alive: true };
  return {
    putPacks: async (options) => {
      const landed = await putCorpusPacks(options);
      loader.alive = false;
      return landed;
    },
    write: openDoor(async (work) => {
      if (!loader.alive) {
        throw processGone();
      }
      return await scopedDb(work);
    }),
  };
};

/** A process that dies as its nth transaction commits, before it learns so. */
const dyingAtTransaction = (
  scopedDb: ScopedDb,
  nth: number,
): {
  doors: Pick<BulkLoadRunOptions, "read" | "write">;
  process: { alive: boolean };
} => {
  const process = { alive: true };
  let begun = 0;
  const mortalDb: ScopedDb = async (work) => {
    begun += 1;
    const turn = begun;
    if (turn > nth) {
      throw processGone();
    }
    const committed = await scopedDb(work);
    if (turn === nth) {
      process.alive = false;
      throw processGone();
    }
    return committed;
  };
  return { doors: { read: mortalDb, write: openDoor(mortalDb) }, process };
};

const reservations = async (scopedDb: ScopedDb) =>
  await scopedDb(
    async (tx) =>
      await tx
        .select({
          id: caseLawCorpusUploadIntents.id,
          status: caseLawCorpusUploadIntents.status,
          packKey: caseLawCorpusUploadIntents.packKey,
          reservedBy: caseLawCorpusUploadIntents.reservedBy,
          leaseExpiresAt: caseLawCorpusUploadIntents.leaseExpiresAt,
          nextCleanupAt: caseLawCorpusUploadIntents.nextCleanupAt,
        })
        .from(caseLawCorpusUploadIntents)
        .orderBy(caseLawCorpusUploadIntents.id),
  );

/** Two stored decisions whose replacement died holding both reservations. */
const replacementCutOff = async (scope: ReplaceLoadScope) => {
  const loader = replaceLoader(scope);
  const { insertAll, load, rowsByDocument, transform } = loader;
  await insertAll(corpusOf([1, 2]));
  const part = await transform(editedCorpus([1, 2]), "run-replace");
  const rows = await rowsByDocument();
  await Result.tryPromise({
    try: async () =>
      await load(part, "replace", dyingAfterUpload(scope.scopedDb)),
    catch: (cause) => cause,
  });
  expect(await rowsByDocument()).toEqual(rows);
  const left = await reservations(scope.scopedDb);
  expect(left.map(({ status }) => status)).toEqual([
    CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
    CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
  ]);
  return { ...loader, part, left };
};

/** Each decision as first stored: with a dissent its replacement drops. */
const DISSENTED: Corpus = new Map(
  CUT_NUMBERS.map((n) => [n, stated(n, { dissenters: ["Souter"] })]),
);

/** What replaces them: another text, another reporter page, one judge. */
const UNANIMOUS: Corpus = new Map(
  CUT_NUMBERS.map((n) => [
    n,
    stated(n, {
      paragraphs: [`Everything about matter ${n} changed.`],
      page: 500 + n,
    }),
  ]),
);

/** How many rows each decision has in each table that refers to it. */
type ChildCounts = ReturnType<typeof childCounts>;

/** The children before and after a replacement nothing interrupted. */
type UndisturbedChildren = { stored: ChildCounts; replaced: ChildCounts };

/** A decision's identifiers, and whether its pack references name its payloads. */
const statedBeside = async ({ scopedDb, sourceId }: ReplaceLoadScope) =>
  await scopedDb(async (tx) => {
    const decisions = await tx
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
    const identifiers = await tx
      .select({
        decisionId: caseLawDecisionIdentifiers.decisionId,
        stated: sql<string>`${caseLawDecisionIdentifiers.type} || ' ' || ${caseLawDecisionIdentifiers.value}`,
      })
      .from(caseLawDecisionIdentifiers);
    const refs = await tx
      .select({
        decisionId: caseLawCorpusPackRefs.decisionId,
        location: caseLawCorpusPackRefs.location,
      })
      .from(caseLawCorpusPackRefs);
    return new Map(
      decisions.map((decision) => {
        const payloads = new Set([
          decision.textS3Key,
          decision.normalizedS3Key,
          decision.astS3Key,
          decision.sourceRawS3Key,
        ]);
        return [
          decision.sourceDocumentId,
          {
            identifiers: identifiers
              .filter(({ decisionId }) => decisionId === decision.id)
              .map(({ stated: identifier }) => identifier)
              .toSorted(),
            refs: refs
              .filter(({ decisionId }) => decisionId === decision.id)
              .map(({ location }) => payloads.has(location)),
          },
        ];
      }),
    );
  });

const undisturbedReplacement = async (
  fresh: () => Promise<ReplaceLoadScope>,
): Promise<UndisturbedChildren> => {
  // What the same content leaves where nothing was stored before it.
  const inserted = await fresh();
  await replaceLoader(inserted).insertAll(UNANIMOUS);
  const insertedBeside = await statedBeside(inserted);

  const scope = await fresh();
  const { insertAll, load, rowsByDocument, transform } = replaceLoader(scope);
  const { scopedDb, sourceId } = scope;
  await insertAll(DISSENTED);
  const stored = childCounts(await decisionChildren(scopedDb, sourceId));
  expect(await statedBeside(scope)).not.toEqual(insertedBeside);
  expect(
    loadedSummary(
      await load(await transform(UNANIMOUS, "run-replace"), "replace"),
    ),
  ).toEqual({
    inserted: 0,
    replaced: CUT_NUMBERS.length,
    unchanged: 0,
    excepted: 0,
  });
  const children = await decisionChildren(scopedDb, sourceId);
  const replaced = childCounts(children);
  const replacedBeside = await statedBeside(scope);
  expect(replacedBeside).toEqual(insertedBeside);
  for (const { refs } of replacedBeside.values()) {
    expect(refs.length).toBeGreaterThan(0);
    expect(refs).not.toContain(false);
  }
  // The counts tell a replaced decision from a stored one, and cover what
  // the load writes beside a decision.
  for (const counts of [stored, replaced]) {
    expect(counts.size).toBe(CUT_NUMBERS.length);
    for (const held of counts.values()) {
      for (const table of [
        "case_law_corpus_pack_refs",
        "case_law_decision_identifiers",
        "case_law_decision_source_identities",
      ]) {
        expect(held[`${table}.decision_id`]).toBeGreaterThan(0);
      }
      expect(held["case_law_decision_judges.decision_id"]).toBe(
        counts === stored ? 2 : 1,
      );
    }
  }

  // The same content from a later transform run writes to no decision.
  const rows = await rowsByDocument();
  expect(
    loadedSummary(
      await load(await transform(UNANIMOUS, "run-again"), "replace"),
    ),
  ).toEqual({
    inserted: 0,
    replaced: 0,
    unchanged: CUT_NUMBERS.length,
    excepted: 0,
  });
  expect(await rowsByDocument()).toEqual(rows);
  expect(await decisionChildren(scopedDb, sourceId)).toEqual(children);
  return { stored, replaced };
};

const shardsOf = async (scopedDb: ScopedDb, runId: string) =>
  await scopedDb(
    async (tx) =>
      await tx
        .select()
        .from(caseLawBulkLoadShards)
        .where(eq(caseLawBulkLoadShards.runId, runId))
        .orderBy(caseLawBulkLoadShards.shardId),
  );

/**
 * A replacement cut off at its nth transaction and started again: every
 * decision is replaced whole, with the rows that hang off it, and written
 * once, and a start after that changes nothing. Answers whether the first
 * start was cut off (one that made fewer transactions finished by itself)
 * and how many decisions it had replaced.
 */
const replacedAfterCut = async (
  scope: ReplaceLoadScope,
  nth: number,
  undisturbed: UndisturbedChildren,
): Promise<{ cutOff: boolean; replaced: number }> => {
  const { insertAll, load, rowsByDocument, transform } = replaceLoader(scope);
  const children = async () =>
    await decisionChildren(scope.scopedDb, scope.sourceId);
  await insertAll(DISSENTED);
  const before = await rowsByDocument();
  expect(childCounts(await children())).toEqual(undisturbed.stored);
  const part = await transform(UNANIMOUS, "run-replace");

  const { doors, process } = dyingAtTransaction(scope.scopedDb, nth);
  const first = await Result.tryPromise({
    try: async () => await load(part, "replace", doors),
    catch: (cause) => cause,
  });
  const between = await rowsByDocument();
  const childrenBetween = await children();
  if (process.alive) {
    expect(Result.isOk(first) && first.value.type).toBe("loaded");
  } else {
    expect((await load(part, "replace")).type).toBe("loaded");
  }

  const after = await rowsByDocument();
  const childrenAfter = await children();
  expect(new Set(after.keys())).toEqual(new Set(before.keys()));
  expect(childCounts(childrenAfter)).toEqual(undisturbed.replaced);
  let replaced = 0;
  for (const [document, row] of after) {
    const old = before.get(document) ?? panic("A row appeared");
    const left = between.get(document) ?? panic("A row went missing");
    expect(row.contentHash).not.toBe(old.contentHash);
    expect(row.textS3Key).not.toBe(old.textS3Key);
    // What the first start had replaced, the next one did not write again,
    // and a decision's rows were replaced with it or not at all.
    const replacedAtCut = left.writtenBy !== old.writtenBy;
    expect(childCounts(childrenBetween).get(document)).toEqual(
      undisturbed[replacedAtCut ? "replaced" : "stored"].get(document),
    );
    if (replacedAtCut) {
      replaced += 1;
      expect(row).toEqual(left);
      expect(childrenAfter.get(document)).toEqual(
        childrenBetween.get(document),
      );
    }
  }
  const shards = await shardsOf(scope.scopedDb, "run-replace");
  expect(shards.every(({ loadedAt }) => loadedAt !== null)).toBe(true);
  expect(shards.reduce((sum, shard) => sum + shard.replaced, 0)).toBe(
    CUT_NUMBERS.length,
  );
  expect(await reservations(scope.scopedDb)).toEqual([]);

  // Started once more, the finished load has nothing left to write.
  expect((await load(part, "replace")).type).toBe("loaded");
  expect(await rowsByDocument()).toEqual(after);
  expect(await children()).toEqual(childrenAfter);
  expect(await shardsOf(scope.scopedDb, "run-replace")).toEqual(shards);
  expect(await reservations(scope.scopedDb)).toEqual([]);
  return { cutOff: !process.alive, replaced };
};

export const registerReplaceInterruptionCases = ({
  runIn,
  cutEvery,
  timeoutMs,
}: {
  runIn: RunIn;
  /** Cut a run off at each of its transactions (1), or at every nth. */
  cutEvery: number;
  timeoutMs: number;
}): void => {
  test(
    "a replacement whose process died holding its uploads is resumed at once",
    async () => {
      await runIn(async (fresh) => {
        const scope = await fresh();
        const { load, part } = await replacementCutOff(scope);

        // The first try takes them over: no attempt is left to wait on.
        expect(
          loadedSummary(
            await load(part, "replace", {
              chunking: {
                initial: 2,
                floor: 2,
                attempts: 1,
                leaseBudgetMs: 60_000,
              },
            }),
          ),
        ).toEqual({ inserted: 0, replaced: 2, unchanged: 0, excepted: 0 });

        expect(await reservations(scope.scopedDb)).toEqual([]);
      });
    },
    timeoutMs,
  );

  test(
    "a resumed replacement cut into other chunks leaves the first upload to cleanup, due when its lease ends",
    async () => {
      await runIn(async (fresh) => {
        const scope = await fresh();
        const { left, load, part } = await replacementCutOff(scope);

        expect(
          loadedSummary(
            await load(part, "replace", {
              chunking: {
                initial: 1,
                floor: 1,
                attempts: 1,
                leaseBudgetMs: 60_000,
              },
            }),
          ),
        ).toEqual({ inserted: 0, replaced: 2, unchanged: 0, excepted: 0 });

        expect(await reservations(scope.scopedDb)).toEqual(
          left.map((reservation) => ({
            ...reservation,
            status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
            nextCleanupAt: reservation.leaseExpiresAt,
          })),
        );
      });
    },
    timeoutMs,
  );

  test(
    "a replacement never takes over what another run reserved",
    async () => {
      await runIn(async (fresh) => {
        const scope = await fresh();
        const { left, load, rowsByDocument, transform } =
          await replacementCutOff(scope);
        const rows = await rowsByDocument();
        const other = await transform(editedCorpus([1, 2]), "run-other");

        expect(await load(other, "replace")).toMatchObject({
          type: "stopped",
          stop: { type: "attempts-exhausted", last: "upload-held" },
        });

        expect(await rowsByDocument()).toEqual(rows);
        expect(await reservations(scope.scopedDb)).toEqual(left);
      });
    },
    timeoutMs,
  );

  test(
    "a replacement waits out the lease of a reservation a stopped run left",
    async () => {
      await runIn(async (fresh) => {
        const scope = await fresh();
        const { left, transform } = await replacementCutOff(scope);
        const other = await transform(editedCorpus([1, 2]), "run-other");
        const leasesEnd = Math.max(
          ...left.map(({ leaseExpiresAt }) => leaseExpiresAt.getTime()),
        );
        const started = Temporal.Now.instant().epochMilliseconds;
        const wakes: number[] = [];
        // The leases end once the load has asked to wait for them.
        const { load } = replaceLoader({
          ...scope,
          whileWaiting: async (milliseconds) => {
            wakes.push(Temporal.Now.instant().epochMilliseconds + milliseconds);
            await scope.scopedDb(
              async (tx) =>
                await tx
                  .update(caseLawCorpusUploadIntents)
                  .set({ leaseExpiresAt: new Date(started - 1) })
                  .where(
                    inArray(
                      caseLawCorpusUploadIntents.id,
                      left.map(({ id }) => id),
                    ),
                  ),
            );
          },
        });

        expect(loadedSummary(await load(other, "replace"))).toEqual({
          inserted: 0,
          replaced: 2,
          unchanged: 0,
          excepted: 0,
        });

        // Past the end of the last lease by more than a timer's early firing,
        // and far past what the retries alone would have waited.
        expect(Math.max(...wakes)).toBeGreaterThan(leasesEnd + 500);
        expect(leasesEnd - started).toBeGreaterThan(
          CORPUS_UPLOAD_INTENT_LEASE_MS / 2,
        );
      });
    },
    timeoutMs,
  );

  test(
    "a replacement cut off at any of its transactions is finished by the next start",
    async () => {
      // Every cut starts from the stored corpus again, so it falls after the
      // nth transaction of an undisturbed run.
      await runIn(async (fresh) => {
        const undisturbed = await undisturbedReplacement(fresh);
        const replacedAtCut = new Set<number>();
        let nth = 1;
        for (;;) {
          // db-await-in-loop: whether another cut is left shows in this one.
          const { cutOff, replaced } = await replacedAfterCut(
            await fresh(),
            nth,
            undisturbed,
          );
          replacedAtCut.add(replaced);
          if (!cutOff) {
            break;
          }
          nth += cutEvery;
          if (nth > MAX_TRANSACTIONS) {
            panic("The replacement never ended");
          }
        }
        // A cut fell before the first chunk and after each one.
        expect([...replacedAtCut]).toEqual([0, 2, 3, 5]);
      });
    },
    timeoutMs,
  );
};
