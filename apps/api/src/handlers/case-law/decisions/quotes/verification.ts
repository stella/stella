import { panic } from "better-result";

import {
  DECISION_TEXT_HOLD,
  decisionDocumentState,
  decisionTextHold,
  readsSharedPublicLawCorpus,
} from "@/api/handlers/case-law/decisions/get-deferred-document";
import { parseCachedDecisionAst } from "@/api/lib/case-law/decision-ast-normalization";
import type { LocatedDecisionBlock } from "@/api/mcp/case-law-decision-outline";
import {
  decisionEditions,
  locateDecisionBlocks,
} from "@/api/mcp/case-law-decision-outline";
import { decisionParagraphs } from "@/api/mcp/case-law-decision-read";
import type { ReadCaseLawDecisionSuccess } from "@/api/mcp/public-law-handlers";
import {
  buildCaseLawDecisionAppUrl,
  toPlainCorpusText,
} from "@/api/mcp/tool-utils";
import { verifyQuote } from "@/api/mcp/verify-quote.logic";

type VerifyDecisionQuotationOptions = {
  read: ReadCaseLawDecisionSuccess;
  quote: string;
  readSharedCorpus?: typeof readsSharedPublicLawCorpus;
};

export const CANNOT_VERIFY_TEXT_STATES = [
  "pending",
  "unavailable",
  "withheld",
  "failed",
  "empty",
] as const;

type CannotVerifyTextState = (typeof CANNOT_VERIFY_TEXT_STATES)[number];

/**
 * Why no stored text could check a quote: the text state the caller reads,
 * and what it can do next. A decision that left the corpus has no text like
 * one the corpus never held, but no read finds it any more, so its hint does
 * not send the caller to one.
 */
const CANNOT_VERIFY = {
  pending: {
    textState: "pending",
    hint: "The text is not stored yet. Retry verify_quote later, or open the publisher document through read_case_law_decision.",
  },
  unavailable: {
    textState: "unavailable",
    hint: "This corpus holds no text for this decision. Open the publisher document through read_case_law_decision.",
  },
  leftCorpus: {
    textState: "unavailable",
    hint: "This decision is not available from this corpus any more, so no stored text can verify this quote.",
  },
  withheld: {
    textState: "withheld",
    hint: "The source's terms keep this text from quote checks. Open the publisher document through read_case_law_decision.",
  },
  failed: {
    textState: "failed",
    hint: "The text could not be read or checked right now. Retry verify_quote with the same decision_id.",
  },
  empty: {
    textState: "empty",
    hint: "Use read_case_law_decision to inspect metadata and the publisher URL; no stored text can verify this quote.",
  },
} satisfies Record<string, { textState: CannotVerifyTextState; hint: string }>;

type CannotVerifyCause = keyof typeof CANNOT_VERIFY;

const cannotVerify = (decisionId: string, cause: CannotVerifyCause) =>
  ({
    status: "cannot_verify",
    verified: false,
    decisionId,
    ...CANNOT_VERIFY[cause],
  }) as const;

export const verifyDecisionQuotation = ({
  read,
  quote,
  readSharedCorpus = readsSharedPublicLawCorpus,
}: VerifyDecisionQuotationOptions) => {
  const state = decisionDocumentState(read, readSharedCorpus());
  if (
    !read.source.allowsDerivedAi ||
    state !== "available" ||
    read.documentReadFailed
  ) {
    return cannotVerify(
      read.id.toString(),
      (() => {
        const hold = decisionTextHold(read);
        switch (hold) {
          case DECISION_TEXT_HOLD.keptBack:
            return "withheld" as const;
          case DECISION_TEXT_HOLD.leftCorpus:
            return "leftCorpus" as const;
          case DECISION_TEXT_HOLD.changed:
          case DECISION_TEXT_HOLD.checkFailed:
            return "failed" as const;
          case DECISION_TEXT_HOLD.none:
            break;
          default:
            hold satisfies never;
            return panic("Unhandled decision text hold");
        }
        // The text's own state comes before the licence: "withheld" says the
        // text is there.
        if (read.documentReadFailed) {
          return "failed" as const;
        }
        switch (state) {
          case "pending":
          case "unavailable":
            return state;
          case "available":
            return "withheld" as const;
          default:
            state satisfies never;
            return panic("Unhandled decision document state");
        }
      })(),
    );
  }
  const ast = parseCachedDecisionAst(read.documentAst);
  const parsedBlocks = ast?.blocks ?? null;
  const url = buildCaseLawDecisionAppUrl({
    decisionId: read.id,
    caseNumber: read.caseNumber,
    country: read.country,
    court: read.court,
    language: read.language,
    languageAlternates: read.languageAlternates,
    slug: read.slug,
  });
  const editions = ast && decisionEditions(ast);
  if (editions) {
    // An ellipsis cannot join passages printed in different editions.
    let positionOffset = 0;
    let best: ReturnType<typeof verifyQuote> | undefined;
    for (const part of editions.parts) {
      const located = locateDecisionBlocks(part.blocks, part.text);
      const result = verifyQuote({
        text: part.text,
        quote,
        located,
        url,
        startOffset: part.start,
        positionOffset,
        otherEdition: part.sourceRowId,
      });
      if (
        !best ||
        result.verified ||
        (best.status === "not_found" && result.status === "fuzzy")
      ) {
        best = result;
      }
      if (result.verified) {
        break;
      }
      positionOffset += located.length;
    }
    if (best) {
      return {
        decisionId: read.id.toString(),
        textSource: "ast" as const,
        ...best,
      };
    }
  }
  const astText =
    parsedBlocks === null
      ? null
      : toPlainCorpusText({ blocks: parsedBlocks, fulltext: null });
  const blocks = astText !== null && astText.length > 0 ? parsedBlocks : null;
  const text = blocks === null ? read.fulltext : astText;
  if (text === null || text.trim().length === 0) {
    return cannotVerify(read.id.toString(), "empty");
  }
  let offset = 0;
  const located: LocatedDecisionBlock[] =
    blocks === null
      ? decisionParagraphs({ located: null, text }).map((paragraph) => {
          const start = text.indexOf(paragraph.text, offset);
          offset = start + paragraph.text.length;
          return { ...paragraph, start, end: offset, type: "paragraph" };
        })
      : locateDecisionBlocks(blocks, text);
  return {
    decisionId: read.id.toString(),
    textSource: blocks === null ? ("fulltext" as const) : ("ast" as const),
    ...verifyQuote({ text, quote, located, url }),
  };
};
