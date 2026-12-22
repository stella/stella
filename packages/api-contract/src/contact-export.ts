import * as v from "valibot";

import { undeclared } from "./browser-response";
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

const exportQuery = v.object({
  format: v.optional(v.picklist(CONTACT_EXPORT_FORMATS)),
});

export const contactExport = {
  method: "GET",
  path: "/v1/contacts/export",
  query: exportQuery,
  reader: {
    type: "file",
    variants: CONTACT_EXPORT_FORMATS.map((format) => ({ format })),
    bind: ({ validateCsv }: { validateCsv: (value: unknown) => boolean }) => ({
      200: {
        type: "variant",
        select: (query: URLSearchParams) => {
          const parsed = v.safeParse(exportQuery, Object.fromEntries(query));
          if (!parsed.success || query.getAll("format").length > 1) {
            return undeclared;
          }
          const variant = resolveContactExportVariant(parsed.output);
          return {
            type: "allowed",
            mediaTypes: [variant.mediaType],
            validate:
              variant.format === "json"
                ? (value: unknown) => v.is(contactExportSchema, value)
                : validateCsv,
            accepts:
              variant.format === "json"
                ? matchesContactExportEnvelope
                : (value: unknown) =>
                    typeof value === "string" && value.length > 0,
          } as const;
        },
      } as const,
    }),
  },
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
