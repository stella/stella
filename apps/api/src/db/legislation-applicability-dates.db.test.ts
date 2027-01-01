import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { readFileSync } from "node:fs";
import path from "node:path";

import { LEGISLATION_PUBLISHER_NON_APPLICABILITY_DATE_MEANING_TYPES } from "@stll/api-contract/legislation-publisher-evidence";
import { rejectionOf } from "@stll/property-testing/rejection";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import { LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINT_VALIDATIONS } from "./legislation-applicability-and-taken-down-constraint-validation";
import { createUngatedTableGateForTests } from "./online-ddl";
import type { OnlineMigrationConnection } from "./online-migration-connection";

/**
 * Verifies the `legislation_applicability_dates` trigger over the days an act
 * applies from and ends, that no reader holds the new columns yet, the day of
 * a changed text, SQL-to-TypeScript meaning-list parity, unreadable entries
 * (non-string annotation / rawLocator -> NULL), placeholder rejection
 * (1001-01-01, 1002-02-02, 1003-03-03, 9999-12-31, and normalizedDate: null),
 * and the widened `taken-down` withdrawal basis pairing CHECK.
 */

const MIGRATION_PATH = path.resolve(
  import.meta.dir,
  "../../drizzle/20270101123500_legislation_applicability_and_taken_down/migration.sql",
);

const sourceId = createSafeId<"legislationSource">();
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const insertDoc = async (
  suffix: string,
  metadata: Record<string, unknown>,
  extra: Partial<typeof legislationDocuments.$inferInsert> = {},
) => {
  const id = createSafeId<"legislationDocument">();
  await db.insert(legislationDocuments).values({
    id,
    sourceId,
    eli: `http://publications.europa.eu/resource/cellar/applicability-test-${suffix}`,
    title: `Test act ${suffix}`,
    country: "EU",
    language: "en",
    expressionKind: "promulgated",
    windowDisposition: "effective",
    metadata,
    ...extra,
  });
  return { id, row: await readDoc(id) };
};

const readDoc = async (id: SafeId<"legislationDocument">) => {
  const [row] = await db
    .select({
      applicabilityDates: legislationDocuments.applicabilityDates,
      validityEndDates: legislationDocuments.validityEndDates,
      textChangedOn: legislationDocuments.textChangedOn,
      windowDisposition: legislationDocuments.windowDisposition,
      windowDispositionBasis: legislationDocuments.windowDispositionBasis,
    })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, id));
  return row;
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "eu-cellar-trigger-test",
    name: "EUR-Lex trigger test",
    descriptor: {
      license: "cc-by",
      attribution: "© European Union",
      allowsRedistribution: true,
      allowsDerivedAi: true,
    },
  });
});

afterAll(async () => {
  await client.close();
});

describe("legislation_applicability_dates migration and trigger", () => {
  test("SQL meaning list matches TypeScript contract exactly", () => {
    const migrationSql = readFileSync(MIGRATION_PATH, "utf-8");
    const match = /IF\s+meaning_type\s+NOT\s+IN\s*\(([^)]+)\)\s+THEN/u.exec(
      migrationSql,
    );
    expect(match).not.toBeNull();
    const sqlMeanings = (match?.[1] ?? "")
      .split(",")
      .map((part) => part.trim().replace(/^'|'$/gu, ""))
      .toSorted();
    const tsMeanings = [
      "applicability",
      ...LEGISLATION_PUBLISHER_NON_APPLICABILITY_DATE_MEANING_TYPES,
    ].toSorted();
    expect(sqlMeanings).toEqual(tsMeanings);
  });

  test("derives Rome II work + provision applicability dates", async () => {
    const { row } = await insertDoc("rome2", {
      publisherEvidence: {
        dates: [
          {
            meaning: { type: "publication" },
            normalizedDate: "2007-07-31",
            scope: { type: "work" },
          },
          {
            meaning: { type: "applicability" },
            normalizedDate: "2009-01-11",
            scope: { type: "work" },
            annotation: "V ART 32",
          },
          {
            meaning: { type: "applicability" },
            normalizedDate: "2008-07-11",
            scope: { type: "provision", rawLocator: "V ART 32" },
            annotation: "V ART 32",
          },
          {
            meaning: { type: "other", publisherCode: "PE" },
            normalizedDate: "2007-08-20",
            scope: { type: "work" },
          },
        ],
      },
    });

    expect(row?.applicabilityDates).toEqual([
      { on: "2008-07-11", scope: "provision", part: "V ART 32" },
      { on: "2009-01-11", scope: "work", part: "V ART 32" },
    ]);
  });

  test("malformed entries beside a valid entry yield NULL for the whole column", async () => {
    const validEntry = {
      meaning: { type: "applicability" },
      normalizedDate: "2009-01-11",
      scope: { type: "work" },
      annotation: "V ART 32",
    };

    const malformedCases: readonly [string, unknown[]][] = [
      ["non-object", [validEntry, "bad"]],
      [
        "missing-meaning",
        [validEntry, { normalizedDate: "2008-07-11", scope: { type: "work" } }],
      ],
      [
        "unknown-meaning",
        [
          validEntry,
          {
            meaning: { type: "future-kind" },
            normalizedDate: "2008-07-11",
            scope: { type: "work" },
          },
        ],
      ],
      [
        "bad-feb30",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "2026-02-30",
            scope: { type: "work" },
          },
        ],
      ],
      [
        "bad-dmy",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "31.12.2026",
            scope: { type: "work" },
          },
        ],
      ],
      [
        "placeholder-1001",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "1001-01-01",
            scope: { type: "work" },
          },
        ],
      ],
      [
        "placeholder-1002",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "1002-02-02",
            scope: { type: "work" },
          },
        ],
      ],
      [
        "placeholder-1003",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "1003-03-03",
            scope: { type: "work" },
          },
        ],
      ],
      [
        "placeholder-9999",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "9999-12-31",
            scope: { type: "work" },
          },
        ],
      ],
      [
        "importer-placeholder-fixture",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            lexicalValue: "1001-01-01",
            normalizedDate: null,
            dayNotUsed: "placeholder",
            scope: { type: "work" },
            locator: "cellar:resource_legal_date_entry-into-force",
            annotation: "V ART 32",
          },
        ],
      ],
      [
        "missing-scope",
        [
          validEntry,
          { meaning: { type: "applicability" }, normalizedDate: "2008-07-11" },
        ],
      ],
      [
        "annotation-number",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "2008-07-11",
            scope: { type: "work" },
            annotation: 42,
          },
        ],
      ],
      [
        "annotation-array",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "2008-07-11",
            scope: { type: "work" },
            annotation: ["V ART 32"],
          },
        ],
      ],
      [
        "annotation-object",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "2008-07-11",
            scope: { type: "work" },
            annotation: { text: "partial" },
          },
        ],
      ],
      [
        "rawLocator-number",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "2008-07-11",
            scope: { type: "provision", rawLocator: 7 },
          },
        ],
      ],
      [
        "rawLocator-array",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "2008-07-11",
            scope: { type: "provision", rawLocator: ["ART 29"] },
          },
        ],
      ],
      [
        "rawLocator-object",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "2008-07-11",
            scope: { type: "provision", rawLocator: { art: 29 } },
          },
        ],
      ],
      [
        "over-1024-part",
        [
          validEntry,
          {
            meaning: { type: "applicability" },
            normalizedDate: "2008-07-11",
            scope: { type: "provision", rawLocator: "x".repeat(1025) },
          },
        ],
      ],
      [
        "over-128-raw",
        Array.from({ length: 129 }, () => ({
          meaning: { type: "other" },
          normalizedDate: "2020-01-01",
          scope: { type: "work" },
        })),
      ],
      [
        "over-64-applicability",
        Array.from({ length: 65 }, (_, index) => ({
          meaning: { type: "applicability" },
          normalizedDate: `2020-${String(Math.floor(index / 28) + 1).padStart(2, "0")}-${String((index % 28) + 1).padStart(2, "0")}`,
          scope: { type: "work" },
        })),
      ],
    ];

    for (const [label, dates] of malformedCases) {
      const { row } = await insertDoc(label, {
        publisherEvidence: { dates },
      });
      expect(row?.applicabilityDates).toBeNull();
    }
  });

  test("accepts part text up to 1024 chars and JSON null annotation/rawLocator", async () => {
    const maxPart = "a".repeat(1024);
    const { row } = await insertDoc("max-1024-part", {
      publisherEvidence: {
        dates: [
          {
            meaning: { type: "applicability" },
            normalizedDate: "2009-01-11",
            scope: { type: "work" },
            annotation: null,
          },
          {
            meaning: { type: "applicability" },
            normalizedDate: "2008-07-11",
            scope: { type: "provision", rawLocator: maxPart },
            annotation: null,
          },
        ],
      },
    });
    expect(row?.applicabilityDates).toEqual([
      { on: "2008-07-11", scope: "provision", part: maxPart },
      { on: "2009-01-11", scope: "work" },
    ]);
  });

  test("trigger prevents hand-setting applicability_dates directly", async () => {
    const { row } = await insertDoc(
      "hand-set",
      {},
      {
        applicabilityDates: [{ on: "2020-01-01", scope: "work" }],
      },
    );
    expect(row?.applicabilityDates).toBeNull();
  });

  test("widened pairing CHECK accepts withdrawn + taken-down", async () => {
    const { row } = await insertDoc(
      "taken-down",
      {},
      {
        windowDisposition: "withdrawn",
        windowDispositionBasis: "taken-down",
      },
    );
    expect(row).toMatchObject({
      windowDisposition: "withdrawn",
      windowDispositionBasis: "taken-down",
    });

    // Verify CHECK rejects invalid pairing (effective + taken-down).
    const rejected = await rejectionOf(
      db.execute(sql`
        INSERT INTO legislation_documents (
          id, source_id, eli, title, country, language,
          expression_kind, window_disposition, window_disposition_basis
        ) VALUES (
          ${createSafeId<"legislationDocument">()},
          ${sourceId},
          'http://publications.europa.eu/resource/cellar/bad-taken-down',
          'Bad pairing',
          'EU',
          'en',
          'promulgated',
          'effective',
          'taken-down'
        )
      `),
    );
    expect(
      String(rejected instanceof Error ? rejected.cause : rejected),
    ).toContain("legislation_documents_window_disposition_basis_pairing");
  });

  test("widened pairing repair validates NOT VALID constraint even when 20261224122012 repair is already settled", async () => {
    const takenDownRepair =
      LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINT_VALIDATIONS.find(
        (entry) =>
          entry.name ===
          "legislation_documents_window_disposition_basis_pairing_taken_down",
      );
    expect(takenDownRepair).toBeDefined();
    if (takenDownRepair === undefined) {
      return;
    }

    // Re-create the constraint as NOT VALID, mirroring the state right after
    // 20270101123500 runs on a database where 20261224122012's older repair
    // name ("legislation_documents_window_disposition_basis_pairing") is
    // already recorded in the settled set.
    const settledFromOlderDeploy = new Set([
      "legislation_documents_window_disposition_basis_pairing",
    ]);
    expect(settledFromOlderDeploy.has(takenDownRepair.name)).toBe(false);

    await client.exec(`
      ALTER TABLE legislation_documents
        DROP CONSTRAINT legislation_documents_window_disposition_basis_pairing;
      ALTER TABLE legislation_documents
        ADD CONSTRAINT legislation_documents_window_disposition_basis_pairing
        CHECK (
          (window_disposition = 'withdrawn' AND window_disposition_basis IN ('publisher-unlisted', 'listed-not-stored', 'taken-down'))
          OR (window_disposition = 'superseded' AND window_disposition_basis IN ('publisher-superseded', 'not-yet-effective'))
          OR (window_disposition = 'effective' AND window_disposition_basis IS NULL)
        ) NOT VALID;
    `);

    const connection: OnlineMigrationConnection = {
      execute: async (statement, params) => {
        await client.query(statement, params ? [...params] : undefined);
      },
      query: async (statement, params) =>
        (await client.query(statement, params ? [...params] : undefined)).rows,
      release: () => undefined,
    };

    const before = await takenDownRepair.readCompletion(connection);
    expect(before.type).toBe("incomplete");

    const repaired = await takenDownRepair.repair(
      connection,
      createUngatedTableGateForTests(connection),
    );
    expect(repaired).toEqual({ type: "complete" });

    const after = await takenDownRepair.readCompletion(connection);
    expect(after).toEqual({ type: "complete" });
  });

  const workEnd = {
    meaning: { type: "end-of-validity" },
    normalizedDate: "2026-12-30",
    scope: { type: "work" },
  };
  const partEnd = (on: string, part: string) => ({
    meaning: { type: "end-of-validity" },
    normalizedDate: on,
    scope: { type: "provision", rawLocator: part },
    annotation: `{"codes":[],"comments":["${part}"]}`,
  });
  const evidence = (...dates: unknown[]) => ({ publisherEvidence: { dates } });

  test("keeps the end of an act with what set it", async () => {
    const note = '{"codes":[],"comments":["{A/PAR|uri} 32025R0941"]}';
    const { row } = await insertDoc(
      "end-set-by",
      evidence({ ...workEnd, annotation: note }),
    );
    expect(row?.validityEndDates).toEqual([
      { on: "2026-12-30", scope: "work", part: note },
    ]);
    expect(row?.applicabilityDates).toBeNull();
  });

  test.each([
    ["no note at all", undefined, undefined],
    [
      "a note that names no act",
      '{"codes":[],"comments":["{AI/PAR|uri}"]}',
      '{"codes":[],"comments":["{AI/PAR|uri}"]}',
    ],
  ])("keeps the end of an act with %s", async (label, annotation, part) => {
    const { row } = await insertDoc(
      `end-${label.replaceAll(" ", "-")}`,
      evidence({ ...workEnd, annotation }),
    );
    expect(row?.validityEndDates).toEqual([
      { on: "2026-12-30", scope: "work", ...(part && { part }) },
    ]);
  });

  test("keeps the ends of parts apart from an end of the act", async () => {
    const { row } = await insertDoc(
      "part-ends",
      evidence(partEnd("2030-06-30", "ART 9"), partEnd("2028-12-31", "ART 14")),
    );
    expect(row?.validityEndDates).toEqual([
      { on: "2028-12-31", scope: "provision", part: "ART 14" },
      { on: "2030-06-30", scope: "provision", part: "ART 9" },
    ]);
    const { row: both } = await insertDoc(
      "part-and-work-ends",
      evidence(workEnd, partEnd("2026-12-30", "ART 9")),
    );
    expect(both?.validityEndDates).toEqual([
      { on: "2026-12-30", scope: "provision", part: "ART 9" },
      { on: "2026-12-30", scope: "work" },
    ]);
  });

  test("keeps every end of an act with more than a hundred of them", async () => {
    const { row } = await insertDoc(
      "many-part-ends",
      evidence(
        ...Array.from({ length: 120 }, (_, index) =>
          partEnd("2028-12-31", `ART ${index}`),
        ),
      ),
    );
    expect(row?.validityEndDates).toHaveLength(120);
  });

  test.each([
    { normalizedDate: "9999-12-31" },
    { normalizedDate: null, lexicalValue: "9999-12-31" },
  ])("leaves an open end out: %p", async (open) => {
    const { row: alone } = await insertDoc(
      `open-end-${typeof open.normalizedDate}`,
      evidence({ ...workEnd, ...open }),
    );
    expect(alone?.validityEndDates).toBeNull();
    const { row: beside } = await insertDoc(
      `open-end-beside-${typeof open.normalizedDate}`,
      evidence({ ...workEnd, ...open }, partEnd("2028-12-31", "ART 14")),
    );
    expect(beside?.validityEndDates).toEqual([
      { on: "2028-12-31", scope: "provision", part: "ART 14" },
    ]);
  });

  test.each<[string, unknown]>([
    ["not-an-object", "bad"],
    ["no-scope", { ...workEnd, scope: undefined }],
    [
      "no-date",
      { ...workEnd, normalizedDate: null, lexicalValue: "1001-01-01" },
    ],
    ["impossible-date", { ...workEnd, normalizedDate: "2026-02-30" }],
    ["placeholder", { ...workEnd, normalizedDate: "1001-01-01" }],
    ["number-note", { ...workEnd, annotation: 42 }],
    ["long-note", { ...workEnd, annotation: "x".repeat(1025) }],
  ])(
    "an end of a wrong shape makes the ends unknown: %s",
    async (label, bad) => {
      const { row } = await insertDoc(
        `bad-end-${label}`,
        evidence(partEnd("2028-12-31", "ART 14"), bad),
      );
      expect(row?.validityEndDates).toBeNull();
    },
  );

  test("an unreadable end leaves the days of application known, and the reverse", async () => {
    const applies = {
      meaning: { type: "applicability" },
      normalizedDate: "2009-01-11",
      scope: { type: "work" },
    };
    const { row } = await insertDoc(
      "bad-end-good-start",
      evidence(applies, { ...workEnd, normalizedDate: "2026-02-30" }),
    );
    expect(row).toMatchObject({
      applicabilityDates: [{ on: "2009-01-11", scope: "work" }],
      validityEndDates: null,
    });
    const { row: reverse } = await insertDoc(
      "bad-start-good-end",
      evidence({ ...applies, normalizedDate: "2026-02-30" }, workEnd),
    );
    expect(reverse).toMatchObject({
      applicabilityDates: null,
      validityEndDates: [{ on: "2026-12-30", scope: "work" }],
    });
  });

  test("the ends follow the metadata and nothing else", async () => {
    const { id, row } = await insertDoc("end-follows", evidence(workEnd), {
      validityEndDates: [{ on: "2020-01-01", scope: "work" }],
    });
    expect(row?.validityEndDates).toEqual([
      { on: "2026-12-30", scope: "work" },
    ]);
    const write = async (
      set: Partial<typeof legislationDocuments.$inferInsert>,
    ) => {
      await db
        .update(legislationDocuments)
        .set(set)
        .where(eq(legislationDocuments.id, id));
      return (await readDoc(id))?.validityEndDates;
    };
    expect(await write({ validityEndDates: null })).toEqual([
      { on: "2026-12-30", scope: "work" },
    ]);
    expect(
      await write({
        metadata: evidence({ ...workEnd, normalizedDate: "2027-06-30" }),
      }),
    ).toEqual([{ on: "2027-06-30", scope: "work" }]);
    expect(await write({ metadata: null })).toBeNull();
  });

  test.each(["CZE", "SVK", "AUT"])(
    "a metadata write of a law of %s changes its metadata alone",
    async (country) => {
      const { id } = await insertDoc(
        `national-${country}`,
        { note: "first" },
        { country },
      );
      const whole = async () =>
        (
          await db
            .select()
            .from(legislationDocuments)
            .where(eq(legislationDocuments.id, id))
        ).at(0) ?? panic("The written act is gone");
      const before = await whole();
      const metadata = evidence(workEnd);
      await db
        .update(legislationDocuments)
        .set({ metadata })
        .where(eq(legislationDocuments.id, id));
      const after = await whole();
      expect(before).toMatchObject({
        applicabilityDates: null,
        validityEndDates: null,
        textChangedOn: null,
      });
      expect(after).toEqual({
        ...before,
        metadata,
        payloadRevision: after.payloadRevision,
        updatedAt: after.updatedAt,
      });
    },
  );

  test("a withdrawal clears the day of a changed text and keeps it clear", async () => {
    const { id, row } = await insertDoc("text-changed", evidence(workEnd), {
      textChangedOn: "2027-01-05",
    });
    expect(row?.textChangedOn).toBe("2027-01-05");
    await db
      .update(legislationDocuments)
      .set({ metadata: {} })
      .where(eq(legislationDocuments.id, id));
    expect((await readDoc(id))?.textChangedOn).toBe("2027-01-05");
    await db
      .update(legislationDocuments)
      .set({
        windowDisposition: "withdrawn",
        windowDispositionBasis: "taken-down",
      })
      .where(eq(legislationDocuments.id, id));
    expect((await readDoc(id))?.textChangedOn).toBeNull();
    await db
      .update(legislationDocuments)
      .set({ textChangedOn: "2027-01-06" })
      .where(eq(legislationDocuments.id, id));
    expect((await readDoc(id))?.textChangedOn).toBeNull();
  });

  // Triggers of one moment run in the order of their names.
  test("gives one row whether it runs before or after the script reading", async () => {
    const write = async (suffix: string) => {
      const { id } = await insertDoc(suffix, {});
      await db
        .update(legislationDocuments)
        .set({
          metadata: {
            ...evidence(workEnd, {
              meaning: { type: "applicability" },
              normalizedDate: "2025-01-11",
              scope: { type: "work" },
            }),
            inlineScriptVersion: 1,
          },
          textChangedOn: "2027-01-05",
        })
        .where(eq(legislationDocuments.id, id));
      const read = async () =>
        (
          await db
            .select({
              applicabilityDates: legislationDocuments.applicabilityDates,
              validityEndDates: legislationDocuments.validityEndDates,
              textChangedOn: legislationDocuments.textChangedOn,
              inlineScriptVersion: legislationDocuments.inlineScriptVersion,
              payloadRevision: legislationDocuments.payloadRevision,
            })
            .from(legislationDocuments)
            .where(eq(legislationDocuments.id, id))
        ).at(0);
      const written = await read();
      await db
        .update(legislationDocuments)
        .set({
          windowDisposition: "withdrawn",
          windowDispositionBasis: "taken-down",
        })
        .where(eq(legislationDocuments.id, id));
      return { written, withdrawn: await read() };
    };
    const before = await write("order-before");
    expect(before).toMatchObject({
      written: {
        applicabilityDates: [{ on: "2025-01-11", scope: "work" }],
        validityEndDates: [{ on: "2026-12-30", scope: "work" }],
        textChangedOn: "2027-01-05",
        inlineScriptVersion: 1,
      },
      withdrawn: { textChangedOn: null, inlineScriptVersion: 1 },
    });
    await client.exec(
      "ALTER TRIGGER legislation_applicability_dates ON legislation_documents RENAME TO zz_applicability_dates",
    );
    const after = await write("order-after");
    await client.exec(
      "ALTER TRIGGER zz_applicability_dates ON legislation_documents RENAME TO legislation_applicability_dates",
    );
    expect(after).toEqual(before);
  });

  test.each(["applicability_dates", "validity_end_dates", "text_changed_on"])(
    "the public reader does not read %s",
    async (column) => {
      const refused = await rejectionOf(
        withPublicLawReaderRole(
          db,
          async (tx) =>
            await tx.execute(
              sql`SELECT ${sql.identifier(column)} FROM legislation_documents LIMIT 1`,
            ),
        ),
      );
      expect(
        String(refused instanceof Error ? refused.cause : refused),
      ).toContain("permission denied");
    },
  );
});
