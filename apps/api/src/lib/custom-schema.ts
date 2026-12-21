import * as v from "valibot";

import { INVOICE_LANGUAGES } from "@stll/api-contract";
import {
  DEFAULT_VARCHAR_MAX_LENGTH,
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_QUERY_PARAM_MAX_BYTES,
} from "@stll/api-contract/limits";
import {
  AUTH_PROVIDER_ID_PATTERN,
  safeIdSchema,
} from "@stll/api-contract/safe-id";
import { uuidSchema } from "@stll/api-contract/uuid";

import {
  AUTH_PROVIDER_ID_TYPES,
  type SafeId,
  type SafeIdType,
} from "@/api/lib/branded-types";
import { utf8ByteLength } from "@/api/lib/json-schema/utf8-byte-length";

type Utf8ByteBounds = { maxBytes: number; maxSegmentBytes?: number };

export type Utf8ByteBoundsKeywords = {
  "x-maxUtf8Bytes"?: Utf8ByteBounds["maxBytes"];
  "x-maxSegmentUtf8Bytes"?: Utf8ByteBounds["maxSegmentBytes"];
};

const UTF8_BYTE_BOUNDS = new WeakMap<object, Utf8ByteBounds>();

export const readUtf8ByteBounds = (action: object) =>
  UTF8_BYTE_BOUNDS.get(action);

/** Byte limits are published as explicit x- keywords, not character limits. */
export const utf8ByteBounds = (bounds: Utf8ByteBounds) => {
  const { maxBytes, maxSegmentBytes } = bounds;
  const check = v.check(
    (value: string) =>
      value.isWellFormed() &&
      utf8ByteLength(value) <= maxBytes &&
      (maxSegmentBytes === undefined ||
        value
          .split("/")
          .every((segment) => utf8ByteLength(segment) <= maxSegmentBytes)),
    "Expected text within its UTF-8 byte limits",
  );
  UTF8_BYTE_BOUNDS.set(check, { ...bounds });
  return check;
};

export { uuidSchema };

/**
 * A shared schema with per-use prose. The branded schemas below are module
 * level values reused by many handlers, so a description belongs to the use
 * site; the pipe wraps the shared value instead of mutating it.
 *
 * The description is carried by the capability-catalog exporter into the
 * committed catalog's `inputSchema`, where it becomes the generated CLI flag's
 * `--help` text and the property prose an MCP client sees.
 */
export const withDescription = <TSchema extends v.GenericSchema>(
  schema: TSchema,
  description: string,
) => v.pipe(schema, v.description(description));

/** Metadata keys `resourcesAreVisible` and the capability exporter read. */
const RESOURCE_KIND_METADATA_KEY = "x-stella-resource-kind";
const RESOURCE_USAGE_METADATA_KEY = "x-stella-resource-usage";

/**
 * The id of a row the auth provider writes (a user, a member, an OAuth
 * consent): base62 from its default generator, or a UUID.
 */
export const authProviderIdSchema = v.pipe(
  v.string(),
  v.regex(AUTH_PROVIDER_ID_PATTERN),
);

/**
 * The id of a stored resource. The metadata names its kind, so the safe
 * handler factories prove every referenced id is visible to the caller before
 * the handler runs; a `creation` id names a resource the request creates.
 */
export const resourceIdSchema = <T extends SafeIdType>(
  resourceKind: T,
  {
    usage = "reference",
    description,
  }: {
    description?: string;
    usage?: "reference" | "creation";
  } = {},
) =>
  v.pipe(
    AUTH_PROVIDER_ID_TYPES.some((kind) => kind === resourceKind)
      ? authProviderIdSchema
      : uuidSchema,
    safeIdSchema,
    v.transform((id): SafeId<T> => id),
    // One metadata step with a fixed shape: a spread of optional steps would
    // leave `v.pipe` without a typed overload, and the id's input type with it.
    v.metadata({
      [RESOURCE_KIND_METADATA_KEY]: resourceKind,
      [RESOURCE_USAGE_METADATA_KEY]: usage,
      ...(description === undefined ? {} : { description }),
    }),
  );

/**
 * A file a multipart body carries, at most `maxBytes` long. Agents and the
 * generated CLI see it as a binary string (`format: "binary"`), which is what
 * a capability's file-input transport is checked against.
 */
export const fileSchema = ({ maxBytes }: { maxBytes: number }) =>
  v.pipe(
    v.file(),
    v.maxSize(maxBytes, `The file is larger than ${String(maxBytes)} bytes`),
  );

export { userIdSchema } from "@stll/api-contract/safe-id";

/** Every name a person gives something; see `display-name.ts` in api-contract. */
export { displayNameSchema } from "@stll/api-contract/display-name";

export const defaultVarcharSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DEFAULT_VARCHAR_MAX_LENGTH),
);

/** A JSON object with caller-defined keys and values; scalars are rejected. */
export const jsonObjectSchema = v.record(v.string(), v.unknown());

export const paginationLimitSchema = (maximum: number) =>
  v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(maximum));

/**
 * A monetary amount in the currency's minor units.
 *
 * The column is `bigint`, so the database would take far more; the ceiling is
 * JavaScript's. The value crosses this boundary as a JSON number and
 * `bigint({ mode: "number" })` reads it back as one, so past
 * `Number.MAX_SAFE_INTEGER` the amount stored is no longer the amount sent --
 * silently, which is the whole reason money carries a brand here.
 */
export const minorUnitAmountSchema = (minimum: number) =>
  v.pipe(
    v.number(),
    v.integer(),
    v.minValue(minimum),
    v.maxValue(Number.MAX_SAFE_INTEGER),
  );

export const PAGINATION_CURSOR_MAX_CHARS = 512;

const PAGINATION_CURSOR_DESCRIPTION =
  "Opaque cursor from a previous page to fetch the next page";

type PaginationCursorOptions = {
  // Endpoints whose cursor encodes more than a keyset (a window, a delegated
  // upstream token) raise the cap; everything else takes the shared one.
  readonly maxChars?: number;
  // The prose an MCP client reads before calling the tool. Name the tool the
  // cursor came from when the generic sentence would leave the caller guessing.
  readonly description?: string;
};

/**
 * The characters every cursor encoder on this surface writes: base64url
 * without padding. Each is unreserved in a URL, so a cursor of `maxChars`
 * characters is `maxChars` bytes of query string, never more.
 */
export const PAGINATION_CURSOR_PATTERN = /^[A-Za-z0-9_-]*$/u;

/**
 * A cursor no encoder here writes: one from an earlier release, or not a
 * cursor at all. Its position is lost either way.
 */
const STALE_PAGINATION_CURSOR_MESSAGE =
  "This cursor does not continue this list. Load the list again from the first page.";

export const paginationCursorSchema = ({
  maxChars = PAGINATION_CURSOR_MAX_CHARS,
  description = PAGINATION_CURSOR_DESCRIPTION,
}: PaginationCursorOptions = {}) =>
  v.pipe(
    v.string(),
    v.maxLength(maxChars, STALE_PAGINATION_CURSOR_MESSAGE),
    v.regex(PAGINATION_CURSOR_PATTERN, STALE_PAGINATION_CURSOR_MESSAGE),
    v.description(description),
  );

/**
 * Search text a GET route reads from its query string: the shared search
 * length, and a UTF-8 byte bound so the parameter fits the edge's query-string
 * limit whatever the script. Clients cut their input with
 * `clampSearchQueryParam`. A route whose matched field is shorter narrows it
 * further with its own `maxLength`.
 */
export const searchQueryParamSchema = v.pipe(
  v.string(),
  v.maxLength(SEARCH_QUERY_MAX_LENGTH),
  v.maxBytes(SEARCH_QUERY_PARAM_MAX_BYTES),
);

export const workspaceParams = <TEntries extends v.ObjectEntries>(
  extra: TEntries,
) => v.object({ workspaceId: resourceIdSchema("workspace"), ...extra });

/** The `:workspaceId` segment every matter route is mounted under. */
export const workspaceSegmentSchema = v.looseObject({
  workspaceId: resourceIdSchema("workspace"),
});

const UNIQUE_ITEMS_CHECKS = new WeakSet<object>();

/** Whether a pipe action came from `uniqueItems`, which renders as `uniqueItems: true`. */
export const isUniqueItemsCheck = (action: object): boolean =>
  UNIQUE_ITEMS_CHECKS.has(action);

/**
 * Every item of the array distinct, as JSON Schema's `uniqueItems`. Items are
 * compared by identity; an array of objects names the primitive `key` two
 * equal items share. Items distinct by key are distinct as values, so the
 * rendered `uniqueItems: true` never admits what the check refuses.
 */
export const uniqueItems = <TItem>(
  key: (item: TItem) => unknown = (item) => item,
) => {
  const check = v.check(
    (items: TItem[]) => new Set(items.map(key)).size === items.length,
    "Items must be unique",
  );
  UNIQUE_ITEMS_CHECKS.add(check);
  return check;
};

/** A language invoices are issued in; an omitted one falls to the defaults. */
export const invoiceLanguageSchema = v.picklist(INVOICE_LANGUAGES);
