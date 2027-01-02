import { panic } from "better-result";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import * as v from "valibot";

import { agentInputNormalization, normalizeCountry } from "@stll/agent-input";
import { apiDateSchema } from "@stll/api-contract/api-date";
import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import type { Block } from "@stll/legal-ast/document-ast";
import { provisionAbsence } from "@stll/legal-ast/provision-preview";
import type { ProvisionAbsence } from "@stll/legal-ast/provision-preview";

import { anyOf } from "@/api/db/predicates";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  publishedLegislationDocumentFor,
  redistributableLegislationVersionFor,
} from "@/api/lib/legal-search/legislation-redistribution";
import {
  legislationVersionRef,
  opensOn,
} from "@/api/lib/legal-search/legislation-validity-window";
import {
  readVersionBlocksBatch,
  versionAstColumns,
} from "@/api/lib/legal-search/legislation-version-blocks";
import { tPublicLawCountry } from "@/api/lib/legal-search/public-law-country";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";

/** One statute provision a matter cites, at the version applied. */
export const legislationMatterLinkItemSchema = v.strictObject({
  statuteId: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  provisionId: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  version: apiDateSchema,
  jurisdiction: v.pipe(
    tPublicLawCountry,
    v.metadata(
      agentInputNormalization({
        kind: "country",
        country: { spelling: "alpha-3" },
      }),
    ),
  ),
});
type MatterLinkProvisionRequest = {
  statuteId: string;
  provisionId: string;
  version: string;
  jurisdiction: string;
};

type MatterLinkProvisionResolution =
  | {
      status: "available";
      item: MatterLinkProvisionRequest;
      documentId: SafeId<"legislationDocument">;
    }
  | {
      status: "rejected";
      item: MatterLinkProvisionRequest;
      reason:
        | "not_found"
        | "out_of_jurisdiction"
        | "ambiguous_version"
        /**
         * The version is held, but gave no structure to look in, or lacks text
         * the provision may be in.
         */
        | "structure_unavailable";
    };

const versionKey = (
  item: Pick<
    MatterLinkProvisionRequest,
    "statuteId" | "jurisdiction" | "version"
  >,
) => JSON.stringify([item.statuteId, item.jurisdiction, item.version]);

type ResolveMatterLinkProvisionsOptions = {
  items: readonly MatterLinkProvisionRequest[];
  legislationDb: LegislationReadDb;
};

/** What a version answers about an anchor asked for. */
type AnchorAnswer = ProvisionAbsence["type"] | "printed";

const anchorAnswers = (
  blocks: readonly Block[],
  { anchors, country }: { anchors: readonly string[]; country: string },
): ReadonlyMap<string, AnchorAnswer> => {
  const scheme = statuteAnchorSchemeFor(country);
  const printed = new Set(blocks.map(({ anchorId }) => anchorId));
  return new Map(
    anchors.map((anchor) => [
      anchor,
      printed.has(anchor)
        ? "printed"
        : provisionAbsence({ blocks, scheme }, anchor).type,
    ]),
  );
};

/** Resolve corpus references before opening the tenant mutation transaction. */
export const resolveMatterLinkProvisions = async ({
  items,
  legislationDb,
}: ResolveMatterLinkProvisionsOptions): Promise<
  MatterLinkProvisionResolution[]
> => {
  const normalizedItems = items.map((item) => {
    const country = normalizeCountry(item.jurisdiction, {
      spelling: "alpha-3",
    });
    return country.ok ? { ...item, jurisdiction: country.value.alpha3 } : item;
  });
  const requests = [
    ...new Map(
      normalizedItems.map((item) => [
        JSON.stringify([
          item.statuteId,
          item.provisionId,
          item.version,
          item.jurisdiction,
        ]),
        item,
      ]),
    ).values(),
  ];
  const admitted = new Set<string>(PUBLIC_LEGISLATION_COUNTRIES);
  const candidates = requests.filter((item) => admitted.has(item.jurisdiction));
  if (candidates.length === 0) {
    return requests.map((item) => ({
      status: "rejected",
      item,
      reason: "out_of_jurisdiction",
    }));
  }

  const versions = [
    ...new Map(candidates.map((item) => [versionKey(item), item])).values(),
  ];
  const requestedAnchors = [
    ...new Set(candidates.map(({ provisionId }) => provisionId)),
  ];

  const documents = await legislationDb(async (tx) => {
    // Two matches prove ambiguity; additional languages or publishers cannot
    // increase the metadata transferred for a requested version.
    const ranked = tx
      .select({
        id: legislationDocuments.id,
        eli: legislationDocuments.eli,
        country: legislationDocuments.country,
        version: legislationDocuments.versionValidFrom,
        rank: sql<number>`row_number() OVER (
        PARTITION BY ${legislationDocuments.eli}, ${legislationDocuments.country}, ${legislationDocuments.versionValidFrom}
        ORDER BY ${legislationDocuments.id}
      )`.as("version_rank"),
      })
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(
        and(
          publishedLegislationDocumentFor("search"),
          anyOf(
            versions.map((item) =>
              and(
                eq(legislationDocuments.eli, item.statuteId),
                eq(legislationDocuments.country, item.jurisdiction),
                opensOn(
                  legislationVersionRef(legislationDocuments),
                  sql`${item.version}::date`,
                ),
              ),
            ),
          ),
        ),
      )
      .as("matter_link_versions");
    const read = await readBounded(
      tx
        .select({
          id: ranked.id,
          eli: ranked.eli,
          country: ranked.country,
          version: ranked.version,
        })
        .from(ranked)
        .where(lte(ranked.rank, 2)),
      versions.length * 2,
    );
    if (read.type === "overflow") {
      return panic(
        "A windowed matter-link version read exceeded its own bound",
      );
    }
    return read.rows;
  });

  const documentGroups = Map.groupBy(documents, (row) =>
    versionKey({
      statuteId: row.eli,
      jurisdiction: row.country,
      version: String(row.version),
    }),
  );
  const uniqueDocuments = [...documentGroups.values()].flatMap((rows) =>
    rows.length === 1 ? rows : [],
  );
  const anchorsByDocument = new Map<
    SafeId<"legislationDocument">,
    ReadonlyMap<string, AnchorAnswer> | null
  >();
  const countryOf = new Map(documents.map(({ country, id }) => [id, country]));
  if (uniqueDocuments.length > 0) {
    const read = await legislationDb(
      async (tx) =>
        await readBounded(
          tx
            .select(versionAstColumns())
            .from(legislationDocuments)
            .where(
              and(
                inArray(
                  legislationDocuments.id,
                  uniqueDocuments.map(({ id }) => id),
                ),
                redistributableLegislationVersionFor("search"),
                anyOf(
                  uniqueDocuments.map((row) =>
                    and(
                      eq(legislationDocuments.id, row.id),
                      opensOn(
                        legislationVersionRef(legislationDocuments),
                        sql`${row.version}::date`,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          uniqueDocuments.length,
        ),
    );
    if (read.type === "overflow") {
      return panic(
        "A primary-key AST set read exceeded its requested versions",
      );
    }
    // The canonical reader re-keys legacy duplicate anchors and batches any
    // Postgres fallback while keeping only two object payloads in flight.
    const versionsWithBlocks = await readVersionBlocksBatch({
      rows: read.rows,
      legislationDb,
      step: "matterLinkProvision.corpusAst",
      surface: "search",
      select: (structure, { id }) =>
        structure.type === "blocks"
          ? anchorAnswers(structure.blocks, {
              anchors: requestedAnchors,
              country:
                countryOf.get(id) ?? panic("A read version lost its country"),
            })
          : null,
    });
    for (const { id, value } of versionsWithBlocks) {
      anchorsByDocument.set(id, value);
    }
  }

  return requests.map((item): MatterLinkProvisionResolution => {
    if (!admitted.has(item.jurisdiction)) {
      return { status: "rejected", item, reason: "out_of_jurisdiction" };
    }
    const rows = documentGroups.get(versionKey(item));
    if (rows === undefined) {
      return { status: "rejected", item, reason: "not_found" };
    }
    if (rows.length > 1) {
      return { status: "rejected", item, reason: "ambiguous_version" };
    }
    const document = rows.at(0) ?? panic("A version group cannot be empty");
    const availableAnchors = anchorsByDocument.get(document.id);
    // The gated content read no longer serves a version its source withdrew.
    if (availableAnchors === undefined) {
      return { status: "rejected", item, reason: "not_found" };
    }
    if (availableAnchors === null) {
      return { status: "rejected", item, reason: "structure_unavailable" };
    }
    const answer =
      availableAnchors.get(item.provisionId) ??
      panic("A requested provision was not looked up");
    switch (answer) {
      case "printed":
        return { status: "available", item, documentId: document.id };
      case "absent":
        return { status: "rejected", item, reason: "not_found" };
      case "unknown":
        return { status: "rejected", item, reason: "structure_unavailable" };
      default:
        answer satisfies never;
        return panic("Unhandled provision answer");
    }
  });
};
