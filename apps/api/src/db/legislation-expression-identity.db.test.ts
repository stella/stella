import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray, sql, TransactionRollbackError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import {
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_WINDOW_DISPOSITION_BASES,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import {
  legislationWordingPublicationSchema,
  WORDING_PUBLICATION_ACT_MAX_CHARS,
} from "@stll/api-contract/legislation-wording-publication";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { stripDangerousChars } from "@/api/lib/legal-search/corpus-sanitize";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINTS } from "./legislation-applicability-and-taken-down-constraint-validation";
import { LEGISLATION_WORDING_PUBLICATION_CONSTRAINTS } from "./legislation-wording-publication-constraint-validation";

/**
 * Migration `20261003120000_legislation_expression_identity`: the typed
 * columns, their value CHECKs, and the triggers that keep a publisher
 * expression id set once and under its source's namespace. The test database
 * is built from the Drizzle schema; the CHECK parity test below re-applies the
 * migration's own constraint statements and holds them equal to the schema's.
 */

const MIGRATION_SQL = readFileSync(
  new URL(
    "../../drizzle/20261003120000_legislation_expression_identity/migration.sql",
    import.meta.url,
  ),
  "utf-8",
);
/** Adds the publication evidence and one more expression kind. */
const WORDING_PUBLICATION_MIGRATION_SQL = readFileSync(
  new URL(
    "../../drizzle/20261216185608_legislation_wording_publication/migration.sql",
    import.meta.url,
  ),
  "utf-8",
);

/** Widens the pairing by one basis. */
const MISSING_END_MIGRATION_SQL = readFileSync(
  new URL(
    "../../drizzle/20261224122012_legislation_window_missing_end/migration.sql",
    import.meta.url,
  ),
  "utf-8",
);

/**
 * Widens the pairing by one more basis, in one statement with a column the
 * test database already has: only the pairing's own two clauses are replayed.
 */
const TAKEN_DOWN_PAIRING_STATEMENT = `ALTER TABLE "legislation_documents" ${
  /DROP CONSTRAINT IF EXISTS "legislation_documents_window_disposition_basis_pairing",[\s\S]*?NOT VALID/u.exec(
    readFileSync(
      new URL(
        "../../drizzle/20270101123500_legislation_applicability_and_taken_down/migration.sql",
        import.meta.url,
      ),
      "utf-8",
    ),
  )?.[0] ?? panic("expected the migration to replace the pairing check")
}`;

/** The bases the two later migrations add to the first pairing. */
const LATER_BASES: readonly string[] = ["missing-end", "taken-down"];

const constraintStatementsOf = (migration: string): string[] =>
  migration
    .split("--> statement-breakpoint")
    .map((statement) =>
      statement
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((statement) =>
      /^ALTER TABLE "legislation_(documents|sources)"\s+(DROP CONSTRAINT|ADD CONSTRAINT|VALIDATE CONSTRAINT)/u.test(
        statement,
      ),
    );

const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000e01",
);
const BARE_SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000e02",
);
const DOCUMENT_ID = toSafeId<"legislationDocument">(
  "0198e331-e578-7000-8000-000000000e03",
);

const IRI = "https://example.test/eli/cz/sb/2012/89/2025-07-01";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const rejection = async (write: Promise<unknown>): Promise<string> => {
  const error = await rejectionOf(write);
  const cause: unknown =
    error instanceof Error && error.cause !== undefined ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
};

const baseRow = {
  sourceId: SOURCE_ID,
  eli: "eli/cz/sb/2012/89",
  title: "Občanský zákoník",
  country: "CZE",
  language: "cs",
  versionValidFrom: "2025-07-01",
} as const satisfies typeof legislationDocuments.$inferInsert;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

// An id and a namespace are set once, so a test that sets one cannot put the
// row back: each test starts from rows of its own, in any order.
beforeEach(async () => {
  const sourceIds = [SOURCE_ID, BARE_SOURCE_ID];
  await db
    .delete(legislationDocuments)
    .where(inArray(legislationDocuments.sourceId, sourceIds));
  await db
    .delete(legislationSources)
    .where(inArray(legislationSources.id, sourceIds));
  await db.insert(legislationSources).values([
    {
      id: SOURCE_ID,
      adapterKey: "expression-identity-test",
      name: "Expression identity test",
      expressionNamespace: "esel",
    },
    {
      id: BARE_SOURCE_ID,
      adapterKey: "expression-identity-bare",
      name: "Source with no namespace yet",
    },
  ]);
  await db.insert(legislationDocuments).values({ ...baseRow, id: DOCUMENT_ID });
});

afterAll(async () => {
  await client.close();
});

describe("legislation expression identity columns", () => {
  test("an existing row reads as an effective consolidation with no id", async () => {
    const [row] = await db
      .select({
        id: legislationDocuments.publisherExpressionId,
        kind: legislationDocuments.expressionKind,
        disposition: legislationDocuments.windowDisposition,
        basis: legislationDocuments.windowDispositionBasis,
      })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, DOCUMENT_ID));
    expect(row).toEqual({
      id: null,
      kind: "consolidation",
      disposition: "effective",
      basis: null,
    });
  });

  test("the value CHECKs admit every declared value and pairing", async () => {
    for (const kind of LEGISLATION_EXPRESSION_KINDS) {
      await db.execute(sql`
        UPDATE legislation_documents SET expression_kind = ${kind}
        WHERE id = ${DOCUMENT_ID}
      `);
    }
    // Every disposition but effective names a basis.
    expect(
      Object.keys(LEGISLATION_WINDOW_DISPOSITION_BASES).toSorted(),
    ).toEqual(
      LEGISLATION_WINDOW_DISPOSITIONS.filter(
        (disposition) => disposition !== "effective",
      ).toSorted(),
    );
    for (const [disposition, bases] of Object.entries(
      LEGISLATION_WINDOW_DISPOSITION_BASES,
    )) {
      for (const basis of bases) {
        await db.execute(sql`
          UPDATE legislation_documents
          SET window_disposition = ${disposition},
              window_disposition_basis = ${basis}
          WHERE id = ${DOCUMENT_ID}
        `);
      }
    }
    await db.execute(sql`
      UPDATE legislation_documents
      SET expression_kind = 'consolidation',
          window_disposition = 'effective',
          window_disposition_basis = NULL
      WHERE id = ${DOCUMENT_ID}
    `);
  });

  test.each([
    ["an unknown kind", sql`expression_kind = 'draft'`],
    ["an unknown disposition", sql`window_disposition = 'expired'`],
    [
      "an effective row with another disposition's basis",
      sql`window_disposition_basis = 'reversed'`,
    ],
    [
      "an effective row with an inferred end",
      sql`window_disposition_basis = 'successor-derived-end'`,
    ],
    [
      "a never-in-force row with no basis",
      sql`window_disposition = 'never-in-force'`,
    ],
    [
      "a withdrawn row with an invalid-window basis",
      sql`window_disposition = 'withdrawn', window_disposition_basis = 'missing-start'`,
    ],
  ])("the value CHECKs refuse %s", async (_label, assignment) => {
    const message = await rejection(
      db.execute(
        sql`UPDATE legislation_documents SET ${assignment} WHERE id = ${DOCUMENT_ID}`,
      ),
    );
    expect(message).toContain("violates check constraint");
  });

  test("the migration's CHECKs are the schema's CHECKs", async () => {
    const constraintNames = [
      "legislation_documents_expression_kind_values",
      "legislation_documents_window_disposition_values",
      "legislation_documents_window_disposition_basis_pairing",
      "legislation_documents_wording_publication_shape",
      "legislation_sources_expression_namespace_shape",
    ];
    const definitions = async () =>
      Object.fromEntries(
        (
          await db.execute<{ name: string; definition: string }>(sql`
            SELECT conname AS name, pg_get_constraintdef(oid) AS definition
            FROM pg_constraint
            WHERE conname IN (${sql.join(
              constraintNames.map((name) => sql`${name}`),
              sql`, `,
            )})
          `)
        ).rows.map(({ name, definition }) => [name, definition]),
      );
    const fromSchema = await definitions();

    // In migration order. The earlier one drops, adds and validates each of
    // its constraints. The later one replaces the kind list it widens and adds
    // the evidence shape, which the schema already holds here; the online
    // phase validates both.
    const identity = constraintStatementsOf(MIGRATION_SQL);
    const publication = constraintStatementsOf(
      WORDING_PUBLICATION_MIGRATION_SQL,
    );
    expect(identity).toHaveLength(4 * 3);
    expect(publication).toHaveLength(3);
    const missingEnd = constraintStatementsOf(MISSING_END_MIGRATION_SQL);
    expect(missingEnd).toHaveLength(1);
    for (const statement of [
      ...identity,
      'ALTER TABLE "legislation_documents" DROP CONSTRAINT "legislation_documents_wording_publication_shape"',
      ...publication,
      ...missingEnd,
      TAKEN_DOWN_PAIRING_STATEMENT,
      ...[
        ...LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINTS,
        ...LEGISLATION_WORDING_PUBLICATION_CONSTRAINTS,
      ].map(
        ({ tableName, constraintName }) =>
          `ALTER TABLE "${tableName}" VALIDATE CONSTRAINT "${constraintName}"`,
      ),
    ]) {
      await db.execute(sql.raw(statement));
    }

    expect(Object.keys(fromSchema).toSorted()).toEqual(
      constraintNames.toSorted(),
    );
    expect(await definitions()).toEqual(fromSchema);
  });

  test("each wider pairing takes every row the former one holds, unchanged", async () => {
    const PAIRING = "legislation_documents_window_disposition_basis_pairing";
    const former = constraintStatementsOf(MIGRATION_SQL).filter((statement) =>
      statement.includes(PAIRING),
    );
    expect(former).toHaveLength(3);
    const pairs = Object.entries(LEGISLATION_WINDOW_DISPOSITION_BASES).flatMap(
      ([disposition, bases]) =>
        bases
          .filter((basis) => !LATER_BASES.includes(basis))
          .map((basis) => ({ disposition, basis })),
    );
    const rolledBack = await rejectionOf(
      db.transaction(async (tx) => {
        for (const statement of former) {
          await tx.execute(sql.raw(statement));
        }
        for (const [index, { disposition, basis }] of pairs.entries()) {
          await tx
            .insert(legislationDocuments)
            .values({ ...baseRow, eli: `pair-${index}` });
          await tx.execute(sql`
            UPDATE legislation_documents
               SET window_disposition = ${disposition},
                   window_disposition_basis = ${basis}
             WHERE eli = ${`pair-${index}`}
          `);
        }
        const read = async () =>
          (
            await tx.execute(sql`
              SELECT to_jsonb(d) AS row, xmin::text AS written
                FROM legislation_documents AS d
               ORDER BY id
            `)
          ).rows;
        // The inserts leave trigger events pending, which ALTER TABLE refuses.
        await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
        const before = await read();
        expect(before).toHaveLength(pairs.length + 1);
        for (const statement of [
          ...constraintStatementsOf(MISSING_END_MIGRATION_SQL),
          TAKEN_DOWN_PAIRING_STATEMENT,
        ]) {
          await tx.execute(sql.raw(statement));
        }
        await tx.execute(
          sql.raw(
            `ALTER TABLE "legislation_documents" VALIDATE CONSTRAINT "${PAIRING}"`,
          ),
        );
        expect(await read()).toEqual(before);
        tx.rollback();
      }),
    );
    expect(rolledBack).toBeInstanceOf(TransactionRollbackError);
  });

  test("the lock acquisition waits at most a second per attempt, a bounded number of times", () => {
    const block =
      /SET LOCAL statement_timeout = '(?<budget>\d+)min';--> statement-breakpoint\s*DO \$\$(?<body>[\s\S]*?)\$\$;/u.exec(
        MIGRATION_SQL,
      )?.groups ?? panic("expected the lock acquisition block");
    const body = block["body"] ?? "";
    const budgetSeconds = Number(block["budget"]) * 60;

    // Every attempt waits one second, never an escalated wait.
    const waits = [
      ...body.matchAll(/set_config\(\s*'lock_timeout',\s*'([^']*)'/gu),
    ].map((match) => match[1]);
    expect(waits).toEqual(["1s"]);
    // A failed attempt is its own subtransaction: its rollback releases a
    // documents lock taken while the sources lock was still out of reach.
    expect(body).toMatch(
      /BEGIN\s+LOCK TABLE "legislation_documents", "legislation_sources"\s+IN ACCESS EXCLUSIVE MODE;\s+EXIT;\s+EXCEPTION\s+WHEN lock_not_available THEN/u,
    );
    const attempts = Number(
      /IF attempts >= (\d+) THEN\s+RAISE;/u.exec(body)?.[1] ??
        panic("expected a bounded number of attempts"),
    );
    const longestPause = Number(
      /pg_sleep\(1 \+ random\(\) \* (\d+)\)/u.exec(body)?.[1] ??
        panic("expected a bounded pause between attempts"),
    );
    // The last attempt runs inside the statement budget.
    expect(attempts * (1 + 1 + longestPause)).toBeLessThanOrEqual(
      budgetSeconds,
    );
  });

  test("the migration adds no window or presence CHECK", () => {
    expect(MIGRATION_SQL).not.toMatch(/CHECK\s*\([^;]*version_valid_/u);
    expect(MIGRATION_SQL).not.toMatch(
      /CHECK\s*\([^;]*publisher_expression_id\s+IS\s+NOT\s+NULL/iu,
    );
  });
});

describe("legislation wording publication", () => {
  /** Whether the database stores the value, leaving the row as it was. */
  const stores = async (value: unknown): Promise<boolean> =>
    (await rejectionOf(
      db.transaction(async (tx) => {
        await tx.execute(sql`
          UPDATE legislation_documents
          SET wording_publication = ${JSON.stringify(value)}::text::jsonb
          WHERE id = ${DOCUMENT_ID}
        `);
        return tx.rollback();
      }),
    )) instanceof TransactionRollbackError;

  test("an existing row states no publication", async () => {
    const [row] = await db
      .select({ publication: legislationDocuments.wordingPublication })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, DOCUMENT_ID));
    expect(row).toEqual({ publication: null });
  });

  test.each([
    ["a JSON null", null],
    ["a scalar", "published"],
    ["a list", ["published"]],
    ["no date", { type: "published", act: "32011L0083" }],
    ["no act", { type: "published", on: "2024-02-09" }],
    ["a null act", { type: "published", on: "2024-02-09", act: null }],
    ["an empty act", { type: "published", on: "2024-02-09", act: "" }],
    ["a numeric act", { type: "published", on: "2024-02-09", act: 32 }],
    [
      "an extra member",
      { type: "published", on: "2024-02-09", act: "32011L0083", note: "x" },
    ],
    [
      "a date beside incomplete evidence",
      { type: "incomplete-evidence", on: "2024-02-09" },
    ],
  ])("the shape CHECK refuses %s", async (_label, value) => {
    expect(await stores(value)).toBe(false);
  });

  test("the database stores exactly the evidence the contract admits", async () => {
    const member = fc.oneof(
      fc.constantFrom(
        "2024-02-09",
        "2024-13-01",
        "2024-02-32",
        "",
        "32011L0083",
      ),
      fc.constant("a".repeat(WORDING_PUBLICATION_ACT_MAX_CHARS)),
      fc.constant("a".repeat(WORDING_PUBLICATION_ACT_MAX_CHARS + 1)),
      fc.constantFrom(null, 7, true),
      // Names that hold characters no stored text may, alone and in a name.
      fc.string({
        unit: fc.constantFrom("a", "\u0000", "\u0007", "​", "﻿"),
        maxLength: 3,
      }),
      fc.constant(`${"a".repeat(WORDING_PUBLICATION_ACT_MAX_CHARS)}\u0000`),
      fc.constant("32011L0083\uD800"),
    );
    // The writer strips those characters from the act before it stores it.
    const asStored = (value: { act?: unknown }) =>
      typeof value.act === "string"
        ? { ...value, act: stripDangerousChars(value.act) }
        : value;
    // Every day of the calendar's shape, including the ones that do not exist:
    // year zero, 30 February, and 29 February outside a leap year.
    const padded = (value: number, length: number) =>
      String(value).padStart(length, "0");
    const shapedDay = fc
      .tuple(
        fc.constantFrom(0, 1, 1900, 2000, 2023, 2024, 9999),
        fc.oneof(fc.constant(2), fc.integer({ min: 0, max: 13 })),
        fc.oneof(
          fc.integer({ min: 28, max: 32 }),
          fc.integer({ min: 0, max: 32 }),
        ),
      )
      .map(
        ([year, month, day]) =>
          `${padded(year, 4)}-${padded(month, 2)}-${padded(day, 2)}`,
      );
    const evidence = fc.oneof(
      fc.record(
        {
          type: fc.constantFrom("published", "incomplete-evidence", "other"),
          on: fc.oneof(fc.constant("2024-02-09"), member),
          act: fc.oneof(fc.constant("32011L0083"), member),
          extra: member,
        },
        { requiredKeys: [] },
      ),
      fc.record({
        type: fc.constant("published"),
        on: shapedDay,
        act: fc.constant("32011L0083"),
      }),
    );
    const reached = new Set<boolean>();
    await assertProperty(
      "the database stores exactly the evidence the contract admits",
      fc.property(evidence, async (value) => {
        const admitted = v.is(legislationWordingPublicationSchema, value);
        reached.add(admitted);
        expect(await stores(asStored(value))).toBe(admitted);
      }),
      { numRuns: 400 },
    );
    expect(reached).toEqual(new Set([true, false]));
  });

  test.each([
    ["2024-02-29", true],
    ["2000-02-29", true],
    ["0001-01-01", true],
    ["2024-02-30", false],
    ["2023-02-29", false],
    ["1900-02-29", false],
    ["2024-04-31", false],
    ["0000-01-01", false],
  ])("a publication on %s is stored: %p", async (on, stored) => {
    const value = { type: "published", on, act: "32011L0083" };
    expect(v.is(legislationWordingPublicationSchema, value)).toBe(stored);
    expect(await stores(value)).toBe(stored);
  });
});

describe("legislation publisher expression id", () => {
  const setId = (id: string | null) =>
    db
      .update(legislationDocuments)
      .set({ publisherExpressionId: id })
      .where(eq(legislationDocuments.id, DOCUMENT_ID));

  test.each([
    ["another namespace", `slovlex:${IRI}`],
    ["no namespace", IRI],
    ["the namespace alone", "esel:"],
  ])("an id under %s is refused", async (_label, id) => {
    expect(await rejection(setId(id))).toContain(
      "does not carry its source namespace",
    );
  });

  test("a source with no namespace accepts no id", async () => {
    const message = await rejection(
      db.insert(legislationDocuments).values({
        ...baseRow,
        sourceId: BARE_SOURCE_ID,
        publisherExpressionId: `esel:${IRI}`,
      }),
    );
    expect(message).toContain("declares no expression namespace");
  });

  test("an id is set once from null and never changed or cleared", async () => {
    await setId(`esel:${IRI}`);
    // Re-assigning the same value is not a change.
    await setId(`esel:${IRI}`);

    expect(await rejection(setId(`esel:${IRI}/other`))).toContain(
      "publisher expression id is set once",
    );
    expect(await rejection(setId(null))).toContain(
      "publisher expression id is set once",
    );
    const message = await rejection(
      db
        .update(legislationDocuments)
        .set({ sourceId: BARE_SOURCE_ID })
        .where(eq(legislationDocuments.id, DOCUMENT_ID)),
    );
    expect(message).toContain("declares no expression namespace");

    const [row] = await db
      .select({ id: legislationDocuments.publisherExpressionId })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, DOCUMENT_ID));
    expect(row?.id).toBe(`esel:${IRI}`);
  });

  test("other columns of a row with an id stay writable", async () => {
    await setId(`esel:${IRI}`);
    const changed = {
      title: "Občanský zákoník (opraveno)",
      windowDisposition: "withdrawn",
      windowDispositionBasis: "publisher-unlisted",
    } as const;
    await db
      .update(legislationDocuments)
      .set(changed)
      .where(eq(legislationDocuments.id, DOCUMENT_ID));

    const [row] = await db
      .select({
        id: legislationDocuments.publisherExpressionId,
        title: legislationDocuments.title,
        windowDisposition: legislationDocuments.windowDisposition,
        windowDispositionBasis: legislationDocuments.windowDispositionBasis,
      })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, DOCUMENT_ID));
    expect(row).toEqual({ id: `esel:${IRI}`, ...changed });
  });
});

describe("legislation source expression namespace", () => {
  const setNamespace = (namespace: string | null) =>
    db
      .update(legislationSources)
      .set({ expressionNamespace: namespace })
      .where(eq(legislationSources.id, BARE_SOURCE_ID));

  test.each([["ESEL"], ["esel:cz"], ["1esel"]])(
    "a namespace shaped %s is refused",
    async (namespace) => {
      expect(await rejection(setNamespace(namespace))).toContain(
        "violates check constraint",
      );
    },
  );

  test("a namespace is set once and never changed", async () => {
    await setNamespace("slovlex");
    expect(await rejection(setNamespace("slov-lex"))).toContain(
      "expression namespace is set once",
    );
    expect(await rejection(setNamespace(null))).toContain(
      "expression namespace is set once",
    );
  });
});
