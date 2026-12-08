import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import {
  MATTER_DEADLINE_JURISDICTIONS,
  MATTER_DEADLINE_LIMITS,
  MATTER_DEADLINE_PERIOD_UNITS,
  MATTER_DEADLINE_SOURCE_TYPE,
} from "@stll/api-contract/matter-deadlines";

import { resourceIdSchema } from "@/api/lib/custom-schema";
import { legislationMatterLinkItemSchema } from "@/api/lib/legal-search/legislation-matter-link-provisions";

const boundedText = (maxLength: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(maxLength));

/** A statutory period as the statute states it: a whole number of units. */
const matterDeadlinePeriodSchema = v.strictObject({
  amount: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(MATTER_DEADLINE_LIMITS.periodMaxAmount),
  ),
  unit: v.picklist(MATTER_DEADLINE_PERIOD_UNITS),
});

/** What the deadline engine counts: a period from a trigger date. */
const matterDeadlineComputeEntries = {
  jurisdiction: v.picklist(MATTER_DEADLINE_JURISDICTIONS),
  triggerDate: apiDateSchema,
  period: matterDeadlinePeriodSchema,
};

export const previewMatterDeadlineBodySchema = v.strictObject(
  matterDeadlineComputeEntries,
);

/** Where the deadline came from; one of the two, never both. */
const matterDeadlineSourceInputSchema = v.variant("type", [
  v.strictObject({
    type: v.literal(MATTER_DEADLINE_SOURCE_TYPE.DOCUMENT_EXCERPT),
    documentId: resourceIdSchema("entity"),
    quote: boundedText(MATTER_DEADLINE_LIMITS.quoteMaxLength),
  }),
  v.strictObject({
    type: v.literal(MATTER_DEADLINE_SOURCE_TYPE.LAWYER_INSTRUCTION),
    instruction: boundedText(MATTER_DEADLINE_LIMITS.instructionMaxLength),
  }),
]);

export const proposeMatterDeadlineBodySchema = v.strictObject({
  label: boundedText(MATTER_DEADLINE_LIMITS.labelMaxLength),
  ...matterDeadlineComputeEntries,
  provision: v.optional(legislationMatterLinkItemSchema),
  source: matterDeadlineSourceInputSchema,
});

export type ProposeMatterDeadlineInput = v.InferOutput<
  typeof proposeMatterDeadlineBodySchema
>;
