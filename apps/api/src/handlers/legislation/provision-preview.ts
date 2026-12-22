import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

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
  structureMiss,
} from "@/api/lib/legal-search/legal-answer-basis";
import {
  buildProvisionPreview,
  previewVersionColumns,
} from "@/api/lib/legal-search/legislation-provision-preview";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import { wordingDayOf } from "@/api/lib/legal-search/legislation-validity-window";
import {
  readVersionBlocks,
  versionAstColumns,
} from "@/api/lib/legal-search/legislation-version-blocks";
import { legalToday } from "@/api/lib/legal-search/provision-wording-day";
import type { LegalToday } from "@/api/lib/legal-search/provision-wording-day";
import { buildLegislationDocumentAppUrl } from "@/api/lib/legal-search/public-law-app-urls";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { legalNotFoundResponseSchema } from "@/api/lib/search/public-error-response";

const PREVIEW_READ_STEP = "provisionPreview.corpusAst";

const config = {
  effect: "unverified",
  contract: "patch",
  response: {
    ...safePublicHandlerResponseSchemasWithStatusText(
      provisionPreviewSuccessResponseSchema,
    ),
    404: legalNotFoundResponseSchema,
  },
  cache: { kind: "public", maxAge: 3600, swr: 86_400 },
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
  }),
} satisfies PublicHandlerConfig;

type ReadDocumentPreviewOptions = {
  documentId: SafeId<"legislationDocument">;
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
  { documentId, legislationDb, today = legalToday }: ReadDocumentPreviewOptions,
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
    at.type === "provision" ? at.anchor : structure.blocks.at(0)?.anchorId;
  if (anchor === undefined) {
    return status(404, documentMiss(documentId));
  }
  const citedAnchor = at.type === "provision" ? at.citedAnchor : undefined;
  const preview = buildProvisionPreview({
    version,
    blocks: structure.blocks,
    anchor,
    citedAnchor,
    day: wordingDayOf({
      versionValidTo: version.versionValidTo,
      today: today(version.country),
    }),
  });

  if (preview.blocks.length === 0) {
    return status(404, documentMiss(documentId, anchor));
  }

  return projectProvisionPreview({
    ...preview,
    // The publisher's anchor grammar is the country's: a client reads the
    // blocks' list nesting off their anchors through it.
    country: version.country,
    url: buildLegislationDocumentAppUrl({
      country: version.country,
      documentId: version.id,
      eli: version.eli,
      slug: version.slug,
      version: version.versionValidFrom,
      anchor: citedAnchor ?? anchor,
    }),
  });
};

export const readProvisionPreviewHandler = async ({
  documentId,
  anchor,
  citedAnchor,
  legislationDb,
  today = legalToday,
}: ReadProvisionPreviewOptions) =>
  await readPreviewAt(
    { documentId, legislationDb, today },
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
            legislationDb: legislationPublicReadDb,
          }),
      ),
    );

    return Result.ok(
      "blocks" in response ? projectProvisionPreview(response) : response,
    );
  },
);

export default readProvisionPreview;
