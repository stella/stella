import { panic, TaggedError } from "better-result";
import type * as v from "valibot";

import { decisionBodyAllowsDerivedAi } from "@stll/api-contract/case-law-body-source";
import type { PublicCountrySurface } from "@stll/api-contract/public-country-capability";
import { statuteAnchorNestingFor } from "@stll/api-contract/statute-anchor-schemes";
import {
  APP_READER_TEXT,
  type AppReaderText,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { decisionBodyContent } from "@stll/decision-reader/reader-text-pieces.logic";
import { locateCitationSpans } from "@stll/legal-ast/citation-passage";
import {
  allDocumentBlocks,
  type DocumentAst,
} from "@stll/legal-ast/document-ast";
import { projectionPieces } from "@stll/legal-ast/projection-digest";
import { provisionHeadingAnchor } from "@stll/legal-ast/provision-preview";

import { resolvedDecisionBodyOf } from "@/api/handlers/case-law/decisions/body-payload";
import { listDecisionProvisionsHandler } from "@/api/handlers/case-law/provisions/list-for-decision";
import { attachDecisionProvisionPreviews } from "@/api/handlers/case-law/provisions/previews-for-decision";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { appReaderTextForSource } from "@/api/lib/case-law/app-reader-text";
import { parseCachedDecisionAst } from "@/api/lib/case-law/decision-ast-normalization";
import {
  decisionIdOf,
  openedThroughOf,
  withRedistributableSubject,
} from "@/api/lib/case-law/public-subject";
import type { provisionAnchorSchema } from "@/api/lib/chat/decision-reader-projections";
import { defineWindowedRead } from "@/api/lib/files/windowed-read-surface";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import { listOutgoingDecisionCitationRoutes } from "./citations";
import { readDecisionHandler } from "./get";

/**
 * Who receives the text: `model` results enter model context; `app` results
 * render only in the MCP host's reader UI.
 */
type ReaderAudience = "model" | "app";

export type ReaderSourceOptions = {
  caseLawDb?: CaseLawPublicReadDb;
  legislationDb?: LegislationReadDb;
  decisionId: SafeId<"caseLawDecision">;
  phase: "blocks" | "citations" | "provisions";
  referenceCursor?: string | undefined;
  audience: ReaderAudience;
  /** The surface the read serves; its country list decides publication. */
  surface: PublicCountrySurface;
  /** The per-source reader setting; a test seam over the source registry. */
  appReaderTextOf?: (adapterKey: string) => AppReaderText;
};

type ReaderTextAccessOptions = {
  allowsDerivedAi: boolean;
  adapterKey: string;
  audience: ReaderAudience;
  appReaderTextOf: (adapterKey: string) => AppReaderText;
};

/**
 * Text a source keeps from AI stays out of model context; the app reader shows
 * it when the source's setting allows.
 */
const readerTextAccess = ({
  allowsDerivedAi,
  adapterKey,
  audience,
  appReaderTextOf,
}: ReaderTextAccessOptions) => {
  if (allowsDerivedAi) {
    return "readable" as const;
  }
  switch (audience) {
    case "model":
      return "withheld" as const;
    case "app":
      return appReaderTextOf(adapterKey) === APP_READER_TEXT.FULL
        ? ("readable" as const)
        : ("withheld" as const);
    default:
      audience satisfies never;
      return panic("Unknown reader audience");
  }
};

class ReaderProvisionSpanMismatchError extends TaggedError(
  "ReaderProvisionSpanMismatchError",
)<{ message: string }> {}

// A stored span that no longer matches its projection piece is withheld, not
// relocated; it signals a projection that needs republishing.
const readerProvisionSpanMismatch = failureSink({
  event: "case_law.reader.provision_span_mismatch",
  expected: [],
});

/** The projection the reader serves, so a renamed key cannot drift from its producer. */
type ProvisionAnchor = v.InferInput<typeof provisionAnchorSchema>;

type LocateProvisionAnchorsOptions = {
  ast: DocumentAst;
  page: Extract<
    Awaited<ReturnType<typeof listDecisionProvisionsHandler>>,
    { items: unknown }
  >;
  decisionDate: string | null;
  legislationDb: LegislationReadDb;
  surface: PublicCountrySurface;
};

/** Stored provision spans that still address this projection's exact text. */
const locateProvisionAnchors = async ({
  ast,
  page,
  decisionDate,
  legislationDb,
  surface,
}: LocateProvisionAnchorsOptions) => {
  const provisionAnchors: ProvisionAnchor[] = [];
  const attached = await attachDecisionProvisionPreviews({
    page,
    decisionDate,
    legislationDb,
    surface,
  });
  const previews = new Map(
    attached.previews.map((preview) => [preview.key, preview]),
  );
  const pieces = new Map(
    projectionPieces(ast).map((piece) => [piece.pieceId, piece.text]),
  );
  for (const row of attached.items) {
    if (
      row.previewKey === null ||
      row.printPieceId === null ||
      row.printStart === null ||
      row.printEnd === null ||
      row.printText === null
    ) {
      continue;
    }
    const preview =
      previews.get(row.previewKey) ??
      panic("Provision preview key has no preview");
    const text = pieces.get(row.printPieceId);
    if (
      text === undefined ||
      row.printStart < 0 ||
      row.printEnd <= row.printStart ||
      row.printEnd > text.length ||
      text.slice(row.printStart, row.printEnd) !== row.printText ||
      preview.blocks.length === 0
    ) {
      observeFailure(
        new ReaderProvisionSpanMismatchError({
          message: "Stored provision span does not match its piece",
        }),
        { sink: readerProvisionSpanMismatch },
      );
      continue;
    }
    provisionAnchors.push({
      pieceId: row.printPieceId,
      start: row.printStart,
      end: row.printEnd,
      url: preview.url,
      provision: {
        document_id: preview.documentId,
        anchor: provisionHeadingAnchor(
          row.anchor,
          statuteAnchorNestingFor(row.jurisdiction),
        ),
        cited_anchor: row.anchor,
      },
    });
  }
  return provisionAnchors;
};

/** Each anchor stream is a bounded batch, not one query per block or link. */
export const readDecisionReaderSource = defineWindowedRead(
  "case-law-reader",
  async ({
    decisionId,
    phase,
    referenceCursor,
    audience,
    surface,
    appReaderTextOf = appReaderTextForSource,
    caseLawDb = caseLawPublicReadDb,
    legislationDb = legislationPublicReadDb,
  }: ReaderSourceOptions) => {
    const read = await withRedistributableSubject(
      caseLawDb,
      surface,
      { kind: "id", id: decisionId },
      async (subject) => {
        const decision = await readDecisionHandler({
          subject,
          citationsCursor: null,
          astProjection: "internal",
        });
        if (!("caseNumber" in decision)) {
          return null;
        }
        const resolved = resolvedDecisionBodyOf(decision);
        let ast = resolved?.ast ?? parseCachedDecisionAst(decision.documentAst);
        const body =
          resolved?.projection ??
          decisionBodyContent({
            ast,
            caseNumberType: decision.caseNumberType,
            textFields: decision.textFields,
            fulltext: decision.fulltext,
          });
        // Keep publisher anchors and the same fulltext:N body anchors as the
        // human reader when structured content contains only top matter.
        if (body.content.type === "fulltext") {
          const template = ast ?? {
            version: 1,
            source: {
              system: decision.source.adapterKey,
              documentId: decision.id,
              webUrl: decision.sourceUrl ?? "",
              printUrl: decision.documentUrl ?? "",
            },
            metadata: {
              caseNumber: decision.caseNumber,
              ecli: decision.ecli,
              court: decision.court,
              decisionDate: decision.decisionDate,
              decisionType: decision.decisionType,
              keywords: [],
              statutes: [],
            },
            blocks: [],
          };
          ast = {
            ...template,
            blocks: [...template.blocks, ...body.fulltextBlocks],
          };
        }
        const hostTextAccess = readerTextAccess({
          allowsDerivedAi: decisionBodyAllowsDerivedAi(decision),
          adapterKey: decision.source.adapterKey,
          audience,
          appReaderTextOf,
        });
        const textAccess =
          hostTextAccess === "readable" &&
          decision.bodySource.textSource === "collection"
            ? readerTextAccess({
                allowsDerivedAi: decisionBodyAllowsDerivedAi(decision),
                adapterKey: decision.bodySource.source.adapterKey,
                audience,
                appReaderTextOf,
              })
            : hostTextAccess;
        // A decision without a body has nothing its terms could keep back.
        if (ast === null || ast.blocks.length === 0) {
          return {
            decision,
            ast: null,
            textAccess: "unavailable" as const,
            citations: null,
            provisions: null,
            openedThrough: openedThroughOf(subject),
          };
        }
        const canRead = textAccess === "readable";
        const citations =
          canRead && phase === "citations"
            ? await listOutgoingDecisionCitationRoutes({
                tx: subject.tx,
                decisionId: decisionIdOf(subject.id),
                cursor: referenceCursor,
                countries: subject.countries,
              })
            : null;
        const provisions =
          canRead && phase === "provisions"
            ? await listDecisionProvisionsHandler({
                subject,
                query: {
                  limit: 20,
                  ...(referenceCursor === undefined
                    ? {}
                    : { cursor: referenceCursor }),
                },
              })
            : null;
        return {
          decision,
          ast,
          textAccess,
          citations,
          provisions,
          openedThrough: openedThroughOf(subject),
        };
      },
    );
    if (read === null) {
      return null;
    }
    const { decision, ast, textAccess, citations, provisions, openedThrough } =
      read;
    const citationAnchors: {
      pieceId: string;
      start: number;
      end: number;
      citationId: string;
      decisionId: string;
      url: string | null;
    }[] = [];
    if (citations !== null) {
      if (!("items" in citations)) {
        return { status: "conflict" as const };
      }
      const linked = citations.items.flatMap((row) =>
        row.citedDecisionId === null
          ? []
          : [{ ...row, citedDecisionId: row.citedDecisionId }],
      );
      for (const [pieceId, spans] of Object.entries(
        locateCitationSpans({
          blocks: allDocumentBlocks(ast),
          citations: linked,
        }),
      )) {
        for (const span of spans) {
          citationAnchors.push({
            pieceId,
            start: span.start,
            end: span.end,
            citationId: span.source.id,
            decisionId: span.source.citedDecisionId,
            url: span.source.url,
          });
        }
      }
    }
    if (provisions !== null && !("items" in provisions)) {
      return { status: "conflict" as const };
    }
    // The published span addresses precisely this projection. Never relocate a stale span by guessing.
    const provisionAnchors =
      provisions !== null &&
      provisions.publishedProjectionDigest === decision.projectionDigest
        ? await locateProvisionAnchors({
            ast,
            page: provisions,
            decisionDate: decision.decisionDate,
            legislationDb,
            surface,
          })
        : [];
    return {
      status: "read" as const,
      decision: {
        extractionWarnings: decision.extractionWarnings,
        bodySource: decision.bodySource,
        id: decision.id,
        caseNumber: decision.caseNumber,
        appealReviews: decision.appealReviews,
        caseNumberType: decision.caseNumberType,
        courtAbbreviation: decision.courtAbbreviation,
        courtTier: decision.courtTier,
        court: decision.court,
        country: decision.country,
        decisionDate: decision.decisionDate,
        ecli: decision.ecli,
        language: decision.language,
        languageAlternates: decision.languageAlternates,
        slug: decision.slug,
      },
      // The absorbed row the requested id named, when it did: what is
      // saved through it is stored under it (`storedMarkAddress`).
      openedThrough,
      textAccess,
      // Withheld text never leaves the read, whichever tool asked for it.
      ast: textAccess === "readable" ? ast : null,
      citationAnchors,
      provisionAnchors,
      provisionStatus: provisions?.status ?? null,
      referenceNextCursor:
        citations?.nextCursor ?? provisions?.nextCursor ?? null,
    };
  },
);
