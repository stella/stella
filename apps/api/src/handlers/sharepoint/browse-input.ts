import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { SHAREPOINT_ROOT_ITEM_ID } from "@stll/api-contract/sharepoint";

import { paginationCursorSchema } from "@/api/lib/custom-schema";

// Microsoft Graph ids are opaque: site ids join a host name and two GUIDs
// with commas, drive ids are base64url with a `b!` prefix, item ids are
// alphanumeric with `!` on personal drives. The pattern admits exactly those
// characters and must start alphanumeric, so an id can never carry a path
// separator, a query, or a `.`/`..` dot segment into the Graph URL it is
// encoded into.
const GRAPH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._,!-]*$/u;
const GRAPH_ID_MAX_LENGTH = 512;
// Drive ids run to 66 characters (`b!` and 64 base64url) and item ids to 34
// on business drives, shorter on personal ones. Both travel in one request
// path, so each keeps to well over twice its longest known shape while the
// pair still fits the edge's path limit.
const GRAPH_DRIVE_ITEM_ID_MAX_LENGTH = 160;

const graphIdSchema = (description: string, maxLength = GRAPH_ID_MAX_LENGTH) =>
  v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(maxLength),
    v.regex(GRAPH_ID_PATTERN),
    v.description(description),
  );

export const sharepointSiteIdSchema = graphIdSchema(
  "SharePoint site id, as returned by the site listing",
);

export const sharepointDriveIdSchema = graphIdSchema(
  "Drive (document library or OneDrive) id, as returned by a drive listing",
  GRAPH_DRIVE_ITEM_ID_MAX_LENGTH,
);

export const sharepointFolderIdSchema = graphIdSchema(
  `Folder item id from a previous listing, or "${SHAREPOINT_ROOT_ITEM_ID}" for the top of the drive`,
  GRAPH_DRIVE_ITEM_ID_MAX_LENGTH,
);

export const sharepointFileIdSchema = graphIdSchema(
  "File item id from a folder listing",
  GRAPH_DRIVE_ITEM_ID_MAX_LENGTH,
);

/** A Graph next-page query string can run long; the bound is still finite. */
export const sharepointCursorSchema = paginationCursorSchema({
  maxChars: 4096,
});

export const SHAREPOINT_DEFAULT_PAGE_SIZE = 100;

export const sharepointLimitSchema = numberFromString(
  v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(200)),
);
