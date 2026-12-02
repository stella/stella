import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import type { Transaction } from "@/api/db/types";
import { toSafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

import { resolveLegislationAddressesTx } from "./address-owner";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const sourceId = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000f01",
);
const eli = "eli/cz/sb/2040/700";
const rowId = (last: string) => `019dd47d-f507-7c84-b827-00000000000${last}`;

describe.skipIf(!enabled)("legislation address transactions", () => {
  for (const mode of ["cross-work", "expressions", "backfill"] as const) {
    test(`${mode} retains address ownership across both commit orders`, async () => {
      if (databaseUrl === undefined) {
        panic("DATABASE_URL required");
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const client = openClient().sql;
        const schema = `address_${Bun.randomUUIDv7().replaceAll("-", "")}`;
        await client.unsafe(`CREATE SCHEMA ${schema}`);
        try {
          await client.unsafe(`CREATE TABLE ${schema}.legislation_documents (
            id uuid PRIMARY KEY, source_id uuid NOT NULL, country text NOT NULL,
            eli text NOT NULL, language text NOT NULL, title text NOT NULL,
            slug text, version_valid_from date, window_disposition text NOT NULL
          )`);
          const claim = (actor: "a" | "b") => async (tx: Transaction) => {
            await tx.execute(
              sql.raw(`SET LOCAL search_path TO ${schema}, public`),
            );
            const workEli =
              mode === "cross-work" && actor === "b"
                ? "https://example.test/other/eli/cz/sb/2040/700"
                : eli;
            const title =
              mode === "cross-work" ? "Same title" : `Observed ${actor}`;
            const [address] = await resolveLegislationAddressesTx(tx, [
              {
                sourceId,
                country: "CZE",
                eli: workEli,
                language: "cs",
                title,
                existingSlug: null,
              },
            ]);
            const slug = address?.slug;
            if (slug === undefined || slug === null) {
              panic("Fixture address missing");
            }
            if (mode === "backfill" && actor === "a") {
              await tx.execute(sql`UPDATE legislation_documents SET slug = ${slug}
                WHERE id = ${rowId("2")}::uuid AND slug IS NULL`);
            } else {
              await tx.execute(sql`INSERT INTO legislation_documents
                (id,source_id,country,eli,language,title,slug,version_valid_from,window_disposition)
                VALUES (${rowId(actor === "a" ? "2" : "3")}::uuid,${sourceId}::uuid,'CZE',${workEli},'cs',${title},${slug},'2026-01-01','applicable')`);
            }
          };
          await withInterleaving({
            databaseUrl,
            a: { steps: [{ name: "claim", run: claim("a") }] },
            b: { steps: [{ name: "claim", run: claim("b") }] },
            schedules: [
              ["a.claim", "b.claim", "a.commit", "b.commit"],
              ["b.claim", "a.claim", "b.commit", "a.commit"],
            ],
            reset: async () => {
              await client.unsafe(`TRUNCATE ${schema}.legislation_documents`);
              if (mode === "backfill") {
                await client.unsafe(
                  `INSERT INTO ${schema}.legislation_documents
                  (id,source_id,country,eli,language,title,slug,version_valid_from,window_disposition)
                  VALUES ($1,$2,'CZE',$3,'cs','Original','700-2040-sb-stored-address','2024-01-01','applicable'),
                         ($4,$2,'CZE',$3,'cs','New title',NULL,'2025-01-01','applicable')`,
                  [rowId("1"), sourceId, eli, rowId("2")],
                );
              }
            },
            readState: async () =>
              await client.unsafe<{ slug: string | null }[]>(
                `SELECT slug FROM ${schema}.legislation_documents ORDER BY id`,
              ),
            invariant: ({ outcomes, state, blocked }) => {
              expect(blocked).toHaveLength(1);
              const results = [outcomes.a, outcomes.b];
              if (mode === "cross-work") {
                expect(
                  results.filter((result) => result.status === "committed"),
                ).toHaveLength(2);
                expect(state).toHaveLength(2);
                expect(new Set(state.map((row) => row.slug)).size).toBe(2);
                expect(
                  state.filter((row) => row.slug === "700-2040-sb-same-title"),
                ).toHaveLength(1);
                expect(
                  state.filter((row) =>
                    row.slug?.startsWith("700-2040-sb-same-title-work-"),
                  ),
                ).toHaveLength(1);
              } else {
                expect(results.map((result) => result.status)).toEqual([
                  "committed",
                  "committed",
                ]);
                expect(new Set(state.map((row) => row.slug)).size).toBe(1);
                expect(state).toHaveLength(mode === "backfill" ? 3 : 2);
                if (mode === "backfill") {
                  expect(state[0]?.slug).toBe("700-2040-sb-stored-address");
                }
              }
            },
          });
        } finally {
          await client.unsafe(`DROP SCHEMA ${schema} CASCADE`);
        }
      });
    });
  }
});
