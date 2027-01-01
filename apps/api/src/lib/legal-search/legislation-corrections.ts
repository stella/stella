import { isPanic, panic, Result, TaggedError } from "better-result";
import { and, eq, inArray, ne, sql } from "drizzle-orm";

import {
  CORRECTION_KIND_IS_AMOUNT_OR_DATE,
  type CorrectionNumberKind,
  type CorrigendumState,
  LEGISLATION_CORRECTIONS_BY_COUNTRY,
  type OtherLanguageReading,
  type PrintedNumberReading,
} from "@stll/api-contract/legislation-corrections";
import {
  canonicalizePublicCountry,
  isPublicCountry,
} from "@stll/api-contract/public-country-capability";
import type { PrintedPlace } from "@stll/legal-ast/printed-place";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  legislationCorrectionPlaces,
  legislationCorrigenda,
  legislationDocuments,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockLegislationCorrections,
  lockLegislationVersionRows,
} from "@/api/lib/db/aggregate-lock";
import {
  abortTransaction,
  transactionResult,
} from "@/api/lib/db/transaction-abort";
import {
  transitionScopedBatch,
  transitionUpsertBatch,
} from "@/api/lib/db/transitions";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { CORRIGENDUM_TRANSITIONS } from "@/api/lib/legal-search/corrigendum-transitions";

/** One act in one language, across every version of it that is stored. */
export type CorrectedAct = {
  sourceId: SafeId<"legislationSource">;
  eli: string;
  language: string;
};

/** A corrigendum as its publisher lists it, before its text is read. */
export type ListedCorrigendum = {
  /** The publisher's own number of the corrigendum. */
  corrigendum: string;
  /** ISO day; null where the publisher states none. */
  publishedOn: string | null;
  url: string;
};

export type LegislationCorrigendumInput = ListedCorrigendum & {
  state: CorrigendumState;
};

export type LegislationCorrectionPlaceInput = PrintedPlace & {
  numberKind: CorrectionNumberKind;
  anchor: string | null;
  basis:
    | {
        type: "corrigendum";
        corrigendum: string;
        corrected: string;
        /** The whole words the corrigendum puts there; null if unread. */
        phrase: string | null;
      }
    | { type: "other-languages"; readings: readonly OtherLanguageReading[] }
    | ({ type: "reading" } & PrintedNumberReading);
};

/** Whether the country's publisher corrects an act beside its text. */
const correctsBesideText = (country: string): boolean => {
  const canonical = canonicalizePublicCountry(country);
  return (
    isPublicCountry(canonical) &&
    LEGISLATION_CORRECTIONS_BY_COUNTRY[canonical] === "beside-text"
  );
};

/** One edition's list; the longest annex table has fewer numbers than this. */
const CORRECTION_ROWS_PER_ACT_MAX = 5000;
const INSERT_ROWS = 500;
/** What stands first where several concern one place: what was corrected. */
const BASIS_ORDER = {
  corrigendum: 0,
  "other-languages": 1,
  reading: 2,
} as const satisfies Record<
  LegislationCorrectionPlaceInput["basis"]["type"],
  number
>;

/** Another writer changed these after they were read here; nothing is kept. */
export class StaleCorrigendumError extends TaggedError(
  "StaleCorrigendumError",
)<{ message: string; corrigenda: readonly string[] }> {}

/** Refused inside `transactionResult`, a stale write is rolled back whole. */
const refuseOvertaken = (
  corrigenda: readonly string[],
): Result<void, StaleCorrigendumError> =>
  corrigenda.length === 0
    ? Result.ok()
    : Result.err(
        new StaleCorrigendumError({
          message: `Corrigenda changed while they were written: ${corrigenda.join(", ")}`,
          corrigenda,
        }),
      );

const correctionsOf = ({ sourceId, eli, language }: CorrectedAct) =>
  and(
    eq(legislationCorrigenda.sourceId, sourceId),
    eq(legislationCorrigenda.eli, eli),
    eq(legislationCorrigenda.language, language),
  );

/** Under `lockLegislationCorrections`: what is known is read, then written. */
const upsertCorrigendaTx = async (
  tx: Transaction,
  act: CorrectedAct,
  corrigenda: readonly LegislationCorrigendumInput[],
): Promise<Result<void, StaleCorrigendumError>> => {
  if (corrigenda.length === 0) {
    return Result.ok();
  }
  const { sourceId, eli, language } = act;
  const before = new Map(
    (
      await tx
        .select({
          corrigendum: legislationCorrigenda.corrigendum,
          publishedOn: legislationCorrigenda.publishedOn,
          state: legislationCorrigenda.state,
          url: legislationCorrigenda.url,
        })
        .from(legislationCorrigenda)
        .where(correctionsOf(act))
    ).map((row) => [row.corrigendum, row]),
  );
  const values = corrigenda.flatMap(
    ({ corrigendum, publishedOn, state, url }) => {
      const known = before.get(corrigendum);
      // What is known is never replaced by a list that does not say it.
      const row = {
        corrigendum,
        publishedOn: publishedOn ?? known?.publishedOn ?? null,
        url,
        state: state === "not-read" && known ? known.state : state,
      };
      return known?.state === row.state &&
        known.publishedOn === row.publishedOn &&
        known.url === row.url
        ? []
        : [{ sourceId, eli, language, ...row }];
    },
  );
  const written = await Result.tryPromise({
    try: async () =>
      await transitionUpsertBatch({
        tx,
        spec: CORRIGENDUM_TRANSITIONS,
        values,
        // audit: skip - background corpus import of public publisher data
        recordTransitionAuditEvent: () => undefined,
      }),
    catch: (cause) => cause,
  });
  // A refused move can be another writer's row: that one is named below. After
  // a failed statement the transaction answers nothing more.
  if (written.isErr() && !isPanic(written.error)) {
    return abortTransaction(written.error);
  }
  const added = values.flatMap(({ corrigendum }) =>
    before.has(corrigendum) ? [] : [corrigendum],
  );
  // A row this transaction inserted carries its own start as `recorded_at`.
  const overtaken = await tx
    .select({ corrigendum: legislationCorrigenda.corrigendum })
    .from(legislationCorrigenda)
    .where(
      and(
        correctionsOf(act),
        inArray(legislationCorrigenda.corrigendum, added),
        ne(legislationCorrigenda.recordedAt, sql`now()`),
      ),
    );
  const current = refuseOvertaken(
    overtaken.map(({ corrigendum }) => corrigendum),
  );
  return current.isOk() && written.isErr()
    ? abortTransaction(written.error)
    : current;
};

/**
 * Record corrigenda the publisher lists, before anything of their text is
 * read. Repeatable, and it changes no state: what was read is written with
 * the act's whole list, by `replaceLegislationCorrections`. Needs no stored
 * version of the act.
 */
export const recordLegislationCorrigenda = async ({
  db,
  corrigenda,
  ...act
}: CorrectedAct & {
  db: ScopedDb;
  corrigenda: readonly ListedCorrigendum[];
}): Promise<Result<void, StaleCorrigendumError>> =>
  await transactionResult(db, async (tx) => {
    await lockActiveCorpusProjectionSourceByIdTx(tx, {
      family: "legislation",
      sourceId: act.sourceId,
    });
    await lockLegislationCorrections(tx, act);
    return await upsertCorrigendaTx(
      tx,
      act,
      corrigenda.map(({ corrigendum, publishedOn, url }) => ({
        corrigendum,
        publishedOn,
        url,
        state: "not-read",
      })),
    );
  });

export type ReplaceLegislationCorrectionsOutcome =
  | {
      type: "written";
      corrigenda: number;
      places: number;
    }
  /** No version of the act in this language is stored and not withdrawn. */
  | { type: "no-readable-version" };

/** Whether a state denies, or claims, a placed amount or date the list shows. */
const stateContradictsPlaces = (
  state: LegislationCorrigendumInput["state"],
  hasPlacedAmountOrDate: boolean,
): boolean => {
  switch (state) {
    case "amount-or-date-placed":
      return !hasPlacedAmountOrDate;
    case "not-read":
    case "no-amount-or-date":
      return hasPlacedAmountOrDate;
    case "amount-or-date-unplaced":
    case "read-in-part":
      return false;
    default:
      state satisfies never;
      return panic("Unhandled state of a corrigendum");
  }
};

/**
 * Places name corrigenda their act's list does not have, or has unread or
 * without a day. Nothing of the act is written.
 */
export class UnlistedCorrigendaError extends TaggedError(
  "UnlistedCorrigendaError",
)<{
  message: string;
  eli: string;
  language: string;
  corrigenda: readonly string[];
}> {}

/** The corrigenda for which the list places an amount or a date. */
const placedAmountsAndDates = (
  places: readonly LegislationCorrectionPlaceInput[],
): ReadonlySet<string> =>
  new Set(
    places.flatMap(({ basis, numberKind }) =>
      basis.type === "corrigendum" &&
      CORRECTION_KIND_IS_AMOUNT_OR_DATE[numberKind]
        ? [basis.corrigendum]
        : [],
    ),
  );

/** Asked before the transaction opens. */
const refuseUnlisted = (
  act: CorrectedAct,
  corrigenda: readonly LegislationCorrigendumInput[],
  places: readonly LegislationCorrectionPlaceInput[],
): Result<void, UnlistedCorrigendaError> => {
  const read = new Set(
    corrigenda.flatMap(({ corrigendum, publishedOn, state }) =>
      publishedOn === null || state === "not-read" ? [] : [corrigendum],
    ),
  );
  const unlisted = new Set(
    places.flatMap(({ basis }) =>
      basis.type === "corrigendum" && !read.has(basis.corrigendum)
        ? [basis.corrigendum]
        : [],
    ),
  );
  if (unlisted.size === 0) {
    return Result.ok();
  }
  const names = [...unlisted];
  return Result.err(
    new UnlistedCorrigendaError({
      message: `A corrected place of ${act.eli} (${act.language}) names no read and dated corrigendum of its list: ${names.join(", ")}`,
      eli: act.eli,
      language: act.language,
      corrigenda: names,
    }),
  );
};

/** A list that contradicts itself is a defect of its writer. */
const assertListIsConsistent = (
  corrigenda: readonly LegislationCorrigendumInput[],
  places: readonly LegislationCorrectionPlaceInput[],
) => {
  for (const { basis, printed } of places) {
    if (
      basis.type === "other-languages" &&
      (basis.readings.length === 0 ||
        basis.readings.some(
          ({ language, reading }) =>
            language.trim() === "" || reading.trim() === "",
        ))
    ) {
      panic("A place without a corrigendum states no other reading", {
        printed,
      });
    }
  }
  const placed = placedAmountsAndDates(places);
  for (const { corrigendum, state } of corrigenda) {
    if (stateContradictsPlaces(state, placed.has(corrigendum))) {
      panic("A corrigendum's state contradicts its list of places", {
        corrigendum,
        state,
      });
    }
  }
};

const basisColumns = (
  basis: LegislationCorrectionPlaceInput["basis"],
): Partial<typeof legislationCorrectionPlaces.$inferInsert> => {
  switch (basis.type) {
    case "corrigendum":
      return {
        corrigendum: basis.corrigendum,
        corrected: basis.corrected,
        correctedPhrase: basis.phrase,
      };
    case "other-languages":
      return { otherReadings: [...basis.readings] };
    case "reading":
      return {
        readUnit: basis.unit,
        readNumber: basis.number,
        readValue: basis.value,
      };
    default:
      basis satisfies never;
      return panic("Unhandled basis of a corrected place");
  }
};

/**
 * Write one act's corrections in one language, after its text is stored: the
 * corrigenda are added to those recorded, and the list of places replaces the
 * one before; a corrigendum whose places the new list no longer gives is one
 * with a change whose place is not known. Repeatable. An act that is withdrawn, or not stored, takes no
 * places: their words are a piece of its text.
 *
 * A place need not be found in the text to be stored. Every read looks it up
 * again, so one that is not found is stated nowhere and reported.
 */
export const replaceLegislationCorrections = async ({
  db,
  corrigenda,
  places,
  ...act
}: CorrectedAct & {
  db: ScopedDb;
  corrigenda: readonly LegislationCorrigendumInput[];
  places: readonly LegislationCorrectionPlaceInput[];
}): Promise<
  Result<
    ReplaceLegislationCorrectionsOutcome,
    StaleCorrigendumError | UnlistedCorrigendaError
  >
> => {
  if (
    places.length > CORRECTION_ROWS_PER_ACT_MAX ||
    corrigenda.length > CORRECTION_ROWS_PER_ACT_MAX
  ) {
    return panic("Too many corrections for one act");
  }
  const listed = refuseUnlisted(act, corrigenda, places);
  if (listed.isErr()) {
    return Result.err(listed.error);
  }
  assertListIsConsistent(corrigenda, places);
  const { sourceId, eli, language } = act;
  return await transactionResult(db, async (tx) => {
    // The source before the version, as every legislation writer locks them.
    await lockActiveCorpusProjectionSourceByIdTx(tx, {
      family: "legislation",
      sourceId,
    });
    const versions = await tx
      .select({ id: legislationDocuments.id })
      .from(legislationDocuments)
      .where(
        and(
          eq(legislationDocuments.sourceId, sourceId),
          eq(legislationDocuments.eli, eli),
          eq(legislationDocuments.language, language),
        ),
      );
    const ids = versions.map(({ id }) => id);
    await lockLegislationVersionRows(tx, ids);
    await lockLegislationCorrections(tx, act);
    // Read under the lock: a withdrawal that came first has committed by now.
    const readable = (
      await tx
        .select({ country: legislationDocuments.country })
        .from(legislationDocuments)
        .where(
          and(
            inArray(legislationDocuments.id, ids),
            ne(legislationDocuments.windowDisposition, "withdrawn"),
          ),
        )
        .limit(1)
    ).at(0);
    if (readable === undefined) {
      return Result.ok({ type: "no-readable-version" } as const);
    }
    if (!correctsBesideText(readable.country)) {
      return panic("Corrections given for a country that corrects in its text");
    }
    const recorded = await upsertCorrigendaTx(tx, act, corrigenda);
    if (recorded.isErr()) {
      return Result.err(recorded.error);
    }
    // audit: skip - background corpus import of public publisher data
    await tx
      .delete(legislationCorrectionPlaces)
      .where(
        and(
          eq(legislationCorrectionPlaces.sourceId, sourceId),
          eq(legislationCorrectionPlaces.eli, eli),
          eq(legislationCorrectionPlaces.language, language),
        ),
      );
    const rows = places
      .toSorted((a, b) => BASIS_ORDER[a.basis.type] - BASIS_ORDER[b.basis.type])
      .map(
        (
          { basis, before, after, printed, numberKind, anchor },
          ordinal,
        ): typeof legislationCorrectionPlaces.$inferInsert => ({
          sourceId,
          eli,
          language,
          ordinal,
          numberKind,
          printed,
          wordsBefore: before,
          wordsAfter: after,
          anchor,
          ...basisColumns(basis),
        }),
      );
    for (let start = 0; start < rows.length; start += INSERT_ROWS) {
      // db-await-in-loop: one act's list, in statements of bounded size
      // audit: skip - background corpus import of public publisher data
      await tx
        .insert(legislationCorrectionPlaces)
        .values(rows.slice(start, start + INSERT_ROWS));
    }
    const placed = placedAmountsAndDates(places);
    const claimed = await tx
      .select({ corrigendum: legislationCorrigenda.corrigendum })
      .from(legislationCorrigenda)
      .where(
        and(
          correctionsOf(act),
          eq(legislationCorrigenda.state, "amount-or-date-placed"),
        ),
      );
    const unplaced = claimed.filter(
      ({ corrigendum }) => !placed.has(corrigendum),
    );
    const moved = await transitionScopedBatch({
      tx,
      spec: CORRIGENDUM_TRANSITIONS,
      identities: unplaced.map(({ corrigendum }) => ({
        corrigendum,
        sourceId,
        eli,
        language,
      })),
      options: {
        from: ["amount-or-date-placed"],
        to: "amount-or-date-unplaced",
      },
      // audit: skip - background corpus import of public publisher data
      recordTransitionAuditEvent: () => undefined,
    });
    const done = new Set(moved.map(({ identity }) => identity["corrigendum"]));
    return refuseOvertaken(
      unplaced.flatMap(({ corrigendum }) =>
        done.has(corrigendum) ? [] : [corrigendum],
      ),
    ).map(
      () =>
        ({
          type: "written",
          corrigenda: corrigenda.length,
          places: rows.length,
        }) as const,
    );
  });
};
