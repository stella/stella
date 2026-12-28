import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs, clauseCategories, clauses } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { exportHandler } from "./export";
import { importHandler } from "./import";
import { isClauseExportPayload } from "./import-export-schema";

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let recordAuditEvent: AuditRecorder;
const seededClauseIds: SafeId<"clause">[] = [];
const seededCategoryIds: SafeId<"clauseCategory">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const scoped = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  safeDb = toSafeDbMock(driverScopedDb(scoped));
  recordAuditEvent = createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: null,
    userId: ids.userA1,
    request: new Request("https://example.test/clauses/export"),
    server: null,
  });
});

afterAll(async () => {
  if (seededClauseIds.length > 0) {
    await testDb.delete(clauses).where(inArray(clauses.id, seededClauseIds));
  }
  if (seededCategoryIds.length > 0) {
    await testDb
      .delete(clauseCategories)
      .where(inArray(clauseCategories.id, seededCategoryIds));
  }
  await releaseRlsFixture();
});

describe("JSON and CSV Export/Import Integration", () => {
  test.each(["csv", "json"] as const)(
    "withholds %s export when audit recording fails",
    async (format) => {
      const res = await Result.gen(() =>
        exportHandler({
          safeDb,
          organizationId: ids.orgA,
          body: { format },
          recordAuditEvent: async () => {
            throw new HandlerError({
              status: 500,
              message: "Audit fixture unavailable",
            });
          },
        }),
      );
      expect(Result.isError(res)).toBe(true);
    },
  );

  test.each(["json", "csv"] as const)(
    "restores a %s selection filling every available library slot",
    async (format) => {
      const org = eq(clauses.organizationId, ids.orgA);
      const available =
        LIMITS.clausesPerOrganization - (await testDb.$count(clauses, org));
      expect(available).toBeGreaterThan(0);
      const rows = Array.from({ length: available }, (_, index) => ({
        id: toSafeId<"clause">(Bun.randomUUIDv7()),
        organizationId: ids.orgA,
        title: `Library roundtrip ${format} ${index}`,
        body: [{ text: `Clause ${index}` }],
        createdBy: ids.userA1,
      }));
      const titles = rows.map(({ title }) => title);
      const selection = and(org, inArray(clauses.title, titles));
      try {
        await testDb.insert(clauses).values(rows);
        const exported = await Result.gen(() =>
          exportHandler({
            safeDb,
            organizationId: ids.orgA,
            body: { format, ids: rows.map(({ id }) => id) },
            recordAuditEvent,
          }),
        );
        // The fixture owns one slot. Fill the CSV to the exact parser
        // boundary and verify the import reports the unavailable slots.
        const skipped =
          format === "csv" ? LIMITS.clausesPerOrganization - available : 0;
        const payload = await exported.unwrap().text();
        const file = new File(
          [payload, "\n", "overflow,Overflow,Body,tag\n".repeat(skipped)],
          `clauses.${format}`,
        );
        await testDb.delete(clauses).where(selection);
        const imported = await Result.gen(() =>
          importHandler({
            safeDb,
            organizationId: ids.orgA,
            userId: ids.userA1,
            body: { file },
            recordAuditEvent,
          }),
        );
        expect(imported.unwrap()).toMatchObject({
          created: available,
          skipped,
          errors: [],
        });
        const restored = await testDb
          .select({ title: clauses.title, body: clauses.body })
          .from(clauses)
          .where(selection);
        expect(
          new Map(restored.map(({ title, body }) => [title, body])),
        ).toEqual(new Map(rows.map(({ title, body }) => [title, body])));
      } finally {
        await testDb.delete(clauses).where(selection);
      }
    },
  );

  test.each(["json", "csv"] as const)(
    "rejects a %s file larger than a library before writing any rows",
    async (format) => {
      const count = LIMITS.clausesPerOrganization + 1;
      const content =
        format === "json"
          ? JSON.stringify({
              version: 1,
              exportedAt: "2026-01-01T00:00:00Z",
              clauses: Array.from({ length: count }, () => ({
                title: "Oversized",
                body: [{ text: "Body" }],
              })),
            })
          : `slug,title,body,tags\n${"oversized,Oversized,Body,tag\n".repeat(count)}`;
      const file = new File([content], `clauses.${format}`);
      const result = await Result.gen(() =>
        importHandler({
          safeDb,
          organizationId: ids.orgA,
          userId: ids.userA1,
          body: { file },
          recordAuditEvent,
        }),
      );
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toMatchObject({ status: 400 });
        expect(result.error.message).toContain("Too many clauses");
      }
      expect(
        await testDb.$count(
          clauses,
          and(
            eq(clauses.organizationId, ids.orgA),
            eq(clauses.title, "Oversized"),
          ),
        ),
      ).toBe(0);
    },
  );

  test("restores nested paths without merging identically named categories across branches", async () => {
    const paths = [
      ["Procurement", "Domestic", "Notice"],
      ["Procurement", "International", "Notice"],
      ["Procurement", "Domestic", "Notice"],
      ["Notice"],
    ];
    const items = paths.map((path, index) => ({
      title: `Category roundtrip ${index}`,
      body: [{ text: "Body" }],
      categoryName: "Notice",
      categoryPath: index === 3 ? undefined : path,
    }));
    const file = new File(
      [
        JSON.stringify({
          version: 1,
          exportedAt: "2026-01-01T00:00:00Z",
          clauses: items,
        }),
      ],
      "clauses.json",
    );
    const imported = await Result.gen(() =>
      importHandler({
        safeDb,
        organizationId: ids.orgA,
        userId: ids.userA1,
        body: { file },
        recordAuditEvent,
      }),
    );
    expect(imported.unwrap().created).toBe(items.length);
    const rows = await testDb
      .select({ id: clauses.id })
      .from(clauses)
      .where(
        and(
          eq(clauses.organizationId, ids.orgA),
          inArray(
            clauses.title,
            items.map((item) => item.title),
          ),
        ),
      );
    const exportedIds = rows.map((row) => row.id);
    seededClauseIds.push(...exportedIds);
    const categories = await testDb
      .select({ id: clauseCategories.id })
      .from(clauseCategories)
      .where(
        and(
          eq(clauseCategories.organizationId, ids.orgA),
          inArray(clauseCategories.name, paths.flat()),
        ),
      );
    seededCategoryIds.push(...categories.map((row) => row.id));
    expect(categories).toHaveLength(6);
    const exported = await Result.gen(() =>
      exportHandler({
        safeDb,
        recordAuditEvent,
        organizationId: ids.orgA,
        body: { ids: exportedIds, format: "json" },
      }),
    );
    const payload = await exported.unwrap().json();
    if (!isClauseExportPayload(payload)) {
      throw new Error("Invalid clause export");
    }
    expect(payload.clauses).toHaveLength(items.length);
    for (const [index, item] of items.entries()) {
      expect(payload.clauses).toContainEqual(
        expect.objectContaining({
          title: item.title,
          categoryPath: paths[index],
        }),
      );
    }
  });

  test("does not guess between duplicate siblings or leave a partial branch at capacity", async () => {
    const duplicates = Array.from({ length: 2 }, () => ({
      id: toSafeId<"clauseCategory">(Bun.randomUUIDv7()),
      organizationId: ids.orgA,
      name: "Duplicate root",
    }));
    await testDb.insert(clauseCategories).values(duplicates);
    seededCategoryIds.push(...duplicates.map((row) => row.id));
    const scope = eq(clauseCategories.organizationId, ids.orgA);
    const before = await testDb.$count(clauseCategories, scope);
    const items = [
      { title: "Ambiguous root", categoryPath: ["Duplicate root"] },
      {
        title: "Over capacity",
        categoryPath: Array.from(
          { length: LIMITS.clauseCategoriesCount },
          (_, i) => `Level ${i}`,
        ),
      },
    ].map((item) => ({ ...item, body: [{ text: "Body" }] }));
    const file = new File(
      [
        JSON.stringify({
          version: 1,
          exportedAt: "2026-01-01T00:00:00Z",
          clauses: items,
        }),
      ],
      "clauses.json",
    );
    const result = await Result.gen(() =>
      importHandler({
        safeDb,
        organizationId: ids.orgA,
        userId: ids.userA1,
        body: { file },
        recordAuditEvent,
      }),
    );
    expect(result.unwrap().errors).toHaveLength(2);
    const rows = await testDb
      .select({ id: clauses.id, categoryId: clauses.categoryId })
      .from(clauses)
      .where(
        and(
          eq(clauses.organizationId, ids.orgA),
          inArray(
            clauses.title,
            items.map((item) => item.title),
          ),
        ),
      );
    seededClauseIds.push(...rows.map((row) => row.id));
    expect(rows.map((row) => row.categoryId)).toEqual([null, null]);
    expect(await testDb.$count(clauseCategories, scope)).toBe(before);
  });

  test("exports existing clauses to CSV when requested", async () => {
    const clauseId = toSafeId<"clause">(Bun.randomUUIDv7());
    seededClauseIds.push(clauseId);

    await testDb.insert(clauses).values({
      id: clauseId,
      organizationId: ids.orgA,
      title: "Test Export Clause CSV",
      body: [{ text: "This is paragraph 1" }, { text: "This is paragraph 2" }],
      metadata: {
        version: 1,
        custom: {
          slug: "test-export-clause-csv-slug",
          tags: ["legal", "nda"],
        },
      },
      createdBy: ids.userA1,
    });

    const priorDeliveryRows = await testDb
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, "clause-library"));
    const res = await Result.gen(() =>
      exportHandler({
        safeDb,
        recordAuditEvent,
        organizationId: ids.orgA,
        body: { ids: [clauseId], format: "csv" },
      }),
    );

    expect(Result.isError(res)).toBe(false);
    if (!Result.isError(res)) {
      const response = res.value;
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/csv");
      const deliveryRows = await testDb
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.resourceId, "clause-library"));
      const currentDeliveryRows = deliveryRows.filter(
        (row) => !priorDeliveryRows.some((prior) => prior.id === row.id),
      );
      expect(currentDeliveryRows).toHaveLength(1);
      expect(currentDeliveryRows.at(0)).toMatchObject({
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
        userId: ids.userA1,
        metadata: { format: "csv" },
      });

      const csvText = await response.text();
      expect(
        csvText.includes(
          'test-export-clause-csv-slug,Test Export Clause CSV,"This is paragraph 1\nThis is paragraph 2","legal,nda"',
        ),
      ).toBe(true);
    }
  });

  test("exports existing clauses to JSON by default", async () => {
    const clauseId = toSafeId<"clause">(Bun.randomUUIDv7());
    seededClauseIds.push(clauseId);

    await testDb.insert(clauses).values({
      id: clauseId,
      organizationId: ids.orgA,
      title: "Test Export Clause JSON",
      body: [{ text: "This is paragraph 1" }],
      metadata: {
        version: 1,
        custom: {
          slug: "test-export-clause-json-slug",
          tags: ["legal"],
        },
      },
      createdBy: ids.userA1,
    });

    const priorDeliveryRows = await testDb
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, "clause-library"));
    const res = await Result.gen(() =>
      exportHandler({
        safeDb,
        recordAuditEvent,
        organizationId: ids.orgA,
        body: { ids: [clauseId] },
      }),
    );

    expect(Result.isError(res)).toBe(false);
    if (!Result.isError(res)) {
      const response = res.value;
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json");
      const deliveryRows = await testDb
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.resourceId, "clause-library"));
      const currentDeliveryRows = deliveryRows.filter(
        (row) => !priorDeliveryRows.some((prior) => prior.id === row.id),
      );
      expect(currentDeliveryRows).toHaveLength(1);
      expect(currentDeliveryRows.at(0)).toMatchObject({
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
        userId: ids.userA1,
        metadata: { format: "json" },
      });

      const jsonText = await response.text();
      const payload: {
        version: unknown;
        clauses: [{ title: unknown }];
      } = JSON.parse(jsonText);
      expect(payload.version).toBe(1);
      expect(payload.clauses[0].title).toBe("Test Export Clause JSON");
    }
  });

  test("imports clauses from a valid CSV", async () => {
    const csvContent = [
      "slug,title,body,tags",
      'imported-csv-slug,Imported CSV Clause 1,"Body paragraph 1\nBody paragraph 2","tag1,tag2"',
    ].join("\n");

    const file = new File([csvContent], "clauses.csv", { type: "text/csv" });
    const auditRecorder = async () => undefined;

    const res = await Result.gen(() =>
      importHandler({
        safeDb,
        organizationId: ids.orgA,
        userId: ids.userA1,
        body: { file },
        recordAuditEvent: auditRecorder,
      }),
    );

    expect(Result.isError(res)).toBe(false);
    if (!Result.isError(res)) {
      expect(res.value.created).toBe(1);

      const insertedRows = await testDb
        .select()
        .from(clauses)
        .where(eq(clauses.title, "Imported CSV Clause 1"));
      const inserted = insertedRows[0];

      expect(inserted).toBeDefined();
      if (inserted) {
        seededClauseIds.push(inserted.id);
        expect(inserted.body).toEqual([
          { text: "Body paragraph 1" },
          { text: "Body paragraph 2" },
        ]);
        expect(inserted.metadata).toMatchObject({
          version: 1,
          custom: {
            slug: "imported-csv-slug",
            tags: ["tag1", "tag2"],
          },
        });
      }
    }
  });

  test("roundtrips comma and backslash characters inside tags", async () => {
    const clauseId = toSafeId<"clause">(Bun.randomUUIDv7());
    seededClauseIds.push(clauseId);

    await testDb.insert(clauses).values({
      id: clauseId,
      organizationId: ids.orgA,
      title: "CSV Tag Roundtrip Clause",
      body: [{ text: "First paragraph" }, { text: "Second paragraph" }],
      metadata: {
        version: 1,
        custom: {
          slug: "csv-tag-roundtrip",
          tags: ["civil, commercial", String.raw`path\segment`],
        },
      },
      createdBy: ids.userA1,
    });

    const exportResult = await Result.gen(() =>
      exportHandler({
        safeDb,
        recordAuditEvent,
        organizationId: ids.orgA,
        body: { ids: [clauseId], format: "csv" },
      }),
    );
    expect(Result.isError(exportResult)).toBe(false);
    if (Result.isError(exportResult)) {
      return;
    }

    const file = new File(
      [await exportResult.value.text()],
      "clauses-roundtrip.csv",
      {
        type: "text/csv",
      },
    );
    const importResult = await Result.gen(() =>
      importHandler({
        safeDb,
        organizationId: ids.orgA,
        userId: ids.userA1,
        body: { file },
        recordAuditEvent: async () => undefined,
      }),
    );
    expect(Result.isError(importResult)).toBe(false);
    if (Result.isError(importResult)) {
      return;
    }

    expect(importResult.value.created).toBe(1);
    const rows = await testDb
      .select()
      .from(clauses)
      .where(eq(clauses.title, "CSV Tag Roundtrip Clause"));
    const imported = rows.find((row) => row.id !== clauseId);
    expect(imported).toBeDefined();
    if (!imported) {
      return;
    }

    seededClauseIds.push(imported.id);
    expect(imported.body).toEqual([
      { text: "First paragraph" },
      { text: "Second paragraph" },
    ]);
    expect(imported.metadata).toMatchObject({
      version: 1,
      custom: {
        slug: "csv-tag-roundtrip",
        tags: ["civil, commercial", String.raw`path\segment`],
      },
    });
  });

  test("imports clauses from a valid JSON payload", async () => {
    const jsonPayload = {
      version: 1,
      exportedAt: "2026-07-26T00:00:00Z",
      clauses: [
        {
          title: "Imported JSON Clause 1",
          description: "A description",
          usageNotes: "Usage notes",
          language: "en",
          body: [{ text: "JSON Body paragraph 1" }],
          metadata: {
            version: 1,
            custom: {
              slug: "imported-json-slug",
              tags: ["tag-json"],
            },
          },
          categoryName: "Imported JSON Contracts",
          categoryPath: ["Imported JSON Contracts"],
        },
      ],
    };

    const file = new File([JSON.stringify(jsonPayload)], "clauses.json", {
      type: "application/json",
    });
    const auditRecorder = async () => undefined;

    const res = await Result.gen(() =>
      importHandler({
        safeDb,
        organizationId: ids.orgA,
        userId: ids.userA1,
        body: { file },
        recordAuditEvent: auditRecorder,
      }),
    );

    expect(Result.isError(res)).toBe(false);
    if (!Result.isError(res)) {
      expect(res.value.created).toBe(1);

      const insertedRows = await testDb
        .select()
        .from(clauses)
        .where(eq(clauses.title, "Imported JSON Clause 1"));
      const inserted = insertedRows[0];

      expect(inserted).toBeDefined();
      if (inserted) {
        seededClauseIds.push(inserted.id);
        expect(inserted.body).toEqual([{ text: "JSON Body paragraph 1" }]);
        expect(inserted.metadata).toMatchObject({
          version: 1,
          custom: {
            slug: "imported-json-slug",
            tags: ["tag-json"],
          },
        });
      }

      const importedCategories = await testDb
        .select({ id: clauseCategories.id })
        .from(clauseCategories)
        .where(eq(clauseCategories.name, "Imported JSON Contracts"));
      const importedCategory = importedCategories.at(0);
      if (importedCategory) {
        seededCategoryIds.push(importedCategory.id);
      }
    }
  });

  test("rejects CSV with missing required headers", async () => {
    const csvContent = [
      "title,body",
      'Imported Clause 1,"Body paragraph 1"',
    ].join("\n");

    const file = new File([csvContent], "clauses.csv", { type: "text/csv" });
    const auditRecorder = async () => undefined;

    const res = await Result.gen(() =>
      importHandler({
        safeDb,
        organizationId: ids.orgA,
        userId: ids.userA1,
        body: { file },
        recordAuditEvent: auditRecorder,
      }),
    );

    expect(Result.isError(res)).toBe(true);
    if (Result.isError(res)) {
      expect(res.error).toMatchObject({
        status: 400,
      });
      expect(res.error.message).toContain("Missing required CSV headers");
    }
  });

  test("rejects unterminated quoted CSV without inserting a clause", async () => {
    const file = new File(
      [
        [
          "slug,title,body,tags",
          'first,Malformed CSV Clause,"Body',
          "second,Absorbed Clause,Body,tag",
        ].join("\n"),
      ],
      "clauses.csv",
      { type: "text/csv" },
    );

    const result = await Result.gen(() =>
      importHandler({
        safeDb,
        organizationId: ids.orgA,
        userId: ids.userA1,
        body: { file },
        recordAuditEvent: async () => undefined,
      }),
    );

    expect(Result.isError(result)).toBe(true);
    if (!Result.isError(result)) {
      return;
    }
    expect(result.error).toMatchObject({
      status: 400,
      message: "Invalid CSV file",
    });

    const rows = await testDb
      .select({ id: clauses.id })
      .from(clauses)
      .where(eq(clauses.title, "Malformed CSV Clause"));
    expect(rows).toEqual([]);
  });

  test("rejects invalid JSON payload", async () => {
    const file = new File([JSON.stringify({ bad: "format" })], "clauses.json", {
      type: "application/json",
    });
    const auditRecorder = async () => undefined;

    const res = await Result.gen(() =>
      importHandler({
        safeDb,
        organizationId: ids.orgA,
        userId: ids.userA1,
        body: { file },
        recordAuditEvent: auditRecorder,
      }),
    );

    expect(Result.isError(res)).toBe(true);
    if (Result.isError(res)) {
      expect(res.error).toMatchObject({
        status: 400,
      });
      expect(res.error.message).toContain("Invalid clause export format");
    }
  });
});
