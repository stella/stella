import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { paginationCursorSchema } from "@/api/lib/custom-schema";

/** A log export large enough to need more files than this is not one a person opens. */
const LOG_EXPORT_MAX_PARTS = 1000;

/** An export starts where its count was taken, so both hold the same entries. */
export const logExportCursorSchema = paginationCursorSchema({
  description:
    "The cursor of the count of this export, or nextCursor of the file before",
});

/** Which file of an export a request asks for; it only names the file. */
export const logExportPartSchema = v.exactOptional(
  numberFromString(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(LOG_EXPORT_MAX_PARTS),
      v.description("The number of the file, counted from 1"),
    ),
  ),
);
