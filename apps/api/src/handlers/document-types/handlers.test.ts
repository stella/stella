import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { asc, eq } from "drizzle-orm";

import { documentTypes, playbookDefinitions } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import createDocumentType from "@/api/handlers/document-types/create";
import deleteDocumentType from "@/api/handlers/document-types/delete";
import listDocumentTypes from "@/api/handlers/document-types/list";
import reorderDocumentTypes from "@/api/handlers/document-types/reorder";
import updateDocumentType from "@/api/handlers/document-types/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createOrganizationScopedTestDb } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

// The document-types write handlers are root-scoped: they read the acting org
// from `session.activeOrganizationId` and go through `safeDb` (RLS role
// `stella`). This suite drives them against the real pglite harness with two
// distinct orgs so ownership and cross-tenant isolation are exercised for real.

let testDb: TestDatabase;
let ids: TestIds;

const noopAuditRecorder: AuditRecorder = async () => undefined;

type OrgContext = ReturnType<typeof createOrgContext>;

const createOrgContext = (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
) => {
  const safeDb = createSafeDb(testDb, [], organizationId, userId);

  return {
    createAuditRecorder: () => noopAuditRecorder,
    // The wrapped safe handler authorizes `organizationSettings: ["update"]`
    // against this role before invoking the generator; owner clears every gate.
    memberRole: sessionMemberRole("owner"),
    recordAuditEvent: noopAuditRecorder,
    request: new Request("https://example.test/document-types"),
    route: "/v1/document-types" satisfies ApiRoutePath,
    safeDb,
    scopedDb: createOrganizationScopedTestDb(testDb, {
      organizationId,
      userId,
    }),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
  };
};

// The exported `.handler` returns the *unwrapped* success payload on ok, or an
// `HttpStatusResponse` (`{ code, response }`) on error — not a raw Result. So
// we mirror the cross-tenant harness: read the numeric status for errors and
// inspect the returned object fields for successes.
type TestEndpoint<TContext extends SafeHandlerLogContext> = {
  handler: (context: TContext) => Promise<unknown>;
};

const runHandler = async <TContext extends SafeHandlerLogContext>(
  endpoint: TestEndpoint<TContext>,
  context: OrgContext,
  requestShape: Record<string, unknown>,
): Promise<unknown> => {
  try {
    return await endpoint.handler(
      asTestRaw<TContext>({ ...context, ...requestShape }),
    );
  } catch (error) {
    return error;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// Errors surface as an `HttpStatusResponse`; success payloads have no
// status-like field. `null` means "the handler returned a success payload".
const getStatusCode = (result: unknown): number | null => {
  if (!isRecord(result)) {
    return null;
  }
  for (const field of ["status", "statusCode", "code"] as const) {
    if (typeof result[field] === "number") {
      return result[field];
    }
  }
  return null;
};

type DocumentTypeRow = {
  id: SafeId<"documentType">;
  key: string;
  label: string;
  sortOrder: number;
};

const asDocumentTypeRow = (result: unknown): DocumentTypeRow => {
  expect(getStatusCode(result)).toBeNull();
  if (
    !isRecord(result) ||
    typeof result["id"] !== "string" ||
    typeof result["key"] !== "string" ||
    typeof result["label"] !== "string" ||
    typeof result["sortOrder"] !== "number"
  ) {
    throw new Error("Expected a document-type row payload");
  }
  return {
    id: toSafeId<"documentType">(result["id"]),
    key: result["key"],
    label: result["label"],
    sortOrder: result["sortOrder"],
  };
};

const createType = async (context: OrgContext, label: string) =>
  asDocumentTypeRow(
    await runHandler(createDocumentType, context, { body: { label } }),
  );

const readOrgRows = async (
  organizationId: SafeId<"organization">,
): Promise<DocumentTypeRow[]> =>
  await testDb
    .select({
      id: documentTypes.id,
      key: documentTypes.key,
      label: documentTypes.label,
      sortOrder: documentTypes.sortOrder,
    })
    .from(documentTypes)
    .where(eq(documentTypes.organizationId, organizationId))
    .orderBy(asc(documentTypes.sortOrder), asc(documentTypes.key));

const readRow = async (
  documentTypeId: SafeId<"documentType">,
): Promise<DocumentTypeRow | undefined> =>
  (
    await testDb
      .select({
        id: documentTypes.id,
        key: documentTypes.key,
        label: documentTypes.label,
        sortOrder: documentTypes.sortOrder,
      })
      .from(documentTypes)
      .where(eq(documentTypes.id, documentTypeId))
  ).at(0);

const readFormerNames = async (documentTypeId: SafeId<"documentType">) =>
  (
    await testDb
      .select({ formerNames: documentTypes.formerNames })
      .from(documentTypes)
      .where(eq(documentTypes.id, documentTypeId))
  ).at(0)?.formerNames;

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

describe("document-types write handlers", () => {
  test("list: returns only the acting organization's types in display order", async () => {
    const orgA = createOrgContext(ids.orgA, ids.userA1);
    const orgB = createOrgContext(ids.orgB, ids.userB1);
    const first = await createType(orgA, "A: příloha / 2026? #1");
    const second = await createType(orgA, "Z: žaloba & újma");
    const foreign = await createType(orgB, "Foreign type");

    await runHandler(reorderDocumentTypes, orgA, {
      body: {
        expectedOrder: (await readOrgRows(ids.orgA))
          .map((row) => row.id)
          .join(","),
        orderedIds: [second.id, first.id],
      },
    });
    const { items } = asTestRaw<{ items: DocumentTypeRow[] }>(
      await runHandler(listDocumentTypes, orgA, {}),
    );

    // The other tests add types to this organization too.
    const own = await readOrgRows(ids.orgA);
    expect(new Set(items.map(({ id }) => id))).toEqual(
      new Set(own.map(({ id }) => id)),
    );
    expect(items.map(({ id }) => id)).not.toContain(foreign.id);
    expect(
      items
        .filter(({ id }) => id === first.id || id === second.id)
        .map(({ id, sortOrder }) => ({ id, sortOrder })),
    ).toEqual([
      { id: second.id, sortOrder: 0 },
      { id: first.id, sortOrder: 1 },
    ]);
  });

  test("create: a name that makes the same key yields a distinct key and a later sortOrder", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);

    const first = await createType(context, "NDA");
    const second = await createType(context, "NDA?");

    expect(first.key).toBe("nda");
    expect(second.key).toBe("nda-2");
    // Newest sorts last.
    expect(second.sortOrder).toBeGreaterThan(first.sortOrder);
    // The row is returned to the caller.
    expect(first.label).toBe("NDA");
  });

  test("update: renaming changes the label but leaves the key unchanged", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const created = await createType(context, "Lease Agreement");

    const result = await runHandler(updateDocumentType, context, {
      params: { documentTypeId: created.id },
      body: { label: "Rental Lease" },
    });
    const updated = asDocumentTypeRow(result);

    expect(updated.id).toBe(created.id);
    expect(updated.label).toBe("Rental Lease");
    expect(updated.key).toBe(created.key);
    expect(await readFormerNames(created.id)).toEqual(["Lease Agreement"]);
  });

  test("a former name stays with its type: refused for another, by its name, and free for itself", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const tenancy = await createType(context, "Sublease");
    const other = await createType(context, "Storage contract");
    const rename = async (
      documentTypeId: SafeId<"documentType">,
      label: string,
    ) =>
      await runHandler(updateDocumentType, context, {
        params: { documentTypeId },
        body: { label },
      });
    await rename(tenancy.id, "Subtenancy");

    for (const refused of [
      await runHandler(createDocumentType, context, {
        body: { label: " SUBLEASE" },
      }),
      await rename(other.id, "sublease"),
    ]) {
      expect(refused).toMatchObject({
        code: 409,
        response: {
          code: "document_type_former_name_taken",
          documentTypeName: "Subtenancy",
        },
      });
    }
    expect((await readRow(other.id))?.label).toBe("Storage contract");

    expect(getStatusCode(await rename(tenancy.id, "Sublease"))).toBeNull();
    expect(await readFormerNames(tenancy.id)).toEqual(["Subtenancy"]);
  });

  test("update: a type that remembers the most names it can is not renamed", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const created = await createType(context, "Name 0");
    const rename = async (label: string) =>
      await runHandler(updateDocumentType, context, {
        params: { documentTypeId: created.id },
        body: { label },
      });
    const formerNames = Array.from(
      { length: LIMITS.documentTypeFormerNamesCount },
      (_, index) => `Former ${String(index)}`,
    );
    await testDb
      .update(documentTypes)
      .set({ formerNames })
      .where(eq(documentTypes.id, created.id));

    expect(await rename("One name more")).toMatchObject({
      code: 409,
      response: { code: "document_type_former_names_full" },
    });
    expect((await readRow(created.id))?.label).toBe("Name 0");
    expect(await readFormerNames(created.id)).toEqual(formerNames);

    // The way on that the refusal names.
    expect(getStatusCode(await rename("Former 3"))).toBeNull();
    expect(await readFormerNames(created.id)).toEqual([
      ...formerNames.filter((name) => name !== "Former 3"),
      "Name 0",
    ]);
  });

  test("delete: frees the names the type has and had", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const created = await createType(context, "Franchise");
    await runHandler(updateDocumentType, context, {
      params: { documentTypeId: created.id },
      body: { label: "Franchising" },
    });
    await runHandler(deleteDocumentType, context, {
      params: { documentTypeId: created.id },
    });

    for (const label of ["Franchise", "Franchising"]) {
      const again = await createType(context, label);
      expect(again.id).not.toBe(created.id);
      expect(await readFormerNames(again.id)).toEqual([]);
    }
  });

  test("delete: succeeds for an unused document type", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const created = await createType(context, "Supply Agreement");

    const result = await runHandler(deleteDocumentType, context, {
      params: { documentTypeId: created.id },
    });

    expect(getStatusCode(result)).toBeNull();
    expect(await readRow(created.id)).toBeUndefined();
  });

  test("delete: is blocked with 409 while a playbook references its key", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const created = await createType(context, "Distribution Agreement");

    // A playbook stores the type's `key` in its JSONB scope (not a FK), so we
    // seed one directly to reproduce the "in use" guard.
    await testDb.insert(playbookDefinitions).values({
      id: toSafeId<"playbookDefinition">(Bun.randomUUIDv7()),
      organizationId: ids.orgA,
      name: "Distribution review",
      scope: { documentTypeKey: created.key },
      positions: { version: 3, items: [] },
    });

    const audited: unknown[] = [];
    const result = await runHandler(deleteDocumentType, context, {
      params: { documentTypeId: created.id },
      recordAuditEvent: auditRecorderDouble((events) => {
        audited.push(...events);
      }),
    });

    expect(result).toEqual({
      code: 409,
      response: {
        message:
          "In use by 1 playbook(s): Distribution review. Reassign them first.",
        retryable: false,
      },
    });
    expect(audited).toEqual([]);
    // The row is left in place so the user can reassign the playbook first.
    expect(await readRow(created.id)).toEqual(created);
  });

  test("reorder: sortOrder follows array position; foreign ids are ignored", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const a = await createType(context, "Reorder Alpha");
    const b = await createType(context, "Reorder Bravo");
    const c = await createType(context, "Reorder Charlie");

    // A document type owned by org B: not owned by org A, so it must be ignored
    // rather than error.
    const foreign = await createType(
      createOrgContext(ids.orgB, ids.userB1),
      "Reorder Foreign",
    );

    const result = await runHandler(reorderDocumentTypes, context, {
      body: {
        expectedOrder: (await readOrgRows(ids.orgA))
          .map((row) => row.id)
          .join(","),
        orderedIds: [c.id, a.id, b.id, foreign.id],
      },
    });

    expect(getStatusCode(result)).toBeNull();
    expect((await readRow(c.id))?.sortOrder).toBe(0);
    expect((await readRow(a.id))?.sortOrder).toBe(1);
    expect((await readRow(b.id))?.sortOrder).toBe(2);
    // The foreign row was untouched (still owned by org B).
    const foreignAfter = await readRow(foreign.id);
    expect(foreignAfter).toBeDefined();
    expect(await readOrgRows(ids.orgB)).toContainEqual(
      expect.objectContaining({ id: foreign.id }),
    );
  });

  test("isolation: org B cannot update an org A document type", async () => {
    const orgA = createOrgContext(ids.orgA, ids.userA1);
    const orgB = createOrgContext(ids.orgB, ids.userB1);
    const created = await createType(orgA, "Isolation Update Target");

    const result = await runHandler(updateDocumentType, orgB, {
      params: { documentTypeId: created.id },
      body: { label: "Hijacked" },
    });

    expect(getStatusCode(result)).toBe(404);
    // Org A's row is unchanged.
    const after = await readRow(created.id);
    expect(after?.label).toBe("Isolation Update Target");
  });

  test("isolation: org B cannot delete an org A document type", async () => {
    const orgA = createOrgContext(ids.orgA, ids.userA1);
    const orgB = createOrgContext(ids.orgB, ids.userB1);
    const created = await createType(orgA, "Isolation Delete Target");

    const result = await runHandler(deleteDocumentType, orgB, {
      params: { documentTypeId: created.id },
    });

    expect(getStatusCode(result)).toBe(404);
    // Org A's row still exists.
    expect(await readRow(created.id)).toBeDefined();
  });
});
