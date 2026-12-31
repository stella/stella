import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";

import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import { sha256Hex } from "@stll/sha256/bun";

import { toSafeId } from "@/api/lib/branded-types";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import {
  legislationCandidateRowsStatement,
  legislationSearchCoalescingKey,
  legislationWorkRepresentativesQuery,
  readLegislationSearchHits,
} from "./search";

afterEach(() => {
  setSystemTime();
});

// SHA-256 of the ordered SQL, bound values and answer keys compiled at 06a23fce472.
test.each([
  ["CZE", "0e2ced502febab74d1cd7ef69984ccb169c82443e0dfbd81306dc01a7a473cbe"],
  ["SVK", "962a2edda7c0cfa30a8239ce9c27a4a470bc1d790d2b28f30f27f55a6392a883"],
  // Compiled at 5accd1c99e8. This key also holds the legal day, hence the fixed clock.
  ["ITA", "d3d81dd07bab38cb804a172fe9cadebf19c193c3dc6433ff24c636d86f477540"],
] as const)(
  "search for %s keeps its statement and parameter bytes",
  async (jurisdiction, digest) => {
    setSystemTime(new Date("2027-01-15T12:00:00Z"));
    const dialect = new PgDialect();
    const db = drizzle(async () => ({ rows: [] }));
    const records: unknown[] = [];
    const tx = transactionDouble({
      select: db.select.bind(db),
      execute: (statement: SQL) => {
        records.push(dialect.sqlToQuery(statement));
        return [];
      },
    });
    const id = "0198e331-e578-7000-8000-000000000f01";
    const generation = "legislation_v2";
    for (const status of [undefined, ...LEGISLATION_DOCUMENT_STATUSES]) {
      for (const asOf of [undefined, "2024-06-01"]) {
        for (const query of ["", "forestry"]) {
          const body = { jurisdiction, status, asOf, query };
          await readLegislationSearchHits(tx, {
            body,
            configs: [
              {
                regconfig: "simple",
                useUnaccent: false,
                includeDefault: true,
                languages: [],
              },
            ],
            limit: 20,
            parsedCursor: null,
            pinned: [],
          });
          records.push(
            legislationCandidateRowsStatement(tx, {
              ids: [toSafeId<"legislationDocument">(id)],
              generation,
              body,
            }).toSQL(),
            dialect.sqlToQuery(
              legislationWorkRepresentativesQuery({
                works: [
                  {
                    sourceId: toSafeId<"legislationSource">(id),
                    eli: "forest",
                    language: "cs",
                  },
                ],
                body,
              }),
            ),
            legislationSearchCoalescingKey(body, {
              generation,
              family: "legislation",
              cluster: "q09",
            }),
          );
        }
      }
    }
    expect(sha256Hex(JSON.stringify(records))).toBe(digest);
  },
);
