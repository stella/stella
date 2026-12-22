import { panic, Result, TaggedError } from "better-result";

import { resolveStatuteExpressionBatch } from "@/api/handlers/legislation/by-eli";
import { provisionAnchorLineage } from "@/api/lib/case-law/provision-anchor-lineage";
import { corpusReadFailureIsPermanent } from "@/api/lib/legal-search/corpus-storage";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import type { ActProvisionsReader } from "./extract-citations";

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

const SURFACE = "search";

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
            SURFACE,
          );
          documentId = row?.id;
          return row === undefined
            ? ({ type: "no-act" } as const)
            : await readVersionBlocks({
                row,
                legislationDb,
                step: "library.actProvisions",
                surface: SURFACE,
              });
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
      case "blocks":
        return Result.ok({
          type: "provisions",
          anchors: new Set(
            structure.blocks.flatMap(({ anchorId }) =>
              provisionAnchorLineage({ jurisdiction, anchor: anchorId }),
            ),
          ),
        });
      case "no-act":
      case "no-blocks":
        return Result.ok({ type: "not_held" });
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
