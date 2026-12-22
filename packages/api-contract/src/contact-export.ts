import * as v from "valibot";

import {
  CONTACT_IMPORT_FIELDS,
  CONTACT_IMPORT_SCHEMA_VERSION,
} from "./contact-import";

const CONTACT_EXPORT_FORMATS = ["csv", "json"] as const;
export type ContactExportFormat = (typeof CONTACT_EXPORT_FORMATS)[number];

export const CONTACT_EXPORT_MEDIA_TYPES = {
  csv: "text/csv; charset=utf-8",
  json: "application/json",
} as const satisfies Record<ContactExportFormat, string>;

export const contactExportSchema = v.object({
  version: v.literal(CONTACT_IMPORT_SCHEMA_VERSION),
  contacts: v.array(
    v.strictObject(v.entriesFromList(CONTACT_IMPORT_FIELDS, v.string())),
  ),
});
export const CONTACT_EXPORT_HEADER = CONTACT_IMPORT_FIELDS.join(",");

export const contactExport = {
  method: "GET",
  path: "/v1/contacts/export",
  query: v.object({
    format: v.optional(v.picklist(CONTACT_EXPORT_FORMATS)),
  }),
  encodeJsonFile: (payload: v.InferOutput<typeof contactExportSchema>) =>
    JSON.stringify(payload),
  transport: {
    type: "file-response",
    response: { mediaTypes: Object.values(CONTACT_EXPORT_MEDIA_TYPES) },
  },
} as const;

export const resolveContactExportVariant = (
  query: v.InferOutput<typeof contactExport.query>,
) => {
  const format = query.format ?? "csv";
  return { format, mediaType: CONTACT_EXPORT_MEDIA_TYPES[format] };
};

// Verify the envelope without copying a potentially large export.
export const matchesContactExportEnvelope = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "version" in value &&
  value.version === CONTACT_IMPORT_SCHEMA_VERSION &&
  "contacts" in value &&
  Array.isArray(value.contacts);

const mediaTypeEssence = (value: string) =>
  value.split(";", 1).at(0)?.trim().toLowerCase();

export const matchesContactExportVariant = (
  variant: ReturnType<typeof resolveContactExportVariant>,
  response: Response,
) =>
  response.status === 200 &&
  response.body !== null &&
  mediaTypeEssence(response.headers.get("content-type") ?? "") ===
    mediaTypeEssence(variant.mediaType);
