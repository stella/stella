import * as v from "valibot";

const CONTACT_EXPORT_FORMATS = ["csv", "json"] as const;
export type ContactExportFormat = (typeof CONTACT_EXPORT_FORMATS)[number];

export const CONTACT_EXPORT_MEDIA_TYPES = {
  csv: "text/csv; charset=utf-8",
  json: "application/json",
} as const satisfies Record<ContactExportFormat, string>;

export const contactExport = {
  method: "GET",
  path: "/v1/contacts/export",
  query: v.object({
    format: v.optional(v.picklist(CONTACT_EXPORT_FORMATS)),
  }),
  transport: {
    type: "file-response",
    response: { mediaTypes: Object.values(CONTACT_EXPORT_MEDIA_TYPES) },
  },
} as const;
