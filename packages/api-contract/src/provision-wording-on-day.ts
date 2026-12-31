import * as v from "valibot";

import { WORDING_UNDETERMINED_REASONS } from "@stll/legal-ast/provision-wording";

import {
  EXCLUSIVE_END_DESCRIPTION,
  STATED_UNTIL,
  type StatedUntil,
} from "./legislation-expression";

const anchorSchema = v.pipe(v.string(), v.maxLength(1024));
/**
 * A calendar day as a bounded string, for browser-bundled readers. The API
 * contract checks that the day exists.
 */
export const boundedDaySchema = v.pipe(v.string(), v.maxLength(10));

/** The stored end of a version's window, null while nothing ends it. */
export const exclusiveEndSchema = v.pipe(
  v.nullable(v.string()),
  v.description(EXCLUSIVE_END_DESCRIPTION),
);

export const statedUntilSchema = v.pipe(
  v.strictObject({
    type: v.literal(STATED_UNTIL),
    on: boundedDaySchema,
  }),
  v.description(EXCLUSIVE_END_DESCRIPTION),
) satisfies v.GenericSchema<StatedUntil>;

const wordingTypeSchema = v.picklist(["until", "from"]);

/** The most wordings of one provision a preview shows. */
export const PREVIEW_PRINTED_WORDINGS_MAX = 8;

/** Which wording a provision's preview shows, where a statute prints dated ones. */
export const provisionWordingOnDaySchema = v.variant("status", [
  /** The statute prints the provision once and states no date for it. */
  v.strictObject({ status: v.literal("undated") }),
  /** The wording the day reads, with the date it states for itself. */
  v.strictObject({
    status: v.literal("dated"),
    type: wordingTypeSchema,
    date: v.nullable(boundedDaySchema),
  }),
  /** No wording is determined for the day: the blocks hold every one. */
  v.strictObject({
    status: v.literal("undetermined"),
    reason: v.picklist(WORDING_UNDETERMINED_REASONS),
    printed: v.pipe(
      v.array(
        v.strictObject({
          anchorId: anchorSchema,
          type: v.nullable(wordingTypeSchema),
          date: v.nullable(boundedDaySchema),
          /** Where in the blocks this wording begins; null when it has no text. */
          blockId: v.nullable(anchorSchema),
        }),
      ),
      v.maxLength(PREVIEW_PRINTED_WORDINGS_MAX),
    ),
  }),
]);

export type ProvisionWordingOnDay = v.InferOutput<
  typeof provisionWordingOnDaySchema
>;
