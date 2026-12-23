import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-contact-extraction-uploads-expiry-idx",
  introducedBy: "20261223200911_contact_extraction_upload_expiry_index",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "contact_extraction_uploads_expiry_idx" ON public."contact_extraction_uploads" USING btree ("expires_at", "id")',
      definitionBody:
        "ON public.contact_extraction_uploads USING btree (expires_at, id)",
      introducedBy: "20261223200911_contact_extraction_upload_expiry_index",
      isUnique: false,
      name: "contact_extraction_uploads_expiry_idx",
      tableName: "contact_extraction_uploads",
    },
  ],
} satisfies OnlineMigrationEntry;
