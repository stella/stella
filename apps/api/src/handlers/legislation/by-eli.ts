import { panic } from "better-result";
import { asc, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import {
  type LegalAnswerBasis,
  WORDING_MISS,
} from "@stll/api-contract/legal-resolve";
import {
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_MESSAGE,
} from "@stll/api-contract/legislation-expression";
import type { LegislationInconsistentVersion } from "@stll/api-contract/legislation-expression";
import type { PublicCountrySurface } from "@stll/api-contract/public-country-capability";

import { allOf } from "@/api/db/predicates";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { projectInconsistentVersion } from "@/api/handlers/legislation/catalog-response";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import { status } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type LegalMiss,
  wordingBasis,
  type WordingMiss,
  wordingMiss,
  wordingMissMessage,
} from "@/api/lib/legal-search/legal-answer-basis";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  eligibleExpression,
  legalDayAt,
  legislationVersionRef,
  legislationVersionRow,
  opensAfter,
  promulgatedOnly,
  stillOpenOn,
  versionSortKey,
  windowAppliesOn,
} from "@/api/lib/legal-search/legislation-validity-window";
import { versionAstColumns } from "@/api/lib/legal-search/legislation-version-blocks";
import {
  selectInconsistentWindowVersions,
  selectPromulgatedOnlyVersion,
} from "@/api/lib/legal-search/legislation-window-gap";
import {
  batchWorkIdentifierCondition,
  legislationWorkIdentifierCondition,
} from "@/api/lib/legal-search/legislation-work-identifiers";
import { workIdentifierParam } from "@/api/lib/legal-search/work-identifier-param";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";

export const readStatuteByEliQuerySchema = v.object({
  eli: workIdentifierParam,
  language: v.optional(v.pipe(v.string(), v.minLength(2), v.maxLength(8))),
  asOf: v.optional(apiDateSchema),
});

type ReadStatuteByEliQuery = v.InferOutput<typeof readStatuteByEliQuerySchema>;

/**
 * Which Expression a Work-plus-date address names, or why it names none.
 *
 * The cases are not interchangeable: a caller who asked for a date the
 * corpus does not cover needs to hear that the act exists, a caller who
 * misspelled an ELI needs to hear that it does not, and a caller whose date
 * falls where the publisher's own dates contradict each other needs to hear
 * that, with the versions responsible, rather than that nothing covers it.
 *
 * `promulgated-only` answers a Work that holds no version of an applicable
 * kind with its text as promulgated: a text to read, never the text in force,
 * so a caller decides whether it may answer with it.
 */
export type StatuteExpressionResolution =
  | {
      type: "expression";
      id: SafeId<"legislationDocument">;
      asOf: string | null;
    }
  | {
      type: "promulgated-only";
      id: SafeId<"legislationDocument">;
      asOf: string | null;
    }
  | { type: "unknown-work"; basis: LegalAnswerBasis }
  | ({ type: "uncovered-date" } & WordingMiss)
  | {
      type: typeof LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT;
      basis: LegalAnswerBasis;
      versions: LegislationInconsistentVersion[];
    };

const documentRef = legislationVersionRef(legislationDocuments);

/**
 * The 404 body for a date the publisher's inconsistent windows leave without
 * an in-force reading: the shared message, a code to branch on, and the
 * versions responsible with their stated dates.
 */
const publisherWindowInconsistentBody = (
  versions: readonly LegislationInconsistentVersion[],
) => ({
  code: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
  message: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_MESSAGE,
  versions: versions.map(projectInconsistentVersion),
});

/**
 * Point-in-time resolution: the Expression of a Work that applied on a date.
 *
 * The identifier addresses the Work, the date picks the Expression. When more
 * than one window covers the date (an older open-ended consolidation the
 * publisher never closed), the latest opening wins, which is the same rule
 * the listing's current-version anti-join applies. Language is part of the
 * Work key, so it is ordered on rather than left to the planner when the
 * caller does not name one.
 *
 * A Work holding no version of an applicable kind answers `promulgated-only`
 * with its text as promulgated on any date that text's window covers; a date
 * before it stays uncovered.
 *
 * Exported because the HTTP read and the agent-facing statute tools address
 * statutes the same way: one implementation decides what an ELI plus a date
 * means, so a tool cannot resolve it differently from the reader.
 */
type WorkConditionsOptions = {
  tx: LegislationReadTransaction;
  query: { eli: string; language?: string | undefined };
  surface: PublicCountrySurface;
};

const workConditionsFor = async ({
  tx,
  query: { eli, language },
  surface,
}: WorkConditionsOptions): Promise<SQL[]> => {
  const identity = await legislationWorkIdentifierCondition(tx, eli);
  const conditions = [identity, publishedLegislationDocumentFor(surface)];
  if (language !== undefined) {
    conditions.push(eq(legislationDocuments.language, language));
  }
  return conditions;
};

/**
 * The newest consolidation of a Work by its ELI, whatever its validity window.
 *
 * A caller that wants the amendment history of a Work is not asking about
 * today: a repealed, expired or not-yet-effective act has no applicable
 * Expression and every one of its consolidations is still readable history.
 * So this deliberately ignores validity and answers with the latest window
 * the corpus holds, which is all a Work-walking read needs to establish the
 * Work key from. Every version counts, so a Work whose versions all have
 * inconsistent windows still has a history; an eligible one is preferred, so
 * the Work key comes from a version that can apply whenever one exists.
 */
export const resolveStatuteWorkVersion = async (
  query: { eli: string; language?: string | undefined },
  legislationDb: LegislationReadDb,
  surface: PublicCountrySurface,
): Promise<
  Extract<StatuteExpressionResolution, { type: "expression" | "unknown-work" }>
> =>
  await legislationDb(async (tx) => {
    const conditions = await workConditionsFor({ tx, query, surface });
    const [version] = await tx
      .select({ id: legislationDocuments.id })
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(allOf(conditions))
      .orderBy(
        desc(eligibleExpression(documentRef)),
        desc(versionSortKey(legislationDocuments.versionValidFrom)),
        asc(legislationDocuments.language),
        desc(legislationDocuments.id),
      )
      .limit(1);

    return version === undefined
      ? ({
          type: "unknown-work",
          basis: wordingBasis({ scope: query.eli }),
        } as const)
      : ({ type: "expression", id: version.id, asOf: null } as const);
  });

export const resolveStatuteExpression = async (
  query: ReadStatuteByEliQuery,
  legislationDb: LegislationReadDb,
  surface: PublicCountrySurface,
): Promise<StatuteExpressionResolution> =>
  await legislationDb(
    async (tx) =>
      await resolveStoredWording(tx, {
        workConditions: await workConditionsFor({ tx, query, surface }),
        scope: query.eli,
        date: query.asOf,
      }),
  );

const applicableExpression = (
  tx: LegislationReadTransaction,
  workConditions: SQL[],
  asOf: SQL,
) =>
  tx
    .select({
      id: legislationDocuments.id,
      asOf: sql<string>`${asOf}::text`.as("applied_day"),
    })
    .from(legislationDocuments)
    .innerJoin(
      legislationSources,
      eq(legislationSources.id, legislationDocuments.sourceId),
    )
    .where(allOf([...workConditions, windowAppliesOn(documentRef, asOf)]))
    .orderBy(
      desc(versionSortKey(legislationDocuments.versionValidFrom)),
      asc(legislationDocuments.language),
      desc(legislationDocuments.id),
    )
    .limit(1);

/** Citation saves need only successful readings. Resolve all distinct work
 * addresses together and return each selected document's gated AST columns. */
export const resolveStatuteExpressionBatch = async (
  addresses: readonly { country: string; eli: string; asOf: string }[],
  legislationDb: LegislationReadDb,
  surface: PublicCountrySurface,
) => {
  if (addresses.length === 0) {
    return [];
  }
  return await legislationDb(async (tx) => {
    const chosen = applicableExpression(
      tx,
      [
        batchWorkIdentifierCondition(sql`requested.eli`),
        eq(legislationDocuments.country, sql`requested.country`),
        publishedLegislationDocumentFor(surface),
      ],
      sql`requested."asOf"`,
    ).as("chosen");
    return await tx
      .select({
        ...versionAstColumns(),
        position: sql<number>`requested.position`,
        country: legislationDocuments.country,
        eli: legislationDocuments.eli,
        versionValidFrom: legislationDocuments.versionValidFrom,
      })
      .from(
        sql`jsonb_to_recordset(${JSON.stringify(addresses.map(({ eli, country, asOf }, position) => ({ eli, country, asOf, position })))}::text::jsonb) AS requested(eli text, country text, "asOf" date, position integer)`,
      )
      .innerJoinLateral(chosen, sql`true`)
      .innerJoin(legislationDocuments, eq(legislationDocuments.id, chosen.id))
      .limit(addresses.length);
  });
};

export const resolveStoredWording = async (
  tx: LegislationReadTransaction,
  {
    workConditions,
    scope,
    date,
  }: { workConditions: SQL[]; scope: string; date: string | undefined },
): Promise<StatuteExpressionResolution> => {
  const asOf =
    date === undefined ? legalDayAt(documentRef.country) : sql`${date}::date`;
  const [expression] = await applicableExpression(tx, workConditions, asOf);

  if (expression !== undefined) {
    return { type: "expression", ...expression } as const;
  }

  // Why nothing answers is decided before anything else: an inconsistent
  // publisher window is a stated gap, not a date the corpus lacks.
  const inconsistent = await selectInconsistentWindowVersions(tx, {
    conditions: workConditions,
    asOf,
  });
  const first = inconsistent.at(0);
  if (first !== undefined) {
    return {
      type: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
      basis: {
        ...wordingBasis({ scope, asOf: first.asOf }),
        completeness: "partial",
        sourceDocument: first.id,
      },
      versions: inconsistent
        .filter(
          (row) =>
            row.language === first.language &&
            row.sourceId === first.sourceId &&
            row.eli === first.eli,
        )
        .map(
          ({ asOf: _date, sourceId: _source, eli: _eli, ...version }) =>
            version,
        ),
    } as const;
  }

  const promulgated = await selectPromulgatedOnlyVersion(tx, {
    conditions: workConditions,
    asOf,
  });
  if (promulgated !== null) {
    return { type: "promulgated-only", ...promulgated } as const;
  }

  // Aggregate only on misses. A withdrawn row establishes identity but
  // contributes neither a date boundary nor a publisher statement.
  const d = legislationDocuments;
  const eligible = eligibleExpression(documentRef);
  const readable = sql`(${eligible} OR ${promulgatedOnly(legislationVersionRow(d))})`;

  const [history] = await tx
    .select({
      asOf: sql<string>`${asOf}::text`,
      sourceDocument: sql<string>`min(${d.id}::text)`,
      previousEndExclusive: sql<
        string | null
      >`max(${d.versionValidTo}) filter (where ${readable} and not ${stillOpenOn(documentRef, asOf)})::text`,
      nextStart: sql<
        string | null
      >`min(${d.versionValidFrom}) filter (where ${readable} and ${opensAfter(documentRef, asOf)})::text`,
    })
    .from(d)
    .innerJoin(legislationSources, eq(legislationSources.id, d.sourceId))
    .where(allOf(workConditions))
    .groupBy(d.sourceId, d.eli, d.language, d.country)
    .orderBy(asc(d.language), asc(d.sourceId), asc(d.eli))
    .limit(1);
  return history !== undefined
    ? { type: "uncovered-date", ...wordingMiss({ scope, ...history }) }
    : {
        type: "unknown-work",
        basis: wordingBasis({ scope, asOf: date }),
      };
};

export const statuteRefusal = (
  resolved: Exclude<
    StatuteExpressionResolution,
    { type: "expression" | "promulgated-only" }
  >,
) => {
  switch (resolved.type) {
    case "unknown-work":
      return {
        reason: "unknown_document",
        basis: resolved.basis,
        message: "Legislation document not found",
      } as const satisfies LegalMiss & { message: string };
    case "uncovered-date":
      return {
        reason: resolved.reason,
        basis: resolved.basis,
        message: wordingMissMessage(resolved),
      };
    case LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT:
      return {
        reason: WORDING_MISS.publisherWindowInconsistent,
        basis: resolved.basis,
        ...publisherWindowInconsistentBody(resolved.versions),
      };
    default:
      resolved satisfies never;
      return panic("Unhandled statute refusal");
  }
};

/** The unauthenticated point-in-time read: resolve, then project. */
export const readStatuteByEliHandler = async (
  query: ReadStatuteByEliQuery,
  legislationDb: LegislationReadDb,
) => {
  const resolved = await resolveStatuteExpression(
    query,
    legislationDb,
    "pages",
  );

  if (resolved.type !== "expression" && resolved.type !== "promulgated-only") {
    return status(404, statuteRefusal(resolved));
  }

  return await readPublicLegislationHandler(
    resolved.id,
    legislationDb,
    "pages",
    { asOf: resolved.asOf },
  );
};
