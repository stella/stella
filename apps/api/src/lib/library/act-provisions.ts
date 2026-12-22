import { Result, TaggedError } from "better-result";

import { resolveStatuteExpressionBatch } from "@/api/handlers/legislation/by-eli";
import { provisionAnchorLineage } from "@/api/lib/case-law/provision-anchor-lineage";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";

import type { ActProvisions, ActProvisionsReader } from "./extract-citations";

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
  async ({ eli, jurisdiction, citedOn }) =>
    await Result.tryPromise({
      try: async (): Promise<ActProvisions> => {
        const [row] = await resolveStatuteExpressionBatch(
          [{ country: jurisdiction, eli, asOf: citedOn }],
          legislationDb,
          SURFACE,
        );
        if (row === undefined) {
          return { type: "not_held" };
        }
        const structure = await readVersionBlocks({
          row,
          legislationDb,
          step: "library.actProvisions",
          surface: SURFACE,
        });
        if (structure.type !== "blocks") {
          return { type: "not_held" };
        }
        return {
          type: "provisions",
          anchors: new Set(
            structure.blocks.flatMap(({ anchorId }) =>
              provisionAnchorLineage({ jurisdiction, anchor: anchorId }),
            ),
          ),
        };
      },
      catch: (cause) =>
        new ActProvisionsReadError({
          message: "Could not read the act's provisions",
          cause,
        }),
    });

export const readPublicActProvisions = actProvisionsReaderFor(
  legislationPublicReadDb,
);
