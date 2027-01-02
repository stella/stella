import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import {
  LEGISLATION_BINDING_NOT_STATED,
  openClaimCutoff,
} from "@stll/api-contract/legislation-expression";
import type { LegislationBindingStatus } from "@stll/api-contract/legislation-expression";
import { allowsClaimCutoff } from "@stll/api-contract/legislation-publication";
import { legislationWordingPublicationSchema } from "@stll/api-contract/legislation-wording-publication";
import type { LegislationWordingPublication } from "@stll/api-contract/legislation-wording-publication";
import { createStatuteSlug } from "@stll/api-contract/statute-route";
import { compareCodeUnit } from "@stll/collation";
import { hasDocumentBlocks } from "@stll/legal-ast/document-types";
import {
  blocksHoldTextGap,
  holdsLanguageVersionGap,
  holdsTextGap,
  textSignsMatchBlocks,
} from "@stll/legal-ast/text-gap";
import { createSha256 } from "@stll/sha256/bun";

import { corpusStorageMode } from "@/api/env-base";
import { storedWindow } from "@/api/handlers/legislation/version-windows";
import type { StoredWindow } from "@/api/handlers/legislation/version-windows";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import type { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import {
  sanitizeMetadata,
  stripDangerousChars,
} from "@/api/lib/legal-search/corpus-sanitize";
import {
  corpusContentHash,
  reclaimCorpusUpload,
  writeCorpusDocument,
} from "@/api/lib/legal-search/corpus-storage";
import { payloadCarriesDocument } from "@/api/lib/legal-search/decision-body-state";
import { LEGISLATION_AMENDMENT_LEGACY_CHANNEL } from "@/api/lib/legal-search/legislation-amendment-observations";
import {
  admitLegislationAmendmentTarget,
  LegislationAmendmentObservationError,
  sanitizeLegislationAmendments,
} from "@/api/lib/legal-search/legislation-amendments";
import type { SanitizedLegislationAmendmentSnapshot } from "@/api/lib/legal-search/legislation-amendments";
import {
  storedLegislationStatus,
  typedLegislationClassification,
} from "@/api/lib/legal-search/legislation-expression-classification";
import type { LegislationExpressionClassification } from "@/api/lib/legal-search/legislation-expression-classification";
import type {
  LegislationDocumentInput,
  LegislationInlineScripts,
} from "@/api/lib/legal-search/legislation-ingestion-types";
import { writeUnreservedCorpusDocument } from "@/api/lib/legal-search/unreserved-corpus-write";
import type { UnreservedCorpusWrite } from "@/api/lib/legal-search/unreserved-corpus-write";

type SanitizedLegislationDocumentInput = Omit<
  LegislationDocumentInput,
  "amendments"
> & {
  amendments?: SanitizedLegislationAmendmentSnapshot | undefined;
};

/**
 * The evidence as it is stored. Evidence the contract refuses is a connector
 * defect, named here rather than by the database check.
 */
const sanitizeWordingPublication = ({
  eli,
  wordingPublication,
}: LegislationDocumentInput): LegislationWordingPublication | undefined => {
  if (wordingPublication === undefined) {
    return undefined;
  }
  const evidence = v.safeParse(
    legislationWordingPublicationSchema,
    wordingPublication,
  );
  if (!evidence.success) {
    return panic("legislation wording publication is not valid evidence", {
      eli,
      issues: evidence.issues.map(({ message }) => message),
    });
  }
  return evidence.output.type === "published"
    ? { ...evidence.output, act: stripDangerousChars(evidence.output.act) }
    : evidence.output;
};

/** The binding status as stored: an unstated one is a value, not a gap. */
const bindingStatusOf = ({
  bindingStatus,
}: Pick<LegislationDocumentInput, "bindingStatus">): LegislationBindingStatus =>
  bindingStatus ?? LEGISLATION_BINDING_NOT_STATED;

const sanitizeInput = (
  input: LegislationDocumentInput,
  amendments: SanitizedLegislationAmendmentSnapshot | undefined,
): SanitizedLegislationDocumentInput => ({
  ...input,
  eli: stripDangerousChars(input.eli),
  title: stripDangerousChars(input.title),
  fulltext:
    input.fulltext === null || input.fulltext === undefined
      ? null
      : stripDangerousChars(input.fulltext),
  documentAbsence:
    input.documentAbsence === undefined
      ? undefined
      : {
          ...input.documentAbsence,
          reason: stripDangerousChars(input.documentAbsence.reason),
        },
  sourceRaw:
    input.sourceRaw === undefined
      ? undefined
      : stripDangerousChars(input.sourceRaw),
  metadata: sanitizeMetadata(input.metadata ?? {}),
  identifiers: input.identifiers?.map(stripDangerousChars),
  amendments,
  expression:
    input.expression === undefined
      ? undefined
      : {
          ...input.expression,
          publisherId: stripDangerousChars(input.expression.publisherId),
        },
  wordingPublication: sanitizeWordingPublication(input),
});

/**
 * Hash over every persisted, search-visible field — not just the corpus
 * payload — so a source re-emitting identical text with changed metadata
 * (title, status, dates, URLs) still updates the row instead of hitting
 * the dedup skip.
 *
 * `rawHash` is in it for the opposite reason: a publisher may change
 * something this parser does not yet read, and without the observation
 * fingerprint that change hashes identically and the row can never be
 * refreshed once a later parser learns to read it.
 *
 * The version's classification is appended only when it is one a writer could
 * not state before classifications existed, so every hash stored before then
 * keeps its bytes and an unchanged re-ingest of such a row stays a skip.
 */
export const legislationSourceHash = (
  input: LegislationDocumentInput,
  window: StoredWindow,
  classification: LegislationExpressionClassification,
): string => {
  const typed = typedLegislationClassification(classification);
  const hasher = createSha256();
  hasher.update(
    JSON.stringify([
      input.eli,
      input.title,
      input.country,
      input.language,
      input.documentType ?? null,
      storedLegislationStatus(input.status, classification),
      input.effectiveDate ?? null,
      // The stored bounds, not the declaration: a connector that starts
      // declaring the same publisher date differently has changed what the
      // row says, and the hash has to move with the column.
      window.versionValidFrom,
      window.versionValidTo,
      input.fulltext ?? null,
      input.sections ?? null,
      input.ast ?? null,
      input.sourceUrl ?? null,
      input.documentUrl ?? null,
      input.metadata ?? {},
      input.rawHash,
      input.sourceRawContentType ?? null,
      ...(input.identifiers === undefined
        ? []
        : [[...new Set(input.identifiers)].toSorted(compareCodeUnit)]),
      ...(input.amendments === undefined
        ? []
        : [
            // The default channel keeps the hash of revisions stored before
            // channels existed, so they are not rewritten on the next pass.
            (input.amendments.channel ??
              LEGISLATION_AMENDMENT_LEGACY_CHANNEL) ===
            LEGISLATION_AMENDMENT_LEGACY_CHANNEL
              ? [input.amendments.relations, input.amendments.coverage]
              : [
                  input.amendments.relations,
                  input.amendments.coverage,
                  input.amendments.channel,
                ],
          ]),
      ...(typed === null
        ? []
        : [
            [
              typed.expressionKind,
              typed.windowDisposition,
              typed.windowDispositionBasis,
            ],
          ]),
      // Appended only where a source states it, so a source that makes no
      // such statement keeps every hash it has.
      ...(input.wordingPublication === undefined
        ? []
        : [{ wordingPublication: input.wordingPublication }]),
      ...(bindingStatusOf(input) === LEGISLATION_BINDING_NOT_STATED
        ? []
        : [{ bindingStatus: input.bindingStatus }]),
      ...(window.versionValidTo !== null || input.claimCutoff === undefined
        ? []
        : [{ claimCutoff: input.claimCutoff }]),
      ...(input.documentAbsence === undefined
        ? []
        : [{ documentAbsence: input.documentAbsence }]),
    ]),
  );
  return hasher.digest("hex");
};

export type LegislationCorpusDependencies = {
  mode: CorpusStorageMode;
  reclaim?: typeof reclaimCorpusUpload;
  write: typeof writeCorpusDocument;
};

/** The deployment's corpus settings, read once per operation. */
export const legislationCorpusDependencies =
  (): LegislationCorpusDependencies => ({
    mode: corpusStorageMode(),
    reclaim: reclaimCorpusUpload,
    write: writeCorpusDocument,
  });

type SettledCorpusWrite = Exclude<
  UnreservedCorpusWrite,
  { type: "address-held" }
>;

// Not exported as a constructor: only a revision can pair a storage result
// with the source fingerprint used to commit its metadata.
class RevisionProjection {
  readonly revision: LegislationRevision;
  readonly #sourceHash: string;
  readonly #write: SettledCorpusWrite | null;

  constructor(
    revision: LegislationRevision,
    sourceHash: string,
    write: SettledCorpusWrite | null,
  ) {
    this.revision = revision;
    this.#sourceHash = sourceHash;
    this.#write = structuredClone(write);
  }

  get sourceHash() {
    return this.#sourceHash;
  }
  /** The corpus write behind the pointers, or null with corpus storage off. */
  get write() {
    return structuredClone(this.#write);
  }

  get pointers() {
    const outcome = this.#write?.outcome;
    return {
      textS3Key: outcome?.written?.textKey ?? null,
      normalizedS3Key: outcome?.written?.sectionsKey ?? null,
      astS3Key: outcome?.written?.astKey ?? null,
      contentHash:
        outcome?.type === "skipped-empty"
          ? outcome.contentHash
          : (outcome?.written.contentHash ?? null),
    };
  }
}

export type LegislationRevisionProjection = RevisionProjection;

export type LegislationAmendmentObservation =
  | { type: "not-observed" }
  | { type: "accepted" }
  | { type: "rejected"; error: LegislationAmendmentObservationError };

type WriteRevisionCorpusOptions = Pick<
  Parameters<typeof writeUnreservedCorpusDocument>[0],
  "askForUnheld" | "write"
> & {
  documentId: string;
  stored: Parameters<typeof writeCorpusDocument>[0]["stored"];
  classification: LegislationExpressionClassification;
};

export type WriteRevisionCorpusResult =
  /** An address the payload belongs at is being removed. */
  | { type: "address-held" }
  | { type: "projected"; projection: LegislationRevisionProjection };

type RevisionSourceRaw = {
  sourceRawS3Key: string | null;
  sourceRawContentType: string | null;
};

export class LegislationCutoffRefused extends TaggedError(
  "LegislationCutoffRefused",
)<{ message: string; country: string }> {}

/** One fetched revision owns both its database fields and corpus payload. */
export class LegislationRevision {
  readonly #input: SanitizedLegislationDocumentInput;
  readonly #contentHash: string;
  readonly #amendmentObservation: LegislationAmendmentObservation;

  static create(
    input: LegislationDocumentInput,
    inlineScripts?: LegislationInlineScripts,
  ) {
    const country = input.country.trim().toUpperCase();
    if (input.claimCutoff !== undefined && !allowsClaimCutoff(country)) {
      return Result.err(
        new LegislationCutoffRefused({
          message: "This jurisdiction does not allow a wording cutoff",
          country,
        }),
      );
    }
    return Result.ok(
      new LegislationRevision({ ...input, country }, inlineScripts),
    );
  }

  private constructor(
    input: LegislationDocumentInput,
    inlineScripts?: LegislationInlineScripts,
  ) {
    const observed = input.amendments;
    const amendments =
      observed === undefined
        ? undefined
        : admitLegislationAmendmentTarget(input.eli).andThen(() =>
            sanitizeLegislationAmendments(observed),
          );
    if (amendments === undefined) {
      this.#amendmentObservation = { type: "not-observed" };
    } else if (Result.isOk(amendments)) {
      this.#amendmentObservation = { type: "accepted" };
    } else {
      this.#amendmentObservation = {
        type: "rejected",
        error: amendments.error,
      };
    }
    // Sanitizing first turns values structuredClone rejects (functions,
    // symbols, promises in metadata) into storable ones before the snapshot.
    this.#input = structuredClone(
      sanitizeInput(
        input,
        amendments !== undefined && Result.isOk(amendments)
          ? amendments.value
          : undefined,
      ),
    );
    if (this.#input.metadata?.inlineScriptVersion !== undefined) {
      panic("The legislation writer owns the inline script version");
    }
    if (inlineScripts !== undefined && this.carriesDocument) {
      this.#input.metadata = {
        ...this.#input.metadata,
        inlineScriptVersion: inlineScripts.version,
      };
    }
    this.#contentHash = corpusContentHash({
      text: this.#input.fulltext ?? null,
      sections: this.#input.sections ?? null,
      ast: this.#input.ast ?? null,
    });
  }

  // Reads cannot mutate the snapshot used by either writer.
  get input() {
    return structuredClone(this.#input);
  }
  get amendmentObservation() {
    if (this.#amendmentObservation.type !== "rejected") {
      return this.#amendmentObservation;
    }
    return {
      type: "rejected",
      error: new LegislationAmendmentObservationError({
        message: this.#amendmentObservation.error.message,
        reason: this.#amendmentObservation.error.reason,
      }),
    } as const;
  }
  get window() {
    return storedWindow(this.#input.version);
  }
  get payload() {
    return {
      text: this.#input.fulltext ?? null,
      sections: structuredClone(this.#input.sections ?? null),
      ast: structuredClone(this.#input.ast ?? null),
    };
  }
  get contentHash() {
    return this.#contentHash;
  }
  // One field each: a copy of `input` copies the whole text.
  get origin() {
    return this.#input.origin;
  }
  get documentAbsence() {
    return structuredClone(this.#input.documentAbsence);
  }
  /** Whether the observation brought the publisher's own payload. */
  get carriesOriginal() {
    return this.#input.sourceRaw !== undefined;
  }
  /** Whether the observation brought anything a reader could open. */
  get carriesDocument() {
    return payloadCarriesDocument({
      text: this.#input.fulltext ?? null,
      sections: this.#input.sections ?? null,
      ast: this.#input.ast ?? null,
    });
  }

  /** Whether the text marks a place where words of its source are missing. */
  get marksMissingText() {
    const ast = this.#input.ast ?? null;
    return ast !== null && hasDocumentBlocks(ast) && holdsTextGap(ast);
  }

  /** Whether it marks words that one language version of the act lacks. */
  get marksLanguageVersionGap() {
    const ast = this.#input.ast ?? null;
    return (
      ast !== null && hasDocumentBlocks(ast) && holdsLanguageVersionGap(ast)
    );
  }

  /** Whether a supplied fulltext disagrees with the signs of the act's blocks. */
  get hasMismatchedTextGapSigns() {
    const ast = this.#input.ast ?? null;
    const text = this.#input.fulltext ?? null;
    return (
      text !== null &&
      ast !== null &&
      hasDocumentBlocks(ast) &&
      blocksHoldTextGap(ast.blocks) &&
      !textSignsMatchBlocks(text, ast.blocks)
    );
  }

  sourceHash(classification: LegislationExpressionClassification) {
    return legislationSourceHash(this.#input, this.window, classification);
  }

  values(
    sourceRaw: RevisionSourceRaw,
    classification: LegislationExpressionClassification,
  ) {
    const input = this.#input;
    const { text, sections, ast } = this.payload;
    const window = this.window;
    return {
      sourceId: input.sourceId,
      eli: input.eli,
      slug: createStatuteSlug({ eli: input.eli, title: input.title }),
      title: input.title,
      country: input.country,
      language: input.language,
      documentType: input.documentType ?? null,
      status: storedLegislationStatus(input.status, classification),
      claimCutoff: openClaimCutoff({
        ...window,
        claimCutoff: input.claimCutoff ?? null,
      }),
      effectiveDate: input.effectiveDate ?? null,
      ...window,
      wordingPublication: input.wordingPublication ?? null,
      bindingStatus: bindingStatusOf(input),
      fulltext: text,
      sections,
      documentAst: ast,
      sourceUrl: input.sourceUrl ?? null,
      documentUrl: input.documentUrl ?? null,
      metadata: structuredClone(input.metadata ?? {}),
      sourceRawS3Key: sourceRaw.sourceRawS3Key,
      sourceRawContentType: sourceRaw.sourceRawContentType,
    };
  }

  withoutCorpusWrite(
    classification: LegislationExpressionClassification,
  ): LegislationRevisionProjection {
    return new RevisionProjection(this, this.sourceHash(classification), null);
  }

  async writeCorpus({
    documentId,
    stored,
    classification,
    askForUnheld,
    write,
  }: WriteRevisionCorpusOptions): Promise<
    Result<WriteRevisionCorpusResult, StoredCorpusValidationError>
  > {
    const sourceHash = this.sourceHash(classification);
    const written = await writeUnreservedCorpusDocument({
      input: {
        documentId,
        jurisdiction: this.#input.country,
        ...this.payload,
        stored,
      },
      askForUnheld,
      write,
    });
    return written.map((settled) =>
      settled.type === "address-held"
        ? settled
        : {
            type: "projected",
            projection: new RevisionProjection(this, sourceHash, settled),
          },
    );
  }
}
