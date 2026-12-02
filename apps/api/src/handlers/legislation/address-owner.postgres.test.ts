import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { STATUTE_SLUG_PATTERN } from "@stll/api-contract/statute-route";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import type { Transaction } from "@/api/db/types";
import { toSafeId } from "@/api/lib/branded-types";
import { withAggregateAdvisoryBatch } from "@/api/lib/db/aggregate-lock";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

import { resolveLegislationAddressesTx } from "./address-owner";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const VARCHAR_VALUE_TOO_LONG_SQLSTATE = "22001";
const sourceId = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000f01",
);
const eli = "eli/cz/sb/2040/700";
const rowId = (last: string) => `019dd47d-f507-7c84-b827-00000000000${last}`;

describe.skipIf(!enabled)("legislation address transactions", () => {
  for (const aggregate of [
    "legislationAddress",
    "legislationAmendmentWork",
  ] as const) {
    test(`${aggregate} opposing overlapping input sets acquire without deadlock`, async () => {
      if (databaseUrl === undefined) {
        panic("DATABASE_URL required");
      }
      const acquire = (reverse: boolean) => async (tx: Transaction) => {
        const options =
          aggregate === "legislationAddress"
            ? {
                aggregate,
                ids: [
                  { country: "CZE", slug: "701-2040-sb-a" },
                  { country: "CZE", slug: "702-2040-sb-b" },
                ],
              }
            : {
                aggregate,
                ids: [
                  { sourceId, eli: "eli/cz/sb/2040/701", language: "cs" },
                  { sourceId, eli: "eli/cz/sb/2040/702", language: "cs" },
                ],
              };
        if (reverse) {
          options.ids.reverse();
        }
        await withAggregateAdvisoryBatch({ ...options, tx });
      };
      await withInterleaving({
        databaseUrl,
        a: { steps: [{ name: "batch", run: acquire(false) }] },
        b: { steps: [{ name: "batch", run: acquire(true) }] },
        schedules: [
          ["a.batch", "b.batch", "a.commit", "b.commit"],
          ["b.batch", "a.batch", "b.commit", "a.commit"],
        ],
        reset: async () => {},
        readState: async () => null,
        invariant: ({ outcomes, blocked }) => {
          expect(blocked).toHaveLength(1);
          expect(outcomes.a.status).toBe("committed");
          expect(outcomes.b.status).toBe("committed");
        },
      });
    });
  }
  for (const mode of [
    "cross-work",
    "expressions",
    "backfill",
    "newcomer-backfill",
    "long-base",
  ] as const) {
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
            slug varchar(256) CHECK (slug IS NULL OR slug ~ '${STATUTE_SLUG_PATTERN}'), version_valid_from date, window_disposition text NOT NULL
          )`);
          const claim = (actor: "a" | "b") => async (tx: Transaction) => {
            await tx.execute(
              sql.raw(`SET LOCAL search_path TO ${schema}, public`),
            );
            const workEli =
              (mode === "cross-work" ||
                mode === "newcomer-backfill" ||
                mode === "long-base") &&
              actor === "b"
                ? "https://example.test/other/eli/cz/sb/2040/700"
                : eli;
            let title = `Observed ${actor}`;
            if (mode === "cross-work" || mode === "newcomer-backfill") {
              title = "Same title";
            }
            if (mode === "long-base") {
              title = "a".repeat(400);
            }
            const [address] = await resolveLegislationAddressesTx(tx, [
              {
                sourceId,
                country: "CZE",
                eli: workEli,
                language: "cs",
                title,
                existingAddress: null,
              },
            ]);
            const slug = address?.slug;
            if (slug === undefined || slug === null) {
              panic("Fixture address missing");
            }
            if (
              (mode === "backfill" || mode === "newcomer-backfill") &&
              actor === "a"
            ) {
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
              if (mode === "newcomer-backfill") {
                await client.unsafe(
                  `INSERT INTO ${schema}.legislation_documents
                  (id,source_id,country,eli,language,title,slug,version_valid_from,window_disposition)
                  VALUES ($1,$2,'CZE',$3,'cs','Same title',NULL,'2024-01-01','applicable')`,
                  [rowId("2"), sourceId, eli],
                );
              }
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
              if (mode === "long-base") {
                expect(outcomes.a.status).toBe("committed");
                expect(outcomes.b.status).toBe("committed");
                const base = `700-2040-sb-${"a".repeat(244)}`;
                const otherEli =
                  "https://example.test/other/eli/cz/sb/2040/700";
                const suffixes = [eli, otherEli].map(
                  (workEli) =>
                    `-work-${sha256Hex(JSON.stringify([sourceId, workEli, "cs"]))}`,
                );
                expect(state).toHaveLength(2);
                expect(state.every((row) => row.slug?.length === 256)).toBe(
                  true,
                );
                expect(state.filter((row) => row.slug === base)).toHaveLength(
                  1,
                );
                expect(
                  state.filter((row) =>
                    suffixes.some((suffix) => row.slug?.endsWith(suffix)),
                  ),
                ).toHaveLength(1);
              } else if (
                mode === "cross-work" ||
                mode === "newcomer-backfill"
              ) {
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
          if (mode === "long-base") {
            expect(
              getPgErrorCode(
                await rejectionOf(
                  client.unsafe(
                    `INSERT INTO ${schema}.legislation_documents
              (id,source_id,country,eli,language,title,slug,window_disposition)
              VALUES ($1,$2,'CZE',$3,'cs','Boundary',$4,'applicable')`,
                    [rowId("4"), sourceId, eli, "a".repeat(257)],
                  ),
                ),
              ),
            ).toBe(VARCHAR_VALUE_TOO_LONG_SQLSTATE);
          }
        } finally {
          await client.unsafe(`DROP SCHEMA ${schema} CASCADE`);
        }
      });
    });
  }
});
