import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  isPublicCountry,
  type PublicCountrySurface,
} from "@stll/api-contract/public-country-capability";
import { legalDayTimeZone } from "@stll/api-contract/public-country-legal-day";
import { statuteCitedBy } from "@stll/api-contract/statute-citation-tracking";
import { hasReadableAst } from "@stll/legal-ast/document-ast";
import {
  DOCUMENT_WINDOW_KIND,
  type DocumentWindowKind,
  WHOLE_DOCUMENT_WINDOW,
  windowDocumentText,
} from "@stll/legal-ast/document-window";
import { SERVER_RENDER_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window-budget";
import { todayFor } from "@stll/time";

import {
  caseLawStatuteCitationCountState,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { readAmendmentAddresses } from "@/api/handlers/legislation/amendment-addresses";
import {
  statuteCitationCaseCount,
  statuteCitationCountStateJoin,
} from "@/api/handlers/legislation/citation-count";
import { readerOwnedLegislationSlug } from "@/api/handlers/legislation/reader-address";
import {
  projectStatuteAmendments,
  projectStatuteReader,
} from "@/api/handlers/legislation/reader-response";
import { status } from "@/api/http/status";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { documentMiss } from "@/api/lib/legal-search/legal-answer-basis";
import {
  AMENDMENTS_NOT_TRACKED,
  LEGISLATION_AMENDMENT_PAGE_MAX,
  readLegislationAmendments,
  readLegislationAmendmentSnapshot,
} from "@/api/lib/legal-search/legislation-amendments";
import { legislationDocumentStatusToday } from "@/api/lib/legal-search/legislation-current-version";
import { legislationExpressionLabelColumns } from "@/api/lib/legal-search/legislation-expression-label";
import {
  derivedAiLegislationSource,
  publishedLegislationDocumentFor,
} from "@/api/lib/legal-search/legislation-redistribution";
import {
  readVersionAst,
  readVersionText,
  versionAstColumns,
  versionTextColumns,
} from "@/api/lib/legal-search/legislation-version-blocks";
import { runPublicRead } from "@/api/lib/legal-search/public-read-timeout";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { PUBLIC_CORPUS_ROUTE_POLICY } from "@/api/public-corpus-policy";

/**
 * Read one legislation document for display. Prefers canonical text/AST
 * from object storage when enabled, falling back to the Postgres columns
 * (mirrors case-law read-by-id). Full text is read only when the AST is
 * unusable. The corpus tables are global, so the same read serves the
 * authenticated route, the public reader and agent tools; the caller passes
 * the database handle its own boundary allows. `metadata` is an open JSONB
 * bag filled from whatever the publisher shipped, so it is never projected.
 *
 * `window` bounds the document a read carries: `head` is what a page
 * rendered on a server reads (see `SERVER_RENDER_DOCUMENT_WINDOW`), and it
 * leaves out `sections`, a second copy of the text the reader never shows.
 */
export const readPublicLegislationHandler = async (
  documentId: SafeId<"legislationDocument">,
  legislationDb: LegislationReadDb,
  surface: PublicCountrySurface,
  {
    window = DOCUMENT_WINDOW_KIND.whole,
    asOf = null,
  }: { window?: DocumentWindowKind; asOf?: string | null } = {},
) => {
  const isWholeWindow = window === DOCUMENT_WINDOW_KIND.whole;
  const loaded = await legislationDb(async (tx) => {
    const [document] = await tx
      .select({
        // `id` first, as the response has always carried it; the Postgres
        // payload copies it brings along are only projected for a row
        // object storage does not serve, since for a large code they are
        // megabytes the reader would discard.
        ...versionAstColumns(),
        ...versionTextColumns(),
        sourceId: legislationDocuments.sourceId,
        eli: legislationDocuments.eli,
        slug: readerOwnedLegislationSlug(legislationDocuments),
        title: legislationDocuments.title,
        country: legislationDocuments.country,
        language: legislationDocuments.language,
        documentType: legislationDocuments.documentType,
        status: legislationDocumentStatusToday,
        effectiveDate: legislationDocuments.effectiveDate,
        versionValidFrom: legislationDocuments.versionValidFrom,
        versionValidTo: legislationDocuments.versionValidTo,
        ...legislationExpressionLabelColumns,
        // Head reads always project `sections: null`, so avoid transferring
        // potentially megabyte-sized section JSONB payloads from Postgres.
        sections: isWholeWindow
          ? legislationDocuments.sections
          : sql<null>`null`,
        sourceUrl: legislationDocuments.sourceUrl,
        documentUrl: legislationDocuments.documentUrl,
        createdAt: legislationDocuments.createdAt,
        updatedAt: legislationDocuments.updatedAt,
        citationCaseCount: statuteCitationCaseCount.as("citation_case_count"),
        // Whether the publisher permits AI use of this wording, read off
        // the joined source in the same row rather than by a second query.
        // Displaying source wording and feeding it to a model are separate
        // permissions, so a reader that only renders the text ignores this
        // while an agent read withholds the text when it is false.
        allowsDerivedAi: derivedAiLegislationSource,
        inlineScriptVersion: legislationDocuments.inlineScriptVersion,
      })
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .leftJoin(caseLawStatuteCitationCountState, statuteCitationCountStateJoin)
      .where(
        and(
          eq(legislationDocuments.id, documentId),
          publishedLegislationDocumentFor(surface),
        ),
      )
      .limit(1);

    // The published-read filter admits public countries only, so a row outside
    // the list is as unpublished as a missing one.
    if (!document || !isPublicCountry(document.country)) {
      return null;
    }

    const { country } = document;
    const work = {
      sourceId: document.sourceId,
      eli: document.eli,
      language: document.language,
    };
    const snapshot = await readLegislationAmendmentSnapshot(tx, work);
    if (snapshot === null) {
      return { document, pendingChanges: AMENDMENTS_NOT_TRACKED };
    }
    const page = await readLegislationAmendments(tx, {
      work,
      direction: "incoming",
      limit: LEGISLATION_AMENDMENT_PAGE_MAX,
      effectiveAfter: todayFor(legalDayTimeZone(country)).toString(),
    });
    const addresses = await readAmendmentAddresses(
      tx,
      page.items.map((row) => row.amendingEli),
      document.language,
    );
    return {
      document,
      pendingChanges: projectStatuteAmendments({ page, snapshot, addresses }),
    };
  });

  if (loaded === null) {
    const miss = documentMiss(documentId);
    return status(404, { ...miss, basis: { ...miss.basis, asOf } });
  }
  const { document, pendingChanges } = loaded;

  const {
    sourceId: _sourceId,
    astS3Key,
    textS3Key,
    documentAst: pgAst,
    fulltext: pgText,
    citationCaseCount,
    inlineScriptVersion,
    ...stored
  } = document;
  const rest = {
    ...stored,
    ...(surface === "search" ? { inlineScriptVersion } : {}),
    citedBy: statuteCitedBy(stored.country, citationCaseCount),
  };

  const storedAst = await readVersionAst({
    surface,
    row: { id: documentId, astS3Key, documentAst: pgAst },
    legislationDb,
    step: "readLegislation.corpusAst",
  });
  // A structure no reader can read is answered as none, beside the version's
  // own text, as the route documents. A caller looking for one provision
  // reads `readVersionBlocks`, which keeps the two apart.
  const documentAst = storedAst.unwrapOr(null);

  const readable = hasReadableAst(documentAst) ? documentAst : null;
  const fulltext =
    readable !== null
      ? null
      : await readVersionText({
          surface,
          row: { id: documentId, textS3Key, fulltext: pgText },
          legislationDb,
          step: "readLegislation.corpusText",
        });

  if (window === DOCUMENT_WINDOW_KIND.whole) {
    return projectStatuteReader(
      {
        ...rest,
        pendingChanges,
        documentAst,
        fulltext,
        documentWindow: WHOLE_DOCUMENT_WINDOW,
      },
      asOf,
    );
  }
  const windowed = windowDocumentText(
    { documentAst: readable, fulltext },
    SERVER_RENDER_DOCUMENT_WINDOW,
  );
  return projectStatuteReader(
    {
      ...rest,
      sections: null,
      pendingChanges,
      // An unusable AST (empty or absent) carries no text to bound.
      documentAst: windowed.documentAst ?? documentAst,
      fulltext: windowed.fulltext,
      documentWindow: windowed.documentWindow,
    },
    asOf,
  );
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one legislation document from the stella corpus by id: its ELI, " +
    "title, country, language, document type, status, effective and " +
    "version-validity dates, source links, and parsed structure. Full text " +
    "is returned only when the parsed structure is missing or unusable, and " +
    "is null otherwise. Only documents from sources cleared for " +
    "redistribution are returned; anything else reads as not found.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "read_statute" },
  access: "read",
  params: v.object({ documentId: resourceIdSchema("legislationDocument") }),
} satisfies HandlerConfig;

/** The member statute read; `read` is injectable for tests. */
export const createCorpusStatuteRead = (read = readPublicLegislationHandler) =>
  createSafeRootHandler(config, async function* ({ params: { documentId } }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          // The public statute read's work, under its budget.
          await runPublicRead(
            {
              label: "GET /legislation/corpus/:documentId",
              corpusClass:
                PUBLIC_CORPUS_ROUTE_POLICY["GET /law/statutes/:documentId"],
            },
            async () =>
              await read(documentId, legislationPublicReadDb, "pages"),
          ),
      ),
    );
    return Result.ok(response);
  });

export default createCorpusStatuteRead();
