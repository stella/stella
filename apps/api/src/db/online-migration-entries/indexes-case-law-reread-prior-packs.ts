import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-reread-prior-packs",
  introducedBy: "20261226153000_case_law_reread_prior_keys",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "case_law_reread_items_prior_text_pack_idx" ON public."case_law_reread_items" USING btree (substring("prior_text_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$')) WHERE substring("prior_text_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$') IS NOT NULL`,
      definitionBody: `ON public.case_law_reread_items USING btree ("substring"(prior_text_s3_key, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text)) WHERE ("substring"(prior_text_s3_key, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text) IS NOT NULL)`,
      introducedBy: "20261226153000_case_law_reread_prior_keys",
      isUnique: false,
      name: "case_law_reread_items_prior_text_pack_idx",
      tableName: "case_law_reread_items",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "case_law_reread_items_prior_normalized_pack_idx" ON public."case_law_reread_items" USING btree (substring("prior_normalized_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$')) WHERE substring("prior_normalized_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$') IS NOT NULL`,
      definitionBody: `ON public.case_law_reread_items USING btree ("substring"(prior_normalized_s3_key, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text)) WHERE ("substring"(prior_normalized_s3_key, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text) IS NOT NULL)`,
      introducedBy: "20261226153000_case_law_reread_prior_keys",
      isUnique: false,
      name: "case_law_reread_items_prior_normalized_pack_idx",
      tableName: "case_law_reread_items",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "case_law_reread_items_prior_ast_pack_idx" ON public."case_law_reread_items" USING btree (substring("prior_ast_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$')) WHERE substring("prior_ast_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$') IS NOT NULL`,
      definitionBody: `ON public.case_law_reread_items USING btree ("substring"(prior_ast_s3_key, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text)) WHERE ("substring"(prior_ast_s3_key, '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'::text) IS NOT NULL)`,
      introducedBy: "20261226153000_case_law_reread_prior_keys",
      isUnique: false,
      name: "case_law_reread_items_prior_ast_pack_idx",
      tableName: "case_law_reread_items",
    },
  ],
} satisfies OnlineMigrationEntry;
