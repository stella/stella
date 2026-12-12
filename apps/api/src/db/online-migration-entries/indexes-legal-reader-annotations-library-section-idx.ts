import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-legal-reader-annotations-library-section-idx",
  introducedBy: "20261212095429_reader_annotation_library_editions",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      introducedBy: { type: "code", owner: "src/db/online-migrations.ts" },
      // Lists one library section shard's marks oldest first and serves
      // section-level cascade deletes.
      createSql:
        'CREATE INDEX CONCURRENTLY "legal_reader_annotations_library_section_idx" ON public."legal_reader_annotations" (organization_id, target_id, library_section_id, created_at, id) WHERE library_section_id IS NOT NULL',
      definitionBody:
        "ON public.legal_reader_annotations USING btree (organization_id, target_id, library_section_id, created_at, id) WHERE (library_section_id IS NOT NULL)",
      isUnique: false,
      name: "legal_reader_annotations_library_section_idx",
      tableName: "legal_reader_annotations",
    },
  ],
} satisfies OnlineMigrationEntry;
