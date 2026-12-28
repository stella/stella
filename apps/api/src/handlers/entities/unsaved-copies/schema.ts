import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { resourceIdSchema } from "@/api/lib/custom-schema";

/** PostgreSQL's largest `integer`. */
const MAX_REVISION = 2_147_483_647;

/** Counts the states of one run of an editor, from 1. */
export const unsavedCopyRevisionSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(MAX_REVISION),
);

/** The same number as a form field. */
export const unsavedCopyRevisionFieldSchema = numberFromString(
  unsavedCopyRevisionSchema,
);

/** The copy a stored draft makes needless, as form fields sent together. */
export const heldUnsavedCopyFields = {
  unsavedCopyId: v.optional(resourceIdSchema("unsavedDocumentCopy")),
  unsavedCopyRevision: v.optional(unsavedCopyRevisionFieldSchema),
};
