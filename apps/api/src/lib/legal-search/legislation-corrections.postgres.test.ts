import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, is, SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  CORRECTION_NUMBER_KINDS,
  CORRIGENDUM_STATES,
  LEGISLATION_CORRECTIONS_BY_COUNTRY,
  READING_UNITS,
} from "@stll/api-contract/legislation-corrections";
import { LEGISLATION_IDENTITY_MODES } from "@stll/api-contract/legislation-expression";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  legislationCorrectionPlaces,
  legislationCorrigenda,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import {
  allocateLegislationObservation,
  processLegislationDocument,
} from "@/api/handlers/legislation/ingestion";
import { withdrawLegislationDocuments } from "@/api/handlers/legislation/withdrawal";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  recordLegislationCorrigenda,
  replaceLegislationCorrections,
  StaleCorrigendumError,
  UnlistedCorrigendaError,
} from "@/api/lib/legal-search/legislation-corrections";
import type {
  LegislationCorrectionPlaceInput,
  LegislationCorrigendumInput,
} from "@/api/lib/legal-search/legislation-corrections";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { waitUntilBlockingAny } from "@/api/tests/helpers/wait-for-blocked-pid";

const corpus = {
  mode: "off",
  write: async () =>
    await Promise.resolve(Result.ok(panic("corpus storage is off"))),
} as const;

const TEXT = "Article 1. Own funds are at least 150 000 EUR for class 2.";
const CORRIGENDUM = {
  corrigendum: "32999R0001R(01)",
  publishedOn: "2025-07-01",
  url: "https://publisher.example/32999R0001R(01)",
  state: "amount-or-date-placed",
} as const satisfies LegislationCorrigendumInput;
const PLACE = {
  before: "Own funds are at least ",
  printed: "150 000",
  after: " EUR for class 2.",
  numberKind: "money",
  anchor: "art_1",
  basis: {
    type: "corrigendum",
    corrigendum: CORRIGENDUM.corrigendum,
    corrected: "125 000",
    phrase: "EUR 125 000",
  },
} as const satisfies LegislationCorrectionPlaceInput;
const UNCONFIRMED = {
  ...PLACE,
  basis: {
    type: "other-languages",
    readings: [{ language: "cs", reading: "125 000" }],
  },
} as const satisfies LegislationCorrectionPlaceInput;

/** Settles either way: what counts is the state both orders leave. */
const rejectionOrDone = async (step: Promise<unknown>) =>
  await step.then(
    () => null,
    (error: unknown) => error,
  );

/** What was written; a refusal fails the test by its own words. */
const replaceList = async (
  options: Parameters<typeof replaceLegislationCorrections>[0],
) => {
  const outcome = await replaceLegislationCorrections(options);
  return outcome.isErr() ? panic(outcome.error.message) : outcome.value;
};
const recordList = async (
  options: Parameters<typeof recordLegislationCorrigenda>[0],
) => {
  const outcome = await recordLegislationCorrigenda(options);
  return outcome.isErr() ? panic(outcome.error.message) : outcome.value;
};

/** The country codes the first condition on `country` lists. */
const countriesIn = (definition: string) => {
  const condition =
    /country.*?(?= AND |\n| EXECUTE )/u.exec(definition)?.[0] ?? "";
  return [...condition.matchAll(/'(?<code>[A-Z]+)'/gu)].map(
    ({ groups }) => groups?.["code"] ?? panic("no country code"),
  );
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "corrections stored beside an act (postgres)",
  () => {
    const {
      db,
      sql: observer,
      cleanUp,
    } = openGatedTestDatabase(process.env["DATABASE_URL"] ?? "");
    const sources: SafeId<"legislationSource">[] = [];
    const dropSources = async () => {
      if (sources.length > 0) {
        await db
          .delete(legislationSources)
          .where(inArray(legislationSources.id, sources.splice(0)));
      }
    };
    afterEach(dropSources);
    cleanUp(dropSources);

    /** Every transaction runs as the role that ingests. */
    const ingestion: ScopedDb = async (callback) =>
      await transactionScopedDb(db)(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
        return await callback(tx);
      });

    const storedAct = async (country = "EU") => {
      const sourceId = createSafeId<"legislationSource">();
      sources.push(sourceId);
      await db.insert(legislationSources).values({
        id: sourceId,
        adapterKey: `corrections-${sourceId}`,
        name: "Corrections test",
        expressionNamespace: "corrections-test",
        identityMode: LEGISLATION_IDENTITY_MODES.publisher,
      });
      const eli = `https://publisher.example/act/${sourceId}`;
      const input = {
        sourceId,
        eli,
        title: "Act with a corrigendum",
        country,
        language: "en",
        version: {
          type: "consolidation",
          validFrom: "2020-01-01",
          end: { type: "open" },
        },
        expression: { publisherId: `corrections-test:${sourceId}` },
        fulltext: TEXT,
        rawHash: "raw-1",
      } satisfies LegislationDocumentInput;
      const load = async (rawHash: string, fulltext = TEXT) =>
        await processLegislationDocument(
          { ...input, origin: "live", rawHash, fulltext },
          ingestion,
          {
            corpus,
            observation: await allocateLegislationObservation(
              sourceId,
              ingestion,
            ),
          },
        );
      await load("raw-1");
      /** A second wording of the same act, in force from a later day. */
      const later = `corrections-test:${sourceId}-later`;
      const loadLater = async () =>
        await processLegislationDocument(
          {
            ...input,
            origin: "live",
            version: { ...input.version, validFrom: "2021-01-01" },
            expression: { publisherId: later },
            rawHash: "raw-later",
          },
          ingestion,
          {
            corpus,
            observation: await allocateLegislationObservation(
              sourceId,
              ingestion,
            ),
          },
        );
      /** Another act of the same source. */
      const loadAnother = async (name: string) =>
        await processLegislationDocument(
          {
            ...input,
            origin: "live",
            eli: `${eli}/${name}`,
            expression: { publisherId: `corrections-test:${sourceId}-${name}` },
            rawHash: `raw-${name}`,
          },
          ingestion,
          {
            corpus,
            observation: await allocateLegislationObservation(
              sourceId,
              ingestion,
            ),
          },
        );
      const first = input.expression.publisherId;
      const removeVersion = async (
        publisherId: string,
        through: ScopedDb = ingestion,
      ) =>
        await through(async (tx) => {
          await tx
            .delete(legislationDocuments)
            .where(eq(legislationDocuments.publisherExpressionId, publisherId));
        });
      const act = { sourceId, eli, language: "en" };
      const withdraw = async (
        basis: "listed-not-stored" | "taken-down",
        through: ScopedDb = ingestion,
        publisherId: string = first,
      ) => {
        const row =
          (
            await db
              .select({
                id: legislationDocuments.id,
                payloadRevision: legislationDocuments.payloadRevision,
                sourceHash: legislationDocuments.sourceHash,
              })
              .from(legislationDocuments)
              .where(
                eq(legislationDocuments.publisherExpressionId, publisherId),
              )
          ).at(0) ?? panic("expected the stored act");
        const outcomes = await withdrawLegislationDocuments(
          [
            {
              sourceId,
              id: row.id,
              basis,
              observedPayloadRevision: row.payloadRevision,
              observedSourceHash: row.sourceHash,
            },
          ],
          through,
          await allocateLegislationObservation(sourceId, ingestion),
        );
        return outcomes.map(({ type }) => type);
      };
      return {
        act,
        first,
        later,
        load,
        loadAnother,
        loadLater,
        removeVersion,
        withdraw,
      };
    };
    type Act = Awaited<ReturnType<typeof storedAct>>["act"];

    const write = async (
      act: Act,
      through: ScopedDb = ingestion,
      places: readonly LegislationCorrectionPlaceInput[] = [PLACE],
    ) =>
      await replaceList({
        db: through,
        ...act,
        corrigenda: [CORRIGENDUM],
        places,
      });
    const placesOf = async ({ eli }: Act) =>
      await db
        .select({
          ordinal: legislationCorrectionPlaces.ordinal,
          numberKind: legislationCorrectionPlaces.numberKind,
          corrected: legislationCorrectionPlaces.corrected,
          correctedPhrase: legislationCorrectionPlaces.correctedPhrase,
          otherReadings: legislationCorrectionPlaces.otherReadings,
          readUnit: legislationCorrectionPlaces.readUnit,
          readNumber: legislationCorrectionPlaces.readNumber,
          readValue: legislationCorrectionPlaces.readValue,
        })
        .from(legislationCorrectionPlaces)
        .where(eq(legislationCorrectionPlaces.eli, eli))
        .orderBy(legislationCorrectionPlaces.ordinal);
    const corrigendaOf = async ({ eli }: Act) =>
      await db
        .select({
          corrigendum: legislationCorrigenda.corrigendum,
          publishedOn: legislationCorrigenda.publishedOn,
          state: legislationCorrigenda.state,
        })
        .from(legislationCorrigenda)
        .where(eq(legislationCorrigenda.eli, eli))
        .orderBy(legislationCorrigenda.corrigendum);

    /** Runs its `nth` transaction to the end, then holds it before commit. */
    const heldBeforeCommit = (nth: number) => {
      const reached = Promise.withResolvers<number>();
      const release = Promise.withResolvers<undefined>();
      let opened = 0;
      const through: ScopedDb = async (run) => {
        opened += 1;
        const holds = opened === nth;
        return await ingestion(async (tx) => {
          const result = await run(tx);
          if (holds) {
            const pid = (
              await tx.execute<{ pid: number }>(
                sql`SELECT pg_backend_pid() AS pid`,
                "objects",
              )
            ).at(0)?.pid;
            reached.resolve(pid ?? panic("no backend pid"));
            await release.promise;
          }
          return result;
        });
      };
      return { through, reached: reached.promise, release: release.resolve };
    };

    test("a list replaces the one before, and a reload keeps it", async () => {
      const { act, load } = await storedAct();
      const both = {
        type: "written",
        corrigenda: 1,
        places: 2,
      } as const;
      expect(await write(act, ingestion, [PLACE, UNCONFIRMED])).toEqual(both);
      expect(await write(act, ingestion, [PLACE, UNCONFIRMED])).toEqual(both);
      expect(await placesOf(act)).toMatchObject([
        {
          ordinal: 0,
          corrected: "125 000",
          correctedPhrase: "EUR 125 000",
          otherReadings: null,
        },
        {
          ordinal: 1,
          corrected: null,
          correctedPhrase: null,
          otherReadings: [{ language: "cs", reading: "125 000" }],
        },
      ]);
      await write(act);
      await load("raw-2", `${TEXT} A later sentence.`);
      expect(await placesOf(act)).toHaveLength(1);
    });

    test("what is known of a corrigendum is never lost to a bare listing", async () => {
      const { act } = await storedAct();
      await write(act);
      await recordList({
        db: ingestion,
        ...act,
        corrigenda: [{ ...CORRIGENDUM, publishedOn: null }],
      });
      expect(await corrigendaOf(act)).toEqual([
        {
          corrigendum: CORRIGENDUM.corrigendum,
          publishedOn: CORRIGENDUM.publishedOn,
          state: "amount-or-date-placed",
        },
      ]);
    });

    test.each(
      CORRIGENDUM_STATES.flatMap((from) =>
        CORRIGENDUM_STATES.map((to) => ({ from, to })),
      ),
    )("$from, then written as $to", async ({ from, to }) => {
      const { act } = await storedAct();
      const writeAs = async (state: (typeof CORRIGENDUM_STATES)[number]) =>
        await replaceList({
          db: ingestion,
          ...act,
          corrigenda: [{ ...CORRIGENDUM, state }],
          places: state === "amount-or-date-placed" ? [PLACE] : [],
        });
      await writeAs(from);
      expect(await corrigendaOf(act)).toMatchObject([{ state: from }]);
      await writeAs(to);
      // Nothing makes a corrigendum unread. One whose place leaves the list
      // is one without a place.
      const kept =
        from === "amount-or-date-placed" ? "amount-or-date-unplaced" : from;
      expect(await corrigendaOf(act)).toMatchObject([
        { state: to === "not-read" ? kept : to },
      ]);
    });

    test("a corrigendum read again in the same state takes its new day, address and place", async () => {
      const { act } = await storedAct();
      await write(act);
      const again = {
        ...CORRIGENDUM,
        publishedOn: "2025-08-02",
        url: `${CORRIGENDUM.url}/2`,
      };
      await replaceList({
        db: ingestion,
        ...act,
        corrigenda: [again],
        places: [
          {
            ...PLACE,
            basis: { ...PLACE.basis, corrected: "130 000", phrase: null },
          },
        ],
      });
      const rows = await db
        .select()
        .from(legislationCorrigenda)
        .where(eq(legislationCorrigenda.eli, act.eli));
      expect(rows).toMatchObject([again]);
      expect(await placesOf(act)).toMatchObject([{ corrected: "130 000" }]);
    });

    test("the same list again writes no corrigendum", async () => {
      const { act } = await storedAct();
      const versionsOf = async () =>
        await db
          .select({ version: sql<string>`xmin::text` })
          .from(legislationCorrigenda)
          .where(eq(legislationCorrigenda.eli, act.eli));
      await write(act);
      const first = await versionsOf();
      const places = await placesOf(act);
      await write(act);
      await recordList({
        db: ingestion,
        ...act,
        corrigenda: [CORRIGENDUM],
      });
      expect(first).toHaveLength(1);
      expect(await versionsOf()).toEqual(first);
      expect(await placesOf(act)).toEqual(places);
    });

    test("two imports at once: the second waits and its list stands whole", async () => {
      const { act } = await storedAct();
      const held = heldBeforeCommit(1);
      const one = write(act, held.through, [PLACE, UNCONFIRMED]);
      const pid = await held.reached;
      const two = replaceList({
        db: ingestion,
        ...act,
        corrigenda: [{ ...CORRIGENDUM, state: "no-amount-or-date" }],
        places: [],
      });
      try {
        expect(await waitUntilBlockingAny(observer, pid)).toBe(true);
      } finally {
        held.release(undefined);
      }
      expect(await one).toMatchObject({ type: "written", places: 2 });
      expect(await two).toMatchObject({ type: "written", places: 0 });
      expect(await placesOf(act)).toEqual([]);
      expect(await corrigendaOf(act)).toMatchObject([
        { state: "no-amount-or-date" },
      ]);
    });

    /** Both tables' rows of the act, whole, with the transaction that wrote each. */
    const storedRowsOf = async ({ eli }: Act) => ({
      places: await db
        .select({
          row: legislationCorrectionPlaces,
          writtenBy: sql<string>`xmin::text`,
        })
        .from(legislationCorrectionPlaces)
        .where(eq(legislationCorrectionPlaces.eli, eli))
        .orderBy(legislationCorrectionPlaces.ordinal),
      corrigenda: await db
        .select({
          row: legislationCorrigenda,
          writtenBy: sql<string>`xmin::text`,
        })
        .from(legislationCorrigenda)
        .where(eq(legislationCorrigenda.eli, eli))
        .orderBy(legislationCorrigenda.corrigendum),
    });

    /** A lock that outlived its transaction fails this at once. */
    const expectNoLockHeld = async (act: Act) => {
      await write(
        act,
        async (run) =>
          await ingestion(async (tx) => {
            await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
            return await run(tx);
          }),
      );
    };

    /** Runs a step of another connection right before the first statement it names. */
    const interposed = (
      steps: readonly {
        before: (statement: string) => boolean;
        run: () => Promise<unknown>;
      }[],
    ) => {
      const dialect = new PgDialect();
      const pending = [...steps];
      const through: ScopedDb = async (run) =>
        await ingestion(
          async (tx) =>
            await run(
              new Proxy(tx, {
                get: (target, key): unknown => {
                  const value: unknown = Reflect.get(target, key, target);
                  if (typeof value !== "function") {
                    return value;
                  }
                  return key === "execute"
                    ? async (statement: unknown, ...rest: unknown[]) => {
                        const text = is(statement, SQL)
                          ? dialect.sqlToQuery(statement).sql
                          : "";
                        if (pending.at(0)?.before(text) === true) {
                          await pending.shift()?.run();
                        }
                        const result: unknown = await Reflect.apply(
                          value,
                          target,
                          [statement, ...rest],
                        );
                        return result;
                      }
                    : value.bind(target);
                },
              }),
            ),
        );
      return { through, pending };
    };
    const insertsCorrigenda = (statement: string) =>
      statement.includes("INSERT INTO");
    /** The batch move, not an update the upsert joins to its list. */
    const movesCorrigenda = (statement: string) =>
      statement.trimStart().startsWith("UPDATE") &&
      !statement.includes("jsonb_to_recordset");

    const SECOND = { ...CORRIGENDUM, corrigendum: "32999R0001R(02)" };

    test("one place of a corrigendum the list lacks refuses the act by name and opens no transaction", async () => {
      const { act } = await storedAct();
      await write(act);
      const stored = await storedRowsOf(act);
      const unlisted = ["32999R0001R(08)", "32999R0001R(09)"];
      let opened = 0;
      const outcome = await replaceLegislationCorrections({
        db: async (run) => {
          opened += 1;
          return await ingestion(run);
        },
        ...act,
        corrigenda: [CORRIGENDUM, SECOND],
        places: [
          PLACE,
          UNCONFIRMED,
          ...unlisted.map((corrigendum) => ({
            ...PLACE,
            basis: { ...PLACE.basis, corrigendum },
          })),
        ],
      });
      const error = outcome.isErr() ? outcome.error : null;
      expect(error).toBeInstanceOf(UnlistedCorrigendaError);
      expect(error).toMatchObject({
        eli: act.eli,
        language: act.language,
        corrigenda: unlisted,
      });
      expect(opened).toBe(0);
      expect(await storedRowsOf(act)).toEqual(stored);
      await expectNoLockHeld(act);
    });

    test.each(["read", "listed"] as const)(
      "a corrigendum another writer adds in between is refused by name and keeps nothing: %s here",
      async (how) => {
        const { act } = await storedAct();
        // A writer that takes no lock, right after the rows were read.
        const { through, pending } = interposed([
          {
            before: insertsCorrigenda,
            run: async () =>
              await db.insert(legislationCorrigenda).values({
                ...act,
                ...CORRIGENDUM,
                state: "read-in-part",
              }),
          },
        ]);
        const corrigenda = [CORRIGENDUM, SECOND].map((row) => ({
          ...row,
          state: "no-amount-or-date" as const,
        }));
        const outcome =
          how === "read"
            ? await replaceLegislationCorrections({
                db: through,
                ...act,
                corrigenda,
                places: [],
              })
            : await recordLegislationCorrigenda({
                db: through,
                ...act,
                corrigenda,
              });
        const error = outcome.isErr() ? outcome.error : null;
        expect(pending).toEqual([]);
        expect(error).toBeInstanceOf(StaleCorrigendumError);
        expect(error).toMatchObject({ corrigenda: [CORRIGENDUM.corrigendum] });
        expect(await corrigendaOf(act)).toEqual([
          {
            corrigendum: CORRIGENDUM.corrigendum,
            publishedOn: CORRIGENDUM.publishedOn,
            state: "read-in-part",
          },
        ]);
      },
    );

    test("a refusal after the whole list was written takes all of it back", async () => {
      const { act } = await storedAct();
      await write(act);
      const stored = await storedRowsOf(act);
      const other = { ...CORRIGENDUM, corrigendum: "32999R0001R(03)" };
      let writtenBefore: unknown;
      const isOther = and(
        eq(legislationCorrigenda.eli, act.eli),
        eq(legislationCorrigenda.corrigendum, other.corrigendum),
      );
      // Another writer's row appears, then changes, where no lock holds it.
      const { through, pending } = interposed([
        {
          before: insertsCorrigenda,
          run: async () =>
            await db.insert(legislationCorrigenda).values({ ...act, ...other }),
        },
        {
          before: movesCorrigenda,
          run: async () =>
            // audit: skip - test row
            await db
              .update(legislationCorrigenda)
              .set({ state: "read-in-part" })
              .where(isOther),
        },
      ]);
      const outcome = await replaceLegislationCorrections({
        db: async (run) =>
          await through(async (tx) => {
            const answer = await Result.tryPromise({
              try: async () => await run(tx),
              catch: (cause) => cause,
            });
            writtenBefore = {
              places: await tx.$count(
                legislationCorrectionPlaces,
                eq(legislationCorrectionPlaces.eli, act.eli),
              ),
              corrigenda: await tx.$count(
                legislationCorrigenda,
                eq(legislationCorrigenda.eli, act.eli),
              ),
            };
            return answer.isErr()
              ? abortTransaction(answer.error)
              : answer.value;
          }),
        ...act,
        corrigenda: [CORRIGENDUM, { ...SECOND, state: "read-in-part" }],
        places: [PLACE, UNCONFIRMED],
      });
      const error = outcome.isErr() ? outcome.error : null;
      expect(pending).toEqual([]);
      // The refusal came last: the new rows stood beside the other writer's.
      expect(writtenBefore).toEqual({ places: 2, corrigenda: 3 });
      expect(error).toBeInstanceOf(StaleCorrigendumError);
      expect(error).toMatchObject({ corrigenda: [other.corrigendum] });
      // audit: skip - test row
      await db.delete(legislationCorrigenda).where(isOther);
      expect(await storedRowsOf(act)).toEqual(stored);
      await expectNoLockHeld(act);
    });

    // Postgres stores no NUL, so the statement that carries it fails.
    test.each([
      {
        statement: "corrigenda",
        corrigenda: [
          CORRIGENDUM,
          { ...SECOND, state: "read-in-part", url: "https://a.example/\0" },
        ],
        places: [PLACE],
      },
      {
        statement: "places",
        corrigenda: [CORRIGENDUM, { ...SECOND, state: "read-in-part" }],
        places: [PLACE, { ...UNCONFIRMED, anchor: "art_\0" }],
      },
    ] as const)(
      "a failed statement of $statement reaches the caller as a failure and keeps nothing",
      async ({ corrigenda, places }) => {
        const { act } = await storedAct();
        await write(act);
        const stored = await storedRowsOf(act);
        const error = await rejectionOf(
          replaceLegislationCorrections({
            db: ingestion,
            ...act,
            corrigenda,
            places,
          }),
        );
        expect(error).not.toBeInstanceOf(StaleCorrigendumError);
        expect(
          String(Error.isError(error) ? (error.cause ?? error) : error),
        ).toMatch(/0x00|null character|unicode/iu);
        expect(await storedRowsOf(act)).toEqual(stored);
        await expectNoLockHeld(act);
      },
    );

    test("a list waits for a row another writer is changing, and keeps what that one says", async () => {
      const { act } = await storedAct();
      await recordList({
        db: ingestion,
        ...act,
        corrigenda: [CORRIGENDUM],
      });
      const held = heldBeforeCommit(1);
      const reading = held.through(async (tx) => {
        // audit: skip - test row
        await tx
          .update(legislationCorrigenda)
          .set({ state: "read-in-part" })
          .where(eq(legislationCorrigenda.eli, act.eli));
      });
      const pid = await held.reached;
      const listing = recordList({
        db: ingestion,
        ...act,
        corrigenda: [{ ...CORRIGENDUM, url: `${CORRIGENDUM.url}/2` }],
      });
      try {
        expect(await waitUntilBlockingAny(observer, pid)).toBe(true);
      } finally {
        held.release(undefined);
      }
      await Promise.all([reading, listing]);
      expect(await corrigendaOf(act)).toMatchObject([
        { state: "read-in-part" },
      ]);
    });

    test("two first lists of one act at once are both stored", async () => {
      const { act } = await storedAct();
      const list = async (through: ScopedDb) =>
        await recordList({
          db: through,
          ...act,
          corrigenda: [CORRIGENDUM],
        });
      const held = heldBeforeCommit(1);
      const one = list(held.through);
      const pid = await held.reached;
      const two = list(ingestion);
      try {
        expect(await waitUntilBlockingAny(observer, pid)).toBe(true);
      } finally {
        held.release(undefined);
      }
      await Promise.all([one, two]);
      expect(await corrigendaOf(act)).toHaveLength(1);
    });

    test("a list of a thousand takes statements by the batch, not by the row", async () => {
      const { act } = await storedAct();
      let statements = 0;
      const counted: ScopedDb = async (run) =>
        await ingestion(
          async (tx) =>
            await run(
              new Proxy(tx, {
                get: (target, key) => {
                  const value: unknown = Reflect.get(target, key, target);
                  if (typeof value !== "function") {
                    return value;
                  }
                  return (...args: unknown[]): unknown => {
                    statements += 1;
                    return Reflect.apply(value, target, args);
                  };
                },
              }),
            ),
        );
      const corrigenda = Array.from({ length: 1000 }, (_, index) => ({
        ...CORRIGENDUM,
        corrigendum: `32999R0001R(${String(index)})`,
      }));
      await recordList({ db: counted, ...act, corrigenda });
      expect(await corrigendaOf(act)).toHaveLength(1000);
      expect(statements).toBeGreaterThan(1);
      expect(statements).toBeLessThan(50);
    });

    test.each([
      { state: "amount-or-date-placed", places: [] },
      { state: "no-amount-or-date", places: [PLACE] },
      { state: "not-read", places: [PLACE] },
    ] as const)(
      "$state is refused where the places say otherwise",
      async ({ places, state }) => {
        const { act } = await storedAct();
        const error = await rejectionOf(
          replaceList({
            db: ingestion,
            ...act,
            corrigenda: [{ ...CORRIGENDUM, state }],
            places,
          }),
        );
        expect(String(error)).toMatch(
          /contradicts its list of places|names no read and dated corrigendum/u,
        );
        expect(await corrigendaOf(act)).toEqual([]);
      },
    );

    test("a place of another kind also needs a corrigendum that was read", async () => {
      const { act } = await storedAct();
      const error = await rejectionOf(
        replaceList({
          db: ingestion,
          ...act,
          corrigenda: [{ ...CORRIGENDUM, state: "not-read" }],
          places: [{ ...PLACE, numberKind: "reference" }],
        }),
      );
      expect(String(error)).toContain("names no read and dated corrigendum");
    });

    test("a corrigendum read in part has places of every kind, or none", async () => {
      const corrigenda = [{ ...CORRIGENDUM, state: "read-in-part" }] as const;
      const { act, withdraw } = await storedAct();
      const replace = async (
        places: readonly LegislationCorrectionPlaceInput[],
      ) =>
        await replaceList({
          db: ingestion,
          ...act,
          corrigenda,
          places,
        });
      const places = [PLACE, { ...PLACE, numberKind: "reference" }] as const;
      for (const list of [places, []]) {
        expect(await replace(list)).toMatchObject({ type: "written" });
        expect(await placesOf(act)).toHaveLength(list.length);
        expect(await corrigendaOf(act)).toMatchObject(
          corrigenda.map(({ state }) => ({ state })),
        );
      }
      await replace(places);
      await withdraw("taken-down");
      expect(await placesOf(act)).toEqual([]);
      expect(await corrigendaOf(act)).toMatchObject([
        { state: "read-in-part" },
      ]);
    });

    test("a corrigendum whose places leave the list is one without a place", async () => {
      for (const corrigenda of [
        [],
        [{ ...CORRIGENDUM, state: "not-read" }],
      ] as const) {
        const { act } = await storedAct();
        await write(act);
        await replaceList({
          db: ingestion,
          ...act,
          corrigenda,
          places: [],
        });
        expect(await placesOf(act)).toEqual([]);
        expect(await corrigendaOf(act)).toMatchObject([
          { state: "amount-or-date-unplaced" },
        ]);
      }
    });

    test.each([
      { readings: [] },
      { readings: [{ language: "cs", reading: " " }] },
      { readings: [{ language: "", reading: "125 000" }] },
    ])(
      "other readings $readings say nothing and are refused",
      async ({ readings }) => {
        const { act } = await storedAct();
        const error = await rejectionOf(
          replaceList({
            db: ingestion,
            ...act,
            corrigenda: [],
            places: [
              { ...PLACE, basis: { type: "other-languages", readings } },
            ],
          }),
        );
        expect(String(error)).toContain("states no other reading");
      },
    );

    test("how to read two numbers in one row is no correction", async () => {
      const { act } = await storedAct();
      await replaceList({
        db: ingestion,
        ...act,
        corrigenda: [],
        places: [
          {
            before: "referred to in Artikel",
            printed: "34 500 000",
            after: "EUR",
            numberKind: "money",
            anchor: null,
            basis: {
              type: "reading",
              unit: "article",
              number: "34",
              value: "500 000 EUR",
            },
          },
          {
            before: "listed in tabulce",
            printed: "1 100 %",
            after: "of the total",
            numberKind: "percent",
            anchor: null,
            basis: {
              type: "reading",
              unit: "table",
              number: "1",
              value: "100 %",
            },
          },
        ],
      });
      expect(await placesOf(act)).toMatchObject([
        {
          corrected: null,
          otherReadings: null,
          readUnit: "article",
          readNumber: "34",
          readValue: "500 000 EUR",
        },
        {
          numberKind: "percent",
          readUnit: "table",
          readNumber: "1",
          readValue: "100 %",
        },
      ]);
      expect(await corrigendaOf(act)).toEqual([]);
    });

    test("another language's words are kept whole, however long", async () => {
      const { act } = await storedAct();
      const readings = [
        {
          language: "en",
          reading: `${"a sentence the text lacks, ".repeat(40)}end.`,
        },
      ];
      await replaceList({
        db: ingestion,
        ...act,
        corrigenda: [],
        places: [{ ...PLACE, basis: { type: "other-languages", readings } }],
      });
      expect(await placesOf(act)).toMatchObject([{ otherReadings: readings }]);
    });

    test("the database refuses a row that says nothing", async () => {
      const { act } = await storedAct();
      await write(act);
      const place = {
        corrigendum: CORRIGENDUM.corrigendum,
        corrected: "125 000",
        corrected_phrase: null,
        other_readings: null,
        read_unit: null,
        read_number: null,
        read_value: null,
        ordinal: 7,
        printed: "150 000",
        words_before: "at least",
        words_after: "EUR",
        anchor: null,
      };
      const open = { corrigendum: null, corrected: null };
      const reading = {
        read_unit: "article",
        read_number: "34",
        read_value: "500 000 EUR",
      };
      const readings = [{ language: "cs", reading: "125 000" }];
      const insertPlace = async (row: Record<string, unknown>) =>
        await db.execute(sql`
          INSERT INTO legislation_correction_places
            (source_id, eli, language, number_kind, ordinal, anchor, printed, words_before, words_after, corrigendum, corrected, corrected_phrase, other_readings, read_unit, read_number, read_value)
          SELECT ${act.sourceId}::uuid, ${act.eli}, ${act.language}, 'other', r.ordinal, r.anchor, r.printed, r.words_before, r.words_after, r.corrigendum, r.corrected, r.corrected_phrase, r.other_readings, r.read_unit, r.read_number, r.read_value
            FROM jsonb_to_record(${JSON.stringify({ ...place, ...row })}::text::jsonb)
              AS r(ordinal int, anchor text, printed text, words_before text, words_after text, corrigendum text, corrected text, corrected_phrase text, other_readings jsonb, read_unit text, read_number text, read_value text)`);
      for (const row of [
        open,
        { ...open, other_readings: [] },
        { ...open, other_readings: {} },
        { ...open, other_readings: 5 },
        { ...open, other_readings: [{}] },
        { ...open, other_readings: [...readings, { language: "sk" }] },
        { ...open, other_readings: [{ language: "cs", reading: " " }] },
        { anchor: " " },
        { other_readings: readings },
        reading,
        { ...open, ...reading, other_readings: readings },
        { ...open, ...reading, read_value: null },
        { ...open, ...reading, read_number: " " },
        { ...open, ...reading, read_unit: "chapter" },
        { ...open, ...reading, corrected_phrase: "one of them" },
        { ordinal: -1 },
        { printed: " " },
        { corrected: " " },
        { corrected_phrase: " " },
        { words_before: " ", words_after: " " },
      ]) {
        const error = await rejectionOf(insertPlace(row));
        expect(
          `${JSON.stringify(row)}: ${String(Error.isError(error) ? error.cause : error)}`,
        ).toContain("violates check constraint");
      }
      await insertPlace({});
      await insertPlace({ ...open, ...reading, ordinal: 8 });

      for (const row of [
        { url: "https://" },
        { url: "https:// publisher.example" },
        { url: "https://publisher.example/a b" },
        { corrigendum: " " },
      ]) {
        const error = await rejectionOf(
          db
            .insert(legislationCorrigenda)
            .values({ ...act, ...CORRIGENDUM, corrigendum: "other", ...row }),
        );
        expect(String(Error.isError(error) ? error.cause : error)).toContain(
          "violates check constraint",
        );
      }
    });

    test.each([
      { column: "country", identity: { country: "CZE" } },
      {
        column: "eli",
        identity: { eli: "https://publisher.example/act/other" },
      },
      { column: "language", identity: { language: "cs" } },
    ])(
      "an act whose $column changes leaves no place behind",
      async ({ identity }) => {
        const { act, first } = await storedAct();
        await write(act);
        await db
          .update(legislationDocuments)
          .set(identity)
          .where(eq(legislationDocuments.publisherExpressionId, first));
        expect(await placesOf(act)).toEqual([]);
      },
    );

    test.each(["taken-down", "listed-not-stored"] as const)(
      "an act withdrawn as %s keeps no place, and its return brings none back",
      async (basis) => {
        const { act, load, withdraw } = await storedAct();
        await write(act);
        expect(await withdraw(basis)).toEqual(["withdrawn"]);
        expect(await placesOf(act)).toEqual([]);
        // Readers say again that an amount changed, and no longer where.
        expect(await corrigendaOf(act)).toMatchObject([
          { state: "amount-or-date-unplaced" },
        ]);
        expect(await write(act)).toEqual({ type: "no-readable-version" });
        if (basis === "listed-not-stored") {
          expect(await withdraw("taken-down")).toEqual(["withdrawn"]);
          expect(await placesOf(act)).toEqual([]);
          return;
        }
        expect(await load("raw-2")).toBeDefined();
        expect(await placesOf(act)).toEqual([]);
      },
    );

    test("an act listed again takes its places from the import alone", async () => {
      const { act, load, withdraw } = await storedAct();
      await write(act);
      await withdraw("listed-not-stored");
      await load("raw-2");
      expect(await placesOf(act)).toEqual([]);
      expect(await write(act)).toMatchObject({ type: "written" });
      expect(await placesOf(act)).toHaveLength(1);
    });

    test("a deleted act keeps no place", async () => {
      const { act } = await storedAct();
      await write(act);
      await db
        .delete(legislationDocuments)
        .where(eq(legislationDocuments.eli, act.eli));
      expect(await placesOf(act)).toEqual([]);
    });

    test("no place stands for an act that is not stored, whoever writes it", async () => {
      const { act, withdraw } = await storedAct();
      await withdraw("taken-down");
      for (const target of [act, { ...act, language: "de" }]) {
        const error = await rejectionOf(
          db.insert(legislationCorrectionPlaces).values({
            ...target,
            ordinal: 0,
            numberKind: "money",
            printed: "150 000",
            wordsBefore: "at least",
            wordsAfter: "EUR",
            otherReadings: [{ language: "cs", reading: "125 000" }],
          }),
        );
        expect(String(Error.isError(error) ? error.cause : error)).toContain(
          "requires a version of its act",
        );
      }
    });

    test("a take-down that cannot erase the places takes nothing down", async () => {
      const { act, withdraw } = await storedAct();
      await write(act);
      let opened = 0;
      // The lookup commits; the write, which erases, is the second.
      const refusing: ScopedDb = async (callback) => {
        opened += 1;
        const refuses = opened === 2;
        return await transactionScopedDb(db)(async (tx) => {
          if (refuses) {
            await tx.execute(
              sql`REVOKE DELETE ON TABLE legislation_correction_places FROM stella_ingestion`,
            );
          }
          await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
          return await callback(tx);
        });
      };
      const error = await rejectionOf(withdraw("taken-down", refusing));
      expect(String(Error.isError(error) ? error.cause : error)).toContain(
        "permission denied",
      );
      const [row] = await db
        .select({ disposition: legislationDocuments.windowDisposition })
        .from(legislationDocuments)
        .where(eq(legislationDocuments.eli, act.eli));
      expect(row?.disposition).toBe("effective");
      expect(await placesOf(act)).toHaveLength(1);
    });

    test("places written while the act is taken down are refused", async () => {
      const { act, withdraw } = await storedAct();
      // The lookup, then the write under the row lock.
      const held = heldBeforeCommit(2);
      const takingDown = withdraw("taken-down", held.through);
      const pid = await held.reached;
      const writing = write(act);
      try {
        expect(await waitUntilBlockingAny(observer, pid)).toBe(true);
      } finally {
        held.release(undefined);
      }
      expect(await takingDown).toEqual(["withdrawn"]);
      expect(await writing).toEqual({ type: "no-readable-version" });
      expect(await placesOf(act)).toEqual([]);
    });

    test("a take-down that waits for places erases them", async () => {
      const { act, withdraw } = await storedAct();
      const held = heldBeforeCommit(1);
      const writing = write(act, held.through);
      const pid = await held.reached;
      const takingDown = withdraw("taken-down");
      try {
        expect(await waitUntilBlockingAny(observer, pid)).toBe(true);
      } finally {
        held.release(undefined);
      }
      expect(await writing).toMatchObject({ type: "written" });
      expect(await takingDown).toEqual(["withdrawn"]);
      expect(await placesOf(act)).toEqual([]);
    });

    const REMOVALS = ["withdrawn", "deleted"] as const;
    test.each(
      REMOVALS.flatMap((holding) =>
        REMOVALS.flatMap((waiting) =>
          (["the earlier", "the later"] as const).map((ends) => ({
            ends,
            holding,
            waiting,
          })),
        ),
      ),
    )(
      "two versions leaving at once take the places along: $ends is $holding, then the other $waiting",
      async ({ ends, holding, waiting }) => {
        const act = await storedAct();
        await act.loadLater();
        await write(act.act);
        const remove = async (
          how: (typeof REMOVALS)[number],
          publisherId: string,
          through?: ScopedDb,
        ) =>
          how === "withdrawn"
            ? await act.withdraw("taken-down", through, publisherId)
            : await act.removeVersion(publisherId, through);
        const order =
          ends === "the earlier"
            ? ([act.first, act.later] as const)
            : ([act.later, act.first] as const);
        // A withdrawal looks its row up in a transaction of its own.
        const held = heldBeforeCommit(holding === "withdrawn" ? 2 : 1);
        const one = remove(holding, order[0], held.through);
        const pid = await held.reached;
        const other = remove(waiting, order[1]);
        try {
          // Either it waits, or it has already gone past the first.
          await Promise.race([other, waitUntilBlockingAny(observer, pid)]);
        } finally {
          held.release(undefined);
        }
        await Promise.all([one, other]);
        expect(await placesOf(act.act)).toEqual([]);
      },
    );

    test.each(["the earlier", "the later"] as const)(
      "a place written between two versions leaving does not stay: %s leaves first",
      async (ends) => {
        const act = await storedAct();
        await act.loadLater();
        const order =
          ends === "the earlier"
            ? ([act.first, act.later] as const)
            : ([act.later, act.first] as const);
        const held = heldBeforeCommit(1);
        const one = act.removeVersion(order[0], held.through);
        const pid = await held.reached;
        const steps: Promise<unknown>[] = [one];
        try {
          // Each step ends, or waits for the first, before the next begins.
          for (const begin of [
            async () =>
              await ingestion(async (tx) => {
                // audit: skip - test row
                await tx.insert(legislationCorrectionPlaces).values({
                  ...act.act,
                  ordinal: 0,
                  numberKind: "money",
                  printed: "150 000",
                  wordsBefore: "at least",
                  wordsAfter: "EUR",
                  otherReadings: [{ language: "cs", reading: "125 000" }],
                });
              }),
            async () => await act.removeVersion(order[1]),
          ]) {
            const step = rejectionOrDone(begin());
            steps.push(step);
            await Promise.race([step, waitUntilBlockingAny(observer, pid)]);
          }
        } finally {
          held.release(undefined);
        }
        await Promise.all(steps);
        expect(await placesOf(act.act)).toEqual([]);
      },
    );

    test.each(["the import", "the deletion"] as const)(
      "an import beside a deletion ends without a deadlock: %s ends first",
      async (ends) => {
        const act = await storedAct();
        await write(act.act);
        const importFirst = ends === "the import";
        const held = heldBeforeCommit(1);
        const one = importFirst
          ? write(act.act, held.through)
          : act.removeVersion(act.first, held.through);
        const pid = await held.reached;
        const other = importFirst
          ? act.removeVersion(act.first)
          : write(act.act);
        try {
          expect(await waitUntilBlockingAny(observer, pid)).toBe(true);
        } finally {
          held.release(undefined);
        }
        await Promise.all([one, other]);
        expect(await placesOf(act.act)).toEqual([]);
      },
    );

    test("a correction stands before how to read the same place", async () => {
      const { act } = await storedAct();
      const reading = {
        ...PLACE,
        basis: {
          type: "reading",
          unit: "article",
          number: "150",
          value: "000 EUR",
        },
      } as const;
      await write(act, ingestion, [reading, UNCONFIRMED, PLACE]);
      expect(await placesOf(act)).toMatchObject([
        { corrected: "125 000", readUnit: null },
        { corrected: null, otherReadings: [{ language: "cs" }] },
        { corrected: null, otherReadings: null, readUnit: "article" },
      ]);
    });

    test("one of two versions leaving keeps the places", async () => {
      const act = await storedAct();
      await act.loadLater();
      await write(act.act);
      await act.withdraw("taken-down");
      expect(await placesOf(act.act)).toHaveLength(1);
      expect(await corrigendaOf(act.act)).toMatchObject([
        { state: "amount-or-date-placed" },
      ]);
      await act.withdraw("taken-down", ingestion, act.later);
      expect(await placesOf(act.act)).toEqual([]);
    });

    test.each(["the import", "a withdrawal"] as const)(
      "an import between two withdrawals leaves no place: %s ends first",
      async (ends) => {
        const act = await storedAct();
        await act.loadLater();
        const importFirst = ends === "the import";
        const held = heldBeforeCommit(importFirst ? 1 : 2);
        const one = importFirst
          ? write(act.act, held.through)
          : act.withdraw("taken-down", held.through);
        const pid = await held.reached;
        const others = importFirst
          ? [
              act.withdraw("taken-down"),
              act.withdraw("taken-down", ingestion, act.later),
            ]
          : [write(act.act), act.withdraw("taken-down", ingestion, act.later)];
        try {
          expect(await waitUntilBlockingAny(observer, pid)).toBe(true);
        } finally {
          held.release(undefined);
        }
        await Promise.all([one, ...others]);
        expect(await placesOf(act.act)).toEqual([]);
      },
    );

    test.each(["a withdrawal", "a place"] as const)(
      "%s written on an older snapshot is refused",
      async (written) => {
        const { act } = await storedAct();
        const error = await rejectionOf(
          db.transaction(
            async (tx) =>
              written === "a place"
                ? await tx.insert(legislationCorrectionPlaces).values({
                    ...act,
                    ordinal: 0,
                    numberKind: "money",
                    printed: "150 000",
                    wordsBefore: "at least",
                    wordsAfter: "EUR",
                    otherReadings: [{ language: "cs", reading: "125 000" }],
                  })
                : await tx
                    .update(legislationDocuments)
                    .set({
                      windowDisposition: "withdrawn",
                      windowDispositionBasis: "taken-down",
                    })
                    .where(eq(legislationDocuments.eli, act.eli)),
            { isolationLevel: "repeatable read" },
          ),
        );
        expect(String(Error.isError(error) ? error.cause : error)).toContain(
          "read committed",
        );
      },
    );

    test("every role that can withdraw or delete an act can erase its places", async () => {
      const roles = await db.execute<{ name: string; erases: boolean }>(
        sql`
          SELECT rolname AS name,
                 has_table_privilege(oid, 'public.legislation_correction_places', 'SELECT')
                 AND has_table_privilege(oid, 'public.legislation_correction_places', 'UPDATE')
                 AND has_table_privilege(oid, 'public.legislation_correction_places', 'DELETE')
                 AND has_table_privilege(oid, 'public.legislation_corrigenda', 'SELECT')
                 AND has_table_privilege(oid, 'public.legislation_corrigenda', 'UPDATE')
                 AND has_function_privilege(oid, to_regprocedure('public.lock_legislation_corrections(uuid, text, text)'), 'EXECUTE') AS erases
            FROM pg_roles
           WHERE NOT rolsuper
             AND (rolname LIKE 'stella%' OR rolname = current_user)
             AND (has_any_column_privilege(oid, 'public.legislation_documents', 'UPDATE')
                  OR has_table_privilege(oid, 'public.legislation_documents', 'DELETE'))`,
        "objects",
      );
      expect(roles.map(({ name }) => name)).toContain("stella_ingestion");
      expect(roles.filter(({ erases }) => !erases)).toEqual([]);

      // The writers' own role, and the owner a migration or repair runs as.
      for (const through of [ingestion, transactionScopedDb(db)]) {
        const withdrawn = await storedAct();
        await write(withdrawn.act);
        await withdrawn.withdraw("taken-down", through);
        expect(await placesOf(withdrawn.act)).toEqual([]);
        const deleted = await storedAct();
        await write(deleted.act);
        await deleted.removeVersion(deleted.first, through);
        expect(await placesOf(deleted.act)).toEqual([]);
      }
    });

    test("a withdrawal of many acts holds one act's lock at a time", async () => {
      const { act, loadAnother } = await storedAct();
      await loadAnother("second");
      await loadAnother("third");
      const { sourceId } = act;
      const rows = (
        await db
          .select({
            id: legislationDocuments.id,
            observedPayloadRevision: legislationDocuments.payloadRevision,
            observedSourceHash: legislationDocuments.sourceHash,
          })
          .from(legislationDocuments)
          .where(eq(legislationDocuments.sourceId, sourceId))
      ).map((row) => ({ ...row, sourceId, basis: "taken-down" as const }));
      expect(rows).toHaveLength(3);
      const held: number[] = [];
      const counting: ScopedDb = async (run) =>
        await ingestion(async (tx) => {
          const result = await run(tx);
          const [locks] = await tx.execute<{ acts: number }>(
            sql`
              SELECT count(*)::int AS acts
                FROM pg_locks
                JOIN legislation_documents AS act
                  ON act.source_id = ${sourceId}::uuid
                 AND ((classid::bigint << 32) | objid::bigint)
                   = hashtextextended('legislation-corrections:' || act.source_id::text || ':' || act.language || ':' || act.eli, 0)
               WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
            "objects",
          );
          held.push(locks?.acts ?? panic("no count"));
          return result;
        });
      const outcomes = await withdrawLegislationDocuments(
        rows,
        counting,
        await allocateLegislationObservation(sourceId, ingestion),
      );
      expect(outcomes.map(({ type }) => type)).toEqual(
        rows.map(() => "withdrawn"),
      );
      expect(Math.max(...held)).toBe(1);
      expect(held.filter((acts) => acts === 1)).toHaveLength(rows.length);
    });

    test("one language version's withdrawal leaves another's places", async () => {
      const first = await storedAct();
      const second = await storedAct();
      await write(first.act);
      await write(second.act);
      await first.withdraw("taken-down");
      expect(await placesOf(second.act)).toHaveLength(1);
    });

    test("a country that corrects in its text takes none, and its withdrawal never reaches the places", async () => {
      const { act, withdraw } = await storedAct("CZE");
      const error = await rejectionOf(write(act));
      expect(String(error)).toContain("corrects in its text");
      const withoutPlaces: ScopedDb = async (run) =>
        await transactionScopedDb(db)(async (tx) => {
          await tx.execute(
            sql`LOCK TABLE legislation_correction_places IN SHARE MODE`,
          );
          await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
          const result = await run(tx);
          const locks = await tx.execute<{ mode: string }>(
            sql`SELECT mode FROM pg_locks WHERE pid = pg_backend_pid() AND relation = 'legislation_correction_places'::regclass`,
            "objects",
          );
          expect(locks.map(({ mode }) => mode)).toEqual(["ShareLock"]);
          return result;
        });
      expect(await withdraw("taken-down", withoutPlaces)).toEqual([
        "withdrawn",
      ]);
      await db
        .delete(legislationDocuments)
        .where(eq(legislationDocuments.eli, act.eli));
    });

    test("the triggers know the countries the contract names", async () => {
      const beside = Object.entries(LEGISLATION_CORRECTIONS_BY_COUNTRY)
        .filter(([, where]) => where === "beside-text")
        .map(([country]) => country);
      const definitions = await db.execute<{ definition: string }>(
        sql`
          SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger
           WHERE tgname IN ('legislation_correction_places_withdrawn', 'legislation_correction_places_deleted')
          UNION ALL
          SELECT pg_get_functiondef('public.require_readable_act_for_correction_place()'::regprocedure)`,
        "objects",
      );
      expect(definitions).toHaveLength(3);
      for (const { definition } of definitions) {
        expect(countriesIn(definition)).toEqual(beside);
      }
      // The catalog prints a longer list in another form.
      await db.transaction(async (tx) => {
        await tx.execute(
          sql`CREATE TRIGGER corrections_two_countries AFTER DELETE ON legislation_documents FOR EACH ROW WHEN (OLD.country IN ('EU', 'GBR')) EXECUTE FUNCTION erase_legislation_correction_places()`,
        );
        const [two] = await tx.execute<{ definition: string }>(
          sql`SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE tgname = 'corrections_two_countries'`,
          "objects",
        );
        expect(countriesIn(two?.definition ?? "")).toEqual(["EU", "GBR"]);
        await tx.execute(
          sql`DROP TRIGGER corrections_two_countries ON legislation_documents`,
        );
      });
    });

    test.each([
      ["legislation_corrigenda_values", "state", CORRIGENDUM_STATES],
      [
        "legislation_correction_places_values",
        "number_kind",
        CORRECTION_NUMBER_KINDS,
      ],
      ["legislation_correction_places_values", "read_unit", READING_UNITS],
    ] as const)(
      "%s takes the values the contract names for %s",
      async (constraint, column, values) => {
        const [check] = await db.execute<{ definition: string }>(
          sql`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = ${constraint}`,
          "objects",
        );
        const list = new RegExp(
          String.raw`\b${column} = ANY \(ARRAY\[([^\]]*)\]`,
          "u",
        ).exec(check?.definition ?? "")?.[1];
        expect(
          [...(list ?? "").matchAll(/'([^']*)'/gu)].map(([, value]) => value),
        ).toEqual([...values]);
      },
    );

    test.each([legislationCorrigenda, legislationCorrectionPlaces])(
      "the public reader reaches neither list: %#",
      async (table) => {
        const asReader = async (
          act: (
            tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
          ) => Promise<unknown>,
        ) => {
          const error = await rejectionOf(
            db.transaction(async (tx) => {
              await tx.execute(sql`SET LOCAL ROLE stella_public_law_reader`);
              await act(tx);
            }),
          );
          return String(Error.isError(error) ? error.cause : error);
        };
        expect(
          await asReader(async (tx) => await tx.select().from(table).limit(1)),
        ).toContain("permission denied");
        expect(
          await asReader(
            async (tx) =>
              await tx.delete(table).where(sql`${table.eli} = 'none'`),
          ),
        ).toContain("permission denied");
      },
    );
  },
);
