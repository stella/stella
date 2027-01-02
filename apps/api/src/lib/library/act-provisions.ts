import { panic, Result, TaggedError } from "better-result";

import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { provisionAbsence } from "@stll/legal-ast/provision-preview";
import { blockGaps, concernsWholeAct } from "@stll/legal-ast/text-gap";

import { provisionAnchorLineage } from "@/api/lib/case-law/provision-anchor-lineage";
import { corpusReadFailureIsPermanent } from "@/api/lib/legal-search/corpus-storage";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import { resolveStatuteExpressionBatch } from "@/api/lib/legal-search/statute-expression-batch";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import type { ActProvisionsReader } from "./cited-acts";
import { citedActKey, readCorpusActLinks } from "./corpus-act-links";

const ACT_TEXT_UNREADABLE_SINK = failureSink({
  event: "library.act_text_unreadable",
  expected: [],
});

class ActTextUnreadableError extends TaggedError("ActTextUnreadableError")<{
  message: string;
  cause: unknown;
}> {}

class ActProvisionsReadError extends TaggedError("ActProvisionsReadError")<{
  message: string;
  cause: unknown;
}> {}

/**
 * A read that may answer next time (a lost connection, a timeout, a store that
 * did not respond) is made again; one the stored copy itself decides is not.
 */
const TEMPORARY_READ_RETRY = {
  retry: {
    times: 2,
    delayMs: 250,
    backoff: "exponential" as const,
    shouldRetry: ({ cause }: ActProvisionsReadError) =>
      !corpusReadFailureIsPermanent(cause),
  },
};

/**
 * The provisions of the act's wording on the given day, read from the public
 * corpus: every anchor the wording carries and every one it sits under. A
 * wording that is held and cannot be read is one act's answer; a read that
 * failed for the moment is none, and fails the whole reading.
 */
export const actProvisionsReaderFor =
  (legislationDb: LegislationReadDb): ActProvisionsReader =>
  async ({ eli, jurisdiction, citedOn }) => {
    let documentId: string | undefined;
    const unreadable = (cause: unknown) => {
      observeFailure(
        new ActTextUnreadableError({
          message: "A cited act's stored text could not be read",
          cause,
        }),
        {
          sink: ACT_TEXT_UNREADABLE_SINK,
          ctx: {
            jurisdiction,
            step: "library.actProvisions",
            ...(documentId === undefined ? {} : { documentId }),
          },
        },
      );
      return Result.ok({ type: "unreadable" } as const);
    };
    const read = await Result.tryPromise(
      {
        try: async () => {
          const [row] = await resolveStatuteExpressionBatch(
            [{ country: jurisdiction, eli, asOf: citedOn }],
            legislationDb,
            "search",
          );
          documentId = row?.id;
          if (row !== undefined) {
            return await readVersionBlocks({
              row,
              legislationDb,
              step: "library.actProvisions",
              surface: "search",
            });
          }
          const cited = { eli, citedOn };
          const other = await readCorpusActLinks([cited], legislationDb);
          return {
            type: other.has(citedActKey(cited))
              ? ("no-text-on-date" as const)
              : ("no-act" as const),
          };
        },
        catch: (cause) =>
          new ActProvisionsReadError({
            message: "Could not read the act's provisions",
            cause,
          }),
      },
      TEMPORARY_READ_RETRY,
    );
    if (Result.isError(read)) {
      return corpusReadFailureIsPermanent(read.error.cause)
        ? unreadable(read.error.cause)
        : read;
    }
    const structure = read.value;
    switch (structure.type) {
      case "blocks": {
        const { blocks } = structure;
        const scheme = statuteAnchorSchemeFor(jurisdiction);
        // An act whose text as a whole is missing names no provision, and
        // that says nothing about which ones it has.
        if (blocks.some((block) => blockGaps(block).some(concernsWholeAct))) {
          return Result.ok({ type: "unreadable" });
        }
        return Result.ok({
          type: "provisions",
          anchors: new Set(
            blocks.flatMap(({ anchorId }) =>
              provisionAnchorLineage({ jurisdiction, anchor: anchorId }),
            ),
          ),
          absenceOf: (anchor) =>
            provisionAbsence({ blocks, scheme }, anchor).type,
        });
      }
      case "no-act":
        return Result.ok({ type: "not_held" });
      case "no-text-on-date":
        return Result.ok({ type: "no_text_on_date" });
      // Stored as plain text: the act is held, its provisions are not marked.
      case "no-blocks":
        return Result.ok({ type: "unreadable" });
      case "unreadable":
        return unreadable(null);
      default:
        structure satisfies never;
        return panic("Unhandled act structure");
    }
  };

export const readPublicActProvisions = actProvisionsReaderFor(
  legislationPublicReadDb,
);
