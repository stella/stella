// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
import { panic, Result } from "better-result";

import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  STORED_RAW_REPARSE_REJECTION,
  toPlainTextIngestionResult,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  StoredRawReparseInput,
  StoredRawReparseOutcome,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { PlainTextError } from "@stll/case-law-ingestion-core/plain-text";
import { sharedTextRuleForPlainTextRefusal } from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import {
  composeCourtListenerText,
  type CourtListenerTextOutcome,
} from "@stll/case-law-parsers/courtlistener/compose";
import {
  COURTLISTENER_REJECTION_REASON,
  type CourtListenerRecordRejectedError,
  rejectCourtListenerRecord,
} from "@stll/case-law-parsers/courtlistener/rejection";
import { COURTLISTENER_TEXT_USABILITY } from "@stll/case-law-parsers/courtlistener/usability";
import {
  checkText,
  hasDecodedMarkup,
  hasUnresolvedRepetition,
} from "@stll/case-law-parsers/text-check";
import { allDocumentBlocks } from "@stll/legal-ast/document-ast";

import {
  absentTextField,
  checkedDecisionMetadata,
  presentTextField,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";

import {
  furtherEditionAttribution,
  planAdmittedCourtListenerRecord,
} from "./plan";
import {
  chooseDecisionDate,
  type ShownDecisionDate,
} from "./printed-decision-date";
import { decodeCourtListenerRaw } from "./raw";
import { admitCourtListenerRecord } from "./record";
import { hasVisibleText } from "./snapshot-columns";

export const COURTLISTENER_IMPORT_KEY = IMPORT_SOURCE_KEYS.COURTLISTENER;
export const COURTLISTENER_PARSER_VERSION = 35;

const textField = (value: string) =>
  hasVisibleText(value)
    ? presentTextField(value)
    : absentTextField(TEXT_ABSENCE_REASON.NOT_PUBLISHED);

export const courtListenerTextRejectionReason = (
  outcome: Exclude<CourtListenerTextOutcome, { status: "parsed" }>,
) => {
  switch (outcome.status) {
    case "held":
      return outcome.reason === "columns hold different decisions"
        ? COURTLISTENER_REJECTION_REASON.UNRESOLVED_OVERLAP
        : outcome.reason;
    case "scope-defect":
      return COURTLISTENER_REJECTION_REASON.SCOPE_DEFECT;
    default:
      outcome satisfies never;
      return panic("Unhandled CourtListener text rejection");
  }
};

const passageSource = (
  block: Extract<
    CourtListenerTextOutcome,
    { status: "parsed" }
  >["blocks"][number],
) => {
  if (block.type === "paragraph") {
    if (block.role === "quote") {
      return "quote" as const;
    }
    if (
      block.role === "headnotes" ||
      block.role === "summary" ||
      block.role === "syllabus"
    ) {
      return "apparatus" as const;
    }
  }
  return "body" as const;
};

const guardComposition = (
  candidate: CourtListenerTextOutcome,
): CourtListenerTextOutcome => {
  if (candidate.status !== "parsed") {
    return candidate;
  }
  const check = checkText({
    unresolvedOverlap: hasUnresolvedRepetition(
      candidate.blocks.map((block) => ({
        source: passageSource(block),
        text: block.plainText,
      })),
    ),
    unknownRole: candidate.opinions.some(
      (x) => Object.keys(x.unknownOpinionTypes).length > 0,
    ),
    decodedMarkup: allDocumentBlocks(candidate).some((b) =>
      hasDecodedMarkup(b.plainText),
    ),
  });
  if (check.status === "accepted") {
    return candidate;
  }
  return {
    status: "held",
    reason: check.reason,
    opinions: candidate.opinions.map((x) => ({
      ...x,
      rendering: {
        ...x.rendering,
        outcome: "held",
        reason: check.reason,
      },
    })),
  };
};

export const mapCourtListenerRecord = (
  input: unknown,
): Result<IngestionResult, CourtListenerRecordRejectedError> =>
  mapCourtListenerWithReport(input);

export const mapCourtListenerWithReport = (
  input: unknown,
  onReport?: (outcome: CourtListenerTextOutcome) => void,
): Result<IngestionResult, CourtListenerRecordRejectedError> => {
  const admitted = admitCourtListenerRecord(input);
  if (Result.isError(admitted)) {
    return Result.err(admitted.error);
  }
  const { record, opinions, sourceRecordKey, clusterId } = admitted.value;
  const candidate = composeCourtListenerText(opinions, record.cluster);
  const composed = guardComposition(candidate);
  onReport?.(composed);
  if (composed.status !== "parsed") {
    return Result.err(
      rejectCourtListenerRecord({
        reason: courtListenerTextRejectionReason(composed),
        sourceRecordKey,
        clusterId,
        opinionIds: opinions.map(({ row }) => row.id),
        diagnostics: [
          {
            path: "opinions",
            detail:
              composed.status === "scope-defect"
                ? `scope defect: ${composed.defect}`
                : composed.reason,
          },
          ...composed.opinions.flatMap(({ opinionId, attempts }) =>
            attempts.flatMap(({ format, reason }) => {
              switch (reason) {
                case COURTLISTENER_TEXT_USABILITY.SOURCE_PLACEHOLDER:
                case COURTLISTENER_TEXT_USABILITY.NO_RULING_TEXT:
                case COURTLISTENER_TEXT_USABILITY.UNDECODABLE:
                  return [
                    { path: `opinions.${opinionId}.${format}`, detail: reason },
                  ];
                case "blank":
                case "declared-dtd":
                case "malformed-xml":
                case "missing-opinion":
                case "unsettled-markup":
                case "no-visible-text":
                case "content-loss":
                case "markup-residue":
                case "text-not-conserved":
                case "unclassified-page-chrome":
                  return [];
                default:
                  reason satisfies never;
                  return panic(
                    "Unhandled CourtListener text candidate rejection",
                  );
              }
            }),
          ),
        ],
      }),
    );
  }
  const shown = new Set(
    composed.opinions
      .filter((x) => x.rendering.outcome === "shown")
      .map((x) => x.opinionId),
  );
  const further = opinions.filter((x) => !shown.has(x.row.id));
  const planned = planAdmittedCourtListenerRecord({
    ...admitted.value,
    opinions: opinions.filter((x) => shown.has(x.row.id)),
  });
  if (Result.isError(planned)) {
    return Result.err(planned.error);
  }
  const plan = planned.value;
  const decisionDateSource = chooseDecisionDate({
    blocks: composed.blocks,
    dateFiled: plan.dateFiled,
  });
  // Every place the decision is dated reads this one chosen day.
  const shownDate: ShownDecisionDate | undefined = decisionDateSource.date;
  const decisionType = {
    status: "not-stated",
    asPublished: null,
    reason: "source-does-not-state-decision-type",
  } as const;
  return toPlainTextIngestionResult({
    sourceDocumentId: plan.sourceDocumentId,
    country: plan.country,
    language: plan.language,
    courtId: plan.courtId,
    court: plan.court,
    caseNumber: plan.caseNumber,
    caseNumberType: plan.caseNumberType,
    identifiers: plan.identifiers,
    decisionDate: shownDate,
    sourceUrl: plan.sourceUrl,
    documentUrl: plan.documentUrl,
    judges: plan.judges,
    textFields: {
      headnote: textField(composed.textFields.headnotes),
      abstract: textField(composed.textFields.syllabus),
      summary: textField(composed.textFields.summary),
      legalSentence: absentTextField(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    },
    metadata: checkedDecisionMetadata({
      ...plan.metadata,
      decisionDateSource,
      decisionType,
      structure: {
        principalLength: composed.principal.length,
        bodyParagraphCount: composed.principal.bodyParagraphCount,
        inBodyCitationCount: composed.principal.inBodyCitationCount,
        opinionTypes: plan.opinions.map(({ type }) => type),
        scdbPresent: plan.scdbPresent,
      },
      textSelection: composed.opinions,
      ...(further.length > 0 && {
        furtherEditionAttribution: furtherEditionAttribution(further),
      }),
      sourceDefects: composed.sourceDefects,
      diagnostics: plan.diagnostics,
    }),
    fulltext: composed.blocks.map(({ plainText }) => plainText).join("\n\n"),
    documentAst: {
      version: 1,
      source: {
        system: COURTLISTENER_IMPORT_KEY,
        documentId: clusterId,
        webUrl: plan.sourceUrl,
        printUrl: plan.sourceUrl,
      },
      metadata: {
        caseNumber: plan.caseNumber,
        ecli: null,
        court: plan.court,
        decisionDate: shownDate ?? null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: composed.blocks,
      ...(composed.furtherEditions && {
        furtherEditions: composed.furtherEditions,
      }),
    },
    sections: [...composed.sections],
    citationScopes: composed.citationScopes,
    rawHash: plan.rawHash,
    sourceRaw: plan.sourceRaw,
    sourceRawContentType: plan.sourceRawContentType,
    parserVersion: COURTLISTENER_PARSER_VERSION,
  }).mapError((error) =>
    rejectCourtListenerRecord({
      reason: COURTLISTENER_REJECTION_REASON.PLAIN_TEXT_REJECTED,
      cause: error,
      sourceRecordKey,
      clusterId,
      opinionIds: opinions.map(({ row }) => row.id),
      diagnostics: [{ path: "labels-or-metadata", detail: error.reason }],
    }),
  );
};

export const reparseStoredRaw = (
  stored: StoredRawReparseInput,
): StoredRawReparseOutcome => {
  const text = Result.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(stored.raw),
    catch: () => "invalid-utf8",
  });
  if (Result.isError(text)) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST,
      detail: "Stored raw is not valid UTF-8",
    };
  }
  const decoded = decodeCourtListenerRaw({
    raw: text.value,
    contentType: stored.contentType ?? "",
  });
  if (Result.isError(decoded)) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
      detail: decoded.error.reason,
    };
  }
  const mapped = mapCourtListenerRecord(decoded.value);
  if (Result.isError(mapped)) {
    const cause = mapped.error.cause;
    const refusedTextRule =
      cause instanceof PlainTextError
        ? sharedTextRuleForPlainTextRefusal(cause.reason)
        : undefined;
    return {
      type: "rejected",
      rejection:
        mapped.error.reason ===
        COURTLISTENER_REJECTION_REASON.UNRESOLVED_OVERLAP
          ? STORED_RAW_REPARSE_REJECTION.UNRESOLVED_OVERLAP
          : STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      detail: mapped.error.reason,
      ...(refusedTextRule === undefined ? {} : { refusedTextRule }),
    };
  }
  const result = mapped.value;
  if (
    result.sourceDocumentId !== stored.sourceDocumentId ||
    result.language !== stored.language ||
    result.court !== stored.court
  ) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      detail: "Stored cluster, court or language differs from the raw record",
    };
  }
  return { type: "parsed", result };
};
