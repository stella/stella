import type { OnlineMigrationEntry } from "../online-migration-entry";

// The library list in its three orders, the books still being read, and the
// lookups an import finds an existing book by.
export default {
  id: "indexes-library-list",
  introducedBy: "20261223004000_library_list_keys",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "library_works_org_title_idx" ON public."library_works" USING btree ("organization_id", "title_key" COLLATE "C", "id")`,
      definitionBody: `ON public.library_works USING btree (organization_id, title_key COLLATE "C", id)`,
      introducedBy: "20261223004000_library_list_keys",
      isUnique: false,
      name: "library_works_org_title_idx",
      tableName: "library_works",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "library_works_org_act_idx" ON public."library_works" USING btree ("organization_id", "primary_act_eli")`,
      definitionBody: `ON public.library_works USING btree (organization_id, primary_act_eli)`,
      introducedBy: "20261223004000_library_list_keys",
      isUnique: false,
      name: "library_works_org_act_idx",
      tableName: "library_works",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "library_editions_org_year_idx" ON public."library_editions" USING btree ("organization_id", "publication_year", "id") WHERE "publication_year" IS NOT NULL`,
      definitionBody: `ON public.library_editions USING btree (organization_id, publication_year, id) WHERE (publication_year IS NOT NULL)`,
      introducedBy: "20261223004000_library_list_keys",
      isUnique: false,
      name: "library_editions_org_year_idx",
      tableName: "library_editions",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "library_editions_org_isbn_idx" ON public."library_editions" USING btree ("organization_id", "isbn_key") WHERE "isbn_key" IS NOT NULL`,
      definitionBody: `ON public.library_editions USING btree (organization_id, isbn_key) WHERE (isbn_key IS NOT NULL)`,
      introducedBy: "20261223004000_library_list_keys",
      isUnique: false,
      name: "library_editions_org_isbn_idx",
      tableName: "library_editions",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "library_editions_org_source_sha_idx" ON public."library_editions" USING btree ("organization_id", "source_sha256_hex")`,
      definitionBody: `ON public.library_editions USING btree (organization_id, source_sha256_hex)`,
      introducedBy: "20261223004000_library_list_keys",
      isUnique: false,
      name: "library_editions_org_source_sha_idx",
      tableName: "library_editions",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "library_revisions_org_unfinished_idx" ON public."library_revisions" USING btree ("organization_id", "edition_id") WHERE ("parse_status" <> 'ready' OR "citation_status" <> 'ready')`,
      definitionBody: `ON public.library_revisions USING btree (organization_id, edition_id) WHERE ((parse_status <> 'ready'::text) OR (citation_status <> 'ready'::text))`,
      introducedBy: "20261223004000_library_list_keys",
      isUnique: false,
      name: "library_revisions_org_unfinished_idx",
      tableName: "library_revisions",
    },
  ],
} satisfies OnlineMigrationEntry;
