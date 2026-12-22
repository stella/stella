import type {
  ContactCustomField,
  ContactDataBox,
  ContactMetadata,
  ContactPersistedMetadata,
} from "@/api/db/schema-validators";
import { toJsonObject, toJsonValue } from "@/api/lib/json-value";
import type { JsonObject } from "@/api/lib/json-value";
import { isRecord } from "@/api/lib/type-guards";

const CONTACT_METADATA_VERSION = 1;
const CONTACT_METADATA_KEYS = new Set([
  "version",
  "dataBoxes",
  "customFields",
  "custom",
]);

type ContactMetadataLegacyInput =
  | ContactPersistedMetadata
  | (Record<string, unknown> & { custom?: JsonObject })
  | null
  | undefined;

const isContactDataBox = (value: unknown): value is ContactDataBox =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["isPrimary"] === "boolean" &&
  (value["label"] === undefined || typeof value["label"] === "string");

const isContactCustomField = (value: unknown): value is ContactCustomField =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["label"] === "string" &&
  typeof value["value"] === "string";

const extractKnownFields = (
  current: ContactMetadataLegacyInput,
): ContactMetadata => {
  if (!isRecord(current)) {
    return {};
  }

  const known: ContactMetadata = {};
  if (Array.isArray(current.dataBoxes)) {
    known.dataBoxes = current.dataBoxes.filter(isContactDataBox);
  }
  if (Array.isArray(current.customFields)) {
    known.customFields = current.customFields.filter(isContactCustomField);
  }
  return known;
};

const extractLegacyCustom = (
  current: ContactMetadataLegacyInput,
): JsonObject | undefined => {
  if (!isRecord(current)) {
    return undefined;
  }

  const custom: JsonObject = {
    ...(isRecord(current.custom) ? toJsonObject(current.custom) : {}),
    ...Object.fromEntries(
      Object.entries(current).flatMap(([key, value]) =>
        !CONTACT_METADATA_KEYS.has(key)
          ? [[key, toJsonValue(value)] as const]
          : [],
      ),
    ),
  };

  return Object.keys(custom).length > 0 ? custom : undefined;
};

// Re-import can stamp version 1 while retaining top-level legacy fields.
// Leave unknown versions to response validation.
export const contactMetadataForRead = <T extends ContactMetadataLegacyInput>(
  current: T,
) => {
  if (
    !isRecord(current) ||
    ("version" in current &&
      (current.version !== CONTACT_METADATA_VERSION ||
        Object.keys(current).every((key) => CONTACT_METADATA_KEYS.has(key))))
  ) {
    return current;
  }

  const custom = extractLegacyCustom(current);
  return {
    ...current,
    version: CONTACT_METADATA_VERSION,
    ...(custom ? { custom } : {}),
  } as const;
};

export const normalizeContactMetadata = (
  metadata: ContactMetadata | null | undefined,
): ContactPersistedMetadata | null | undefined => {
  if (!metadata) {
    return metadata;
  }

  const normalized: ContactPersistedMetadata = {
    version: CONTACT_METADATA_VERSION,
  };

  if (metadata.dataBoxes !== undefined) {
    normalized.dataBoxes = metadata.dataBoxes.map((dataBox) => ({
      ...dataBox,
      id: dataBox.id.toLowerCase(),
    }));
  }

  if (metadata.customFields !== undefined) {
    normalized.customFields = metadata.customFields;
  }

  return normalized;
};

export const mergeContactMetadata = (
  current: ContactMetadataLegacyInput,
  metadata: ContactMetadata | null | undefined,
): ContactPersistedMetadata | null | undefined => {
  const normalized = normalizeContactMetadata(metadata);
  if (!normalized) {
    return normalized;
  }

  const legacyCustom = extractLegacyCustom(current);
  const knownFields = extractKnownFields(current);

  return {
    ...knownFields,
    ...normalized,
    ...(legacyCustom ? { custom: legacyCustom } : {}),
  };
};
