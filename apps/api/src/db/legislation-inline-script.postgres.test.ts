import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { stellaPublicLawReader } from "@/api/db/rls";
import { INLINE_SCRIPT_VERSION } from "@/api/lib/legal-search/legislation-ingestion-types";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import { withGatedTestClients } from "@/api/tests/gated-test-database";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("inline script mark (postgres)", () => {
  test("the migrations give the public reader no right to the script mark", async () => {
    const url =
      process.env["DATABASE_URL"] ?? panic("DATABASE_URL is required");
    await withGatedTestClients(url, async ({ openClient }) => {
      const rows = await openClient({ max: 1 }).sql`
        SELECT
          has_column_privilege(${stellaPublicLawReader.name}, 'legislation_documents', 'inline_script_version', 'SELECT') AS mark,
          has_column_privilege(${stellaPublicLawReader.name}, 'legislation_documents', 'fulltext', 'SELECT') AS text`;
      expect(rows).toEqual([{ mark: false, text: true }]);
    });
  });

  test("migrated script mark follows the schema and the wording", async () => {
    const url =
      process.env["DATABASE_URL"] ?? panic("DATABASE_URL is required");
    await withGatedTestClients(url, async ({ openClient }) => {
      const client = openClient({ max: 1 }).sql;
      const source = Bun.randomUUIDv7();
      const id = Bun.randomUUIDv7();
      await client.begin(async (tx) => {
        // UPDATE OF is part of the cost contract: unrelated writes must not detoast metadata.
        const triggers = await tx`
          SELECT pg_get_triggerdef(t.oid) AS definition, p.prosecdef,
            p.proowner = c.relowner AS same_owner,
            has_column_privilege(${stellaPublicLawReader.name}, t.tgrelid, 'metadata', 'SELECT') AS metadata,
            has_function_privilege(${stellaPublicLawReader.name}, p.oid, 'EXECUTE') AS callable
          FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
          JOIN pg_class c ON c.oid = t.tgrelid
          WHERE t.tgrelid = 'legislation_documents'::regclass
            AND t.tgname = 'legislation_inline_script_version' AND t.tgenabled = 'O'`;
        expect(triggers).toEqual([
          {
            definition: expect.stringContaining(
              "BEFORE INSERT OR UPDATE OF metadata, inline_script_version ON",
            ),
            prosecdef: false,
            same_owner: true,
            metadata: false,
            callable: false,
          },
        ]);
        await tx`INSERT INTO legislation_sources (id, adapter_key, name)
          VALUES (${source}, ${source}, 'Script test')`;
        await tx`INSERT INTO legislation_documents (id, source_id, eli, title, country, language)
          VALUES (${id}, ${source}, ${id}, 'Script test', 'CZE', 'cs')`;
        const forced =
          await tx`UPDATE legislation_documents SET inline_script_version = 1
          WHERE id = ${id} RETURNING inline_script_version`;
        expect(forced).toEqual([{ inline_script_version: null }]);
        const upsert =
          await tx`INSERT INTO legislation_documents (id, source_id, eli, title, country, language, metadata)
          VALUES (${id}, ${source}, ${id}, 'Script test', 'CZE', 'cs', '{"inlineScriptVersion":1}')
          ON CONFLICT (id) DO UPDATE SET metadata = excluded.metadata
          RETURNING inline_script_version`;
        expect(upsert).toEqual([
          { inline_script_version: INLINE_SCRIPT_VERSION },
        ]);
        for (const [value, expected] of [
          ['"text"', null],
          ['"1"', null],
          ["1", INLINE_SCRIPT_VERSION],
          ["1.0", INLINE_SCRIPT_VERSION],
          ["1.5", null],
          ["1e1000", null],
          ["true", null],
          ["null", null],
          ["[1]", null],
          ["{}", null],
        ] as const) {
          const metadata = `{"inlineScriptVersion":${value}}`;
          const rows =
            await tx`UPDATE legislation_documents SET metadata = ${metadata}::text::jsonb
            WHERE id = ${id} RETURNING inline_script_version`;
          expect(rows).toEqual([{ inline_script_version: expected }]);
        }
        await tx`UPDATE legislation_documents SET metadata = NULL WHERE id = ${id}`;
        const read = async () => {
          const rows =
            await tx`SELECT inline_script_version AS "inlineScriptVersion"
            FROM legislation_documents WHERE id = ${id}`;
          return v.parse(
            v.tuple([
              v.object({
                inlineScriptVersion: v.nullable(
                  v.literal(INLINE_SCRIPT_VERSION),
                ),
              }),
            ]),
            rows,
          );
        };
        expect(await read()).toEqual([{ inlineScriptVersion: null }]);
        await tx`UPDATE legislation_documents SET fulltext = '10^7', metadata = '{"inlineScriptVersion":1}' WHERE id = ${id}`;
        expect(await read()).toEqual([
          { inlineScriptVersion: INLINE_SCRIPT_VERSION },
        ]);
        await tx`UPDATE legislation_documents SET fulltext = '107', metadata = '{}' WHERE id = ${id}`;
        const rewritten = await read();
        expect(rewritten).toEqual([{ inlineScriptVersion: null }]);
        expect(inlineScriptWarning(rewritten[0])).toHaveProperty(
          "inlineScriptWarning",
        );
        await tx`DELETE FROM legislation_documents WHERE id = ${id}`;
        await tx`DELETE FROM legislation_sources WHERE id = ${source}`;
      });
    });
  });
});
