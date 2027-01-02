import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { statedUntilFields } from "@stll/api-contract/legislation-expression";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import type { LegalToday } from "@stll/api-contract/public-country-legal-day";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { wordingDayOf } from "@stll/api-contract/statute-version";
import { provisionAbsence } from "@stll/legal-ast/provision-preview";
import { isActMark } from "@stll/legal-ast/text-gap";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { provisionAnchorParam } from "@/api/handlers/legislation/provision-history";
import {
  projectProvisionPreview,
  provisionPreviewSuccessResponseSchema,
} from "@/api/handlers/legislation/reader-response";
import { status } from "@/api/http/status";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  documentMiss,
  provisionMiss,
  structureMiss,
} from "@/api/lib/legal-search/legal-answer-basis";
import {
  buildProvisionPreview,
  previewedLocation,
  previewVersionColumns,
} from "@/api/lib/legal-search/legislation-provision-preview";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  readVersionBlocks,
  versionAstColumns,
} from "@/api/lib/legal-search/legislation-version-blocks";
import { buildLegislationDocumentAppUrl } from "@/api/lib/legal-search/public-law-app-urls";
import {
  otherGapsResponse,
  projectOtherGaps,
} from "@/api/lib/legal-search/text-gap-response";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { legalNotFoundResponseSchema } from "@/api/lib/search/public-error-response";

const PREVIEW_READ_STEP = "provisionPreview.corpusAst";

/** A reader that says a provision is not there says which words are missing. */
const provisionPreviewMissSchema = v.object({
  ...legalNotFoundResponseSchema.entries,
  otherGaps: otherGapsResponse(LIMITS.legislationOtherTextGapsMax),
});

const config = {
  effect: "unverified",
  contract: "patch",
  response: {
    ...safePublicHandlerResponseSchemasWithStatusText(
      provisionPreviewSuccessResponseSchema,
    ),
    404: provisionPreviewMissSchema,
  },
  // A copy a browser keeps cannot be recalled, and the wording on record can
  // change: keep it briefly, and never reuse it once stale.
  cache: { kind: "public", maxAge: 300 },
  // Not a capability: a cacheable browser citation-preview read gated
  // by the public-law route hook, neither of
  // which the generic invoke path can honor. Agents read provision text
  // through `read_statute_provisions`, which is where the MCP contract lives.
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "public_indexing" },
  params: v.object({
    documentId: resourceIdSchema("legislationDocument"),
    anchor: provisionAnchorParam,
  }),
  query: v.object({
    citedAnchor: v.optional(provisionAnchorParam),
    /** The day the provision is read for; today when the reader names none. */
    asOf: v.optional(apiDateSchema),
  }),
} satisfies PublicHandlerConfig;

type ReadDocumentPreviewOptions = {
  documentId: SafeId<"legislationDocument">;
  /** ISO day the citation is read for, or null for today. */
  asOf: string | null;
  legislationDb: LegislationReadDb;
  today?: LegalToday;
};

type ReadProvisionPreviewOptions = ReadDocumentPreviewOptions & {
  anchor: string;
  citedAnchor: string | undefined;
};

/** Where in a consolidation's blocks a preview is read. */
type PreviewAt =
  | { type: "provision"; anchor: string; citedAnchor: string | undefined }
  /** A Work cited whole: from its first block, the one that titles it. */
  | { type: "document_root" };

/**
 * The blocks a citation preview shows, read from one consolidation.
 *
 * The caller addresses the consolidation it links to, so the wording shown
 * and the wording a click opens are the same text. Choosing a consolidation
 * by date belongs to the reads that own that decision (`by-eli`, the version
 * list, and the decision's own provision list), not here.
 */
const readPreviewAt = async (
  {
    asOf,
    documentId,
    legislationDb,
    today = legalToday,
  }: ReadDocumentPreviewOptions,
  at: PreviewAt,
) => {
  const [version] = await legislationDb(
    async (tx) =>
      await tx
        .select({ ...previewVersionColumns, ...versionAstColumns() })
        .from(legislationDocuments)
        .innerJoin(
          legislationSources,
          eq(legislationSources.id, legislationDocuments.sourceId),
        )
        .where(
          and(
            eq(legislationDocuments.id, documentId),
            publishedLegislationDocumentFor("pages"),
          ),
        )
        .limit(1),
  );

  if (version === undefined) {
    return status(404, documentMiss(documentId));
  }

  // Outside the transaction above: the AST lives in object storage.
  const structure = await readVersionBlocks({
    surface: "pages",
    row: version,
    legislationDb,
    step: PREVIEW_READ_STEP,
  });
  if (structure.type !== "blocks") {
    return status(404, structureMiss(documentId, structure.type));
  }
  const anchor =
    at.type === "provision"
      ? at.anchor
      : structure.blocks.find((block) => !isActMark(block))?.anchorId;
  if (anchor === undefined) {
    return status(404, documentMiss(documentId));
  }
  const citedAnchor = at.type === "provision" ? at.citedAnchor : undefined;
  const day = wordingDayOf(version, asOf ?? today(version.country));
  const preview = buildProvisionPreview({
    version,
    blocks: structure.blocks,
    anchor,
    citedAnchor,
    day,
  });

  if (preview.blocks.length === 0) {
    const absence = provisionAbsence(
      {
        blocks: structure.blocks,
        scheme: statuteAnchorSchemeFor(version.country),
      },
      anchor,
    );
    return status(404, {
      ...provisionMiss(documentId, anchor, absence),
      ...projectOtherGaps(absence.gaps, LIMITS.legislationOtherTextGapsMax),
    });
  }

  return projectProvisionPreview({
    ...preview,
    ...statedUntilFields(version),
    // The publisher's anchor grammar is the country's: a client reads the
    // blocks' list nesting off their anchors through it.
    country: version.country,
    url: buildLegislationDocumentAppUrl({
      country: version.country,
      documentId: version.id,
      eli: version.eli,
      slug: version.slug,
      version: version.versionValidFrom,
      ...previewedLocation(preview, day),
    }),
  });
};

export const readProvisionPreviewHandler = async ({
  documentId,
  anchor,
  citedAnchor,
  asOf,
  legislationDb,
  today = legalToday,
}: ReadProvisionPreviewOptions) =>
  await readPreviewAt(
    { asOf, documentId, legislationDb, today },
    { type: "provision", anchor, citedAnchor },
  );

/**
 * The preview of a Work cited whole (a CFR appendix), from the block that
 * titles it: its anchor is the publisher's own id, which no citation spells.
 */
export const readDocumentRootPreviewHandler = async (
  options: ReadDocumentPreviewOptions,
) => await readPreviewAt(options, { type: "document_root" });

const readProvisionPreview = createSafeBoundedPublicHandler(
  config,
  async function* ({ params: { documentId, anchor }, query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readProvisionPreviewHandler({
            documentId,
            anchor,
            citedAnchor: query.citedAnchor,
            asOf: query.asOf ?? null,
            legislationDb: legislationPublicReadDb,
          }),
      ),
    );

    return Result.ok(response);
  },
);

export default readProvisionPreview;
