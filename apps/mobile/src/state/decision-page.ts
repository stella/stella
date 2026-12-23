import { panic } from "better-result";

import type { DecisionBodyUnavailableReason } from "@stll/api-contract/case-law-text-field";
import { decisionBodyContent } from "@stll/decision-reader/reader-text-pieces.logic";

import type { Decision } from "@/state/case-law";
import { plainTextBlocks, readerBlocks } from "@/state/decision-document";
import type { ReaderBlock } from "@/state/decision-document";
import { isWebUrl } from "@/state/links";

type DecisionPageCourtSentences =
  | { readonly type: "none" }
  | {
      readonly type: "records";
      readonly records: readonly {
        readonly label: string;
        readonly paragraphs: readonly string[];
        readonly keywords: string;
        readonly source: {
          readonly label: string;
          readonly href: string | null;
        };
      }[];
    }
  | {
      readonly type: "unreadable";
      readonly label: string;
      readonly message: string;
    };

/**
 * A decision as the reader's web view draws it, all of it plain data: what
 * the decision is, its headnote, its text in blocks, and the publisher's page.
 * The app's words come in already translated, since the web view has no
 * catalogue of its own.
 */
export type DecisionPage = {
  readonly caseNumber: string;
  /** Court, kind and date, in that order, those the decision has. */
  readonly details: readonly string[];
  readonly ecli: string | null;
  readonly headnote: { readonly label: string; readonly text: string } | null;
  /** A court's own legal sentences about the decision, each with its source. */
  readonly courtSentences: DecisionPageCourtSentences;
  readonly blocks: readonly ReaderBlock[];
  /** What the reader says when it has no text to show. */
  readonly unavailable: string;
  readonly bodyUnavailableReason?:
    DecisionBodyUnavailableReason | null | undefined;
  /** The publisher's own page for the decision, when it is a web address. */
  readonly source: { readonly label: string; readonly href: string } | null;
};

/** The app's words the page shows, in the person's language. */
type DecisionPageLabels = {
  readonly headnote: string;
  readonly courtSentencesReadFailed: string;
  readonly textUnavailable: string;
  readonly textPending?: string | undefined;
  readonly textReadFailed?: string | undefined;
  readonly textWithheld?: string | undefined;
  readonly textLeftCorpus?: string | undefined;
  readonly openSource: string;
};

const courtSentencesOf = (
  read: Decision["courtLegalSentences"],
  labels: DecisionPageLabels,
): DecisionPageCourtSentences => {
  switch (read.type) {
    case "none":
      return { type: "none" };
    case "unreadable":
      return {
        type: "unreadable",
        label: labels.headnote,
        message: labels.courtSentencesReadFailed,
      };
    case "records":
      return {
        type: "records",
        records: read.records.map(({ source, sentences, keywords }) => ({
          label: labels.headnote,
          paragraphs: sentences.map(({ text }) => text),
          keywords: keywords.join(" · "),
          source: {
            label: source.name,
            href:
              source.url === null || !isWebUrl(source.url)
                ? null
                : source.url.trim(),
          },
        })),
      };
    default:
      read satisfies never;
      return panic("Unhandled court sentence read");
  }
};

export const decisionPage = ({
  decision,
  decided,
  labels,
}: {
  decision: Decision;
  /** The decision's date as the person's locale writes it, or null. */
  decided: string | null;
  labels: DecisionPageLabels;
}): DecisionPage => {
  // Some NSS PDFs encode the ampersand in a symbol font's private range.
  // Limit the mapping to this publisher and to visible text, never link targets.
  const nss = decision.ecli?.startsWith("ECLI:CZ:NSS:");
  const displayText = (text: string) =>
    nss ? text.replaceAll("\uF026", "&") : text;
  const reason = decision.bodyUnavailableReason;
  const unavailable =
    reason === undefined || reason === null
      ? labels.textUnavailable
      : (labels[UNAVAILABLE_LABEL[reason]] ?? labels.textUnavailable);
  const legacy: DecisionPage = {
    caseNumber: decision.caseNumber,
    details: [decision.court, decision.decisionType, decided].filter(
      (detail): detail is string => detail !== null && detail !== "",
    ),
    ecli: decision.ecli,
    headnote:
      decision.headnote === null
        ? null
        : { label: labels.headnote, text: displayText(decision.headnote) },
    courtSentences: courtSentencesOf(decision.courtLegalSentences, labels),
    blocks:
      decision.blocks === null
        ? plainTextBlocks(displayText(decision.fulltext ?? ""))
        : readerBlocks(decision.blocks, decision.sourceUrl, displayText),
    unavailable,
    ...(decision.bodyUnavailableReason === undefined
      ? {}
      : { bodyUnavailableReason: decision.bodyUnavailableReason }),
    source:
      decision.sourceUrl === null || !isWebUrl(decision.sourceUrl)
        ? null
        : { label: labels.openSource, href: decision.sourceUrl.trim() },
  };
  const body = decisionBodyContent({
    ast: decision.documentAst,
    caseNumberType: decision.caseNumberType,
    textFields: decision.textFields,
    fulltext: decision.fulltext,
  });
  if (body.supplementDiagnostic !== null || body.content.type !== "fulltext") {
    return legacy;
  }
  if (decision.documentAst === null) {
    return legacy.blocks.length > 0
      ? legacy
      : { ...legacy, blocks: plainTextBlocks(displayText(body.content.text)) };
  }
  return {
    ...legacy,
    blocks: [
      ...legacy.blocks,
      ...readerBlocks(body.fulltextBlocks, decision.sourceUrl, displayText),
    ],
  };
};

const UNAVAILABLE_LABEL = {
  absent: "textUnavailable",
  pending: "textPending",
  readFailed: "textReadFailed",
  unavailable: "textUnavailable",
  emptyPayload: "textUnavailable",
  withheld: "textWithheld",
  leftCorpus: "textLeftCorpus",
} as const satisfies Record<
  DecisionBodyUnavailableReason,
  keyof DecisionPageLabels
>;
