import * as v from "valibot";

import {
  AUTH_PROVIDER_ID_TYPES,
  authProviderIdSchema,
  type SafeId,
  safeIdSchema,
  type SafeIdType,
} from "./safe-id";
import { uuidSchema } from "./uuid";

/** Metadata keys `resourcesAreVisible` and the capability exporter read. */
const RESOURCE_KIND_METADATA_KEY = "x-stella-resource-kind";
const RESOURCE_USAGE_METADATA_KEY = "x-stella-resource-usage";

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
