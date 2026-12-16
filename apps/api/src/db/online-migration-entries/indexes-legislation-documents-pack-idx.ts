import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-legislation-documents-pack-idx",
  introducedBy: "20261216073536_legislation_documents_pack_indexes",
  lifecycle: "pending",
  type: "indexes",
  // The versions that point into a pack, one index for each pointer.
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "legislation_documents_text_pack_idx" ON public."legislation_documents" USING btree (substring("text_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$')) WHERE substring("text_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$') IS NOT NULL`,
      definitionBody: `ON public.legislation_documents USING btree ("substring"((text_s3_key)::text, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text)) WHERE ("substring"((text_s3_key)::text, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text) IS NOT NULL)`,
      introducedBy: "20261216073536_legislation_documents_pack_indexes",
      isUnique: false,
      name: "legislation_documents_text_pack_idx",
      tableName: "legislation_documents",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "legislation_documents_normalized_pack_idx" ON public."legislation_documents" USING btree (substring("normalized_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$')) WHERE substring("normalized_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$') IS NOT NULL`,
      definitionBody: `ON public.legislation_documents USING btree ("substring"((normalized_s3_key)::text, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text)) WHERE ("substring"((normalized_s3_key)::text, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text) IS NOT NULL)`,
      introducedBy: "20261216073536_legislation_documents_pack_indexes",
      isUnique: false,
      name: "legislation_documents_normalized_pack_idx",
      tableName: "legislation_documents",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "legislation_documents_ast_pack_idx" ON public."legislation_documents" USING btree (substring("ast_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$')) WHERE substring("ast_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$') IS NOT NULL`,
      definitionBody: `ON public.legislation_documents USING btree ("substring"((ast_s3_key)::text, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text)) WHERE ("substring"((ast_s3_key)::text, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text) IS NOT NULL)`,
      introducedBy: "20261216073536_legislation_documents_pack_indexes",
      isUnique: false,
      name: "legislation_documents_ast_pack_idx",
      tableName: "legislation_documents",
    },
  ],
} satisfies OnlineMigrationEntry;
