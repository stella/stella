import { panic, Result, TaggedError } from "better-result";

import { resolveStatuteExpressionBatch } from "@/api/handlers/legislation/by-eli";
import { provisionAnchorLineage } from "@/api/lib/case-law/provision-anchor-lineage";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";

import type { ActProvisionsReader } from "./extract-citations";

class ActProvisionsReadError extends TaggedError("ActProvisionsReadError")<{
  message: string;
  cause: unknown;
}> {}

const SURFACE = "search";

/**
 * The provisions of the act's wording on the given day, read from the public
 * corpus: every anchor the wording carries and every one it sits under.
 */
export const actProvisionsReaderFor =
  (legislationDb: LegislationReadDb): ActProvisionsReader =>
  async ({ eli, jurisdiction, citedOn }) => {
    const read = await Result.tryPromise({
      try: async () => {
        const [row] = await resolveStatuteExpressionBatch(
          [{ country: jurisdiction, eli, asOf: citedOn }],
          legislationDb,
          SURFACE,
        );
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
    });
    if (Result.isError(read)) {
      return read;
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
        // The act is held and its text could not be read: that says nothing
        // of its provisions, so it must not read as an answer.
        return Result.err(
          new ActProvisionsReadError({
            message: "The act's stored text could not be read",
            cause: null,
          }),
        );
      default:
        structure satisfies never;
        return panic("Unhandled act structure");
    }
  };

export const readPublicActProvisions = actProvisionsReaderFor(
  legislationPublicReadDb,
);
