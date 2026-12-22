import { describe, expect, test } from "bun:test";

import type { PropertyContent, PropertyTool } from "@/api/db/schema-validators";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { auditEventChanges } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { DOCUMENT_TYPE_CLASSIFIER_ROLE } from "@/api/lib/properties/create-schema";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock as createBaseScopedDbMock } from "@/api/tests/scoped-db-mock";

import updateProperty from "./update";

type UpdatePropertyCtx = Parameters<typeof updateProperty.handler>[0];

const fileProperty = {
  id: toSafeId<"property">("file_fixture"),
  name: "Documents",
  content: { version: 1 as const, type: "file" as const },
  tool: { version: 1 as const, type: "manual-input" as const },
  role: null,
  dependencies: [],
};

const createScopedDbMock = (tx: Parameters<typeof createBaseScopedDbMock>[0]) =>
  createBaseScopedDbMock({
    insert: () => ({ values: async () => undefined }),
    ...(typeof tx === "object" && tx !== null ? tx : {}),
  });

const createContext = ({
  body,
  safeDb,
  scopedDb,
  recordAuditEvent = async () => {},
}: {
  body: UpdatePropertyCtx["body"];
  safeDb: UpdatePropertyCtx["safeDb"];
  scopedDb: UpdatePropertyCtx["scopedDb"];
  recordAuditEvent?: UpdatePropertyCtx["recordAuditEvent"];
}): UpdatePropertyCtx =>
  asTestRaw<UpdatePropertyCtx>({
    body,
    request: new Request(
      "https://example.test/v1/properties/workspace_test/property/property_test",
      { method: "POST" },
    ),
    route:
      "/v1/properties/:workspaceId/property/:propertyId" satisfies ApiRoutePath,
    safeDb,
    scopedDb,
    params: { propertyId: toSafeId<"property">("property_test") },
    workspaceId: toSafeId<"workspace">("workspace_test"),
    memberRole: sessionMemberRole("owner"),
    session: {
      activeOrganizationId: toSafeId<"organization">("org_test"),
    },
    user: { id: toSafeId<"user">("user_test") },
    recordAuditEvent,
  });

describe("updateProperty", () => {
  test("file policy reads the stored type under the write lock before refusing", async () => {
    const order: string[] = [];
    const storedContent = {
      version: 1 as const,
      get type() {
        order.push("check");
        return "file" as const;
      },
    };
    const { safeDb, scopedDb } = createScopedDbMock({
      execute: async () => {
        order.push("lock");
      },
      select: () => {
        order.push("select");
        return {
          from: () => ({
            where: () => ({
              for: async (mode: string) => {
                order.push(`for:${mode}`);
                return [
                  {
                    id: toSafeId<"property">("property_test"),
                    name: "Documents",
                    content: storedContent,
                    tool: { version: 1, type: "manual-input" },
                    status: "fresh",
                    playbookSourceId: null,
                  },
                ];
              },
            }),
          }),
        };
      },
      update: () => {
        order.push("write");
        return { set: () => ({ where: async () => undefined }) };
      },
    });
    const result = await updateProperty.handler(
      createContext({
        safeDb,
        scopedDb,
        body: {
          name: "Changed",
          content: { version: 1, type: "text" },
          tool: { version: 1, type: "manual-input" },
        },
      }),
    );
    expect(result).toMatchObject({
      code: 422,
      response: { code: "file_property_type_immutable", retryable: false },
    });
    expect(order).toEqual(["lock", "select", "for:update", "check"]);
  });

  test("rejects a select fallback outside the supplied options", async () => {
    const { getCallCount, safeDb, scopedDb } = createScopedDbMock({});

    const result = await updateProperty.handler(
      createContext({
        safeDb,
        scopedDb,
        body: {
          name: "Decision",
          content: {
            version: 1,
            type: "single-select",
            options: [
              { value: "Yes", color: "green" },
              { value: "No", color: "red" },
            ],
            fallback: "Maybe",
          },
          tool: { version: 1, type: "manual-input" },
        },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Fallback must match one of the supplied options" },
    });
    expect(getCallCount()).toBe(0);
  });

  test("preserves dependency gates when renaming a playbook-materialized manual column", async () => {
    const gateRow = {
      dependsOnPropertyId: toSafeId<"property">("classifier_prop"),
      condition: {
        type: "compare",
        left: { type: "property", propertyId: toSafeId("classifier_prop") },
        op: "eq",
        right: { type: "literal", value: "NDA" },
      },
    };
    const oldDependencies = [gateRow];

    let deleteCalled = false;
    let auditedDependencies: unknown;
    const updatePatches: unknown[] = [];

    let lockCallCount = 0;
    const { safeDb, scopedDb } = createScopedDbMock({
      execute: async () => {
        lockCallCount++;
        await Promise.resolve();
      },
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [
              {
                id: toSafeId<"property">("property_test"),
                name: "Old name",
                content: { version: 1, type: "text" },
                tool: { version: 1, type: "manual-input" },
                status: "fresh",
                playbookSourceId: "pb_src_test",
              },
            ],
          }),
        }),
      }),
      query: {
        propertyDependencies: { findMany: async () => oldDependencies },
      },
      update: () => ({
        set: (patch: unknown) => {
          updatePatches.push(patch);
          return { where: async () => undefined };
        },
      }),
      delete: () => {
        deleteCalled = true;
        return { where: async () => undefined };
      },
    });

    const result = await updateProperty.handler(
      createContext({
        safeDb,
        scopedDb,
        recordAuditEvent: async (_tx, event) => {
          const single = Array.isArray(event) ? event.at(0) : event;
          auditedDependencies = (single ? auditEventChanges(single) : null)?.[
            "dependencies"
          ];
        },
        body: {
          name: "New name",
          content: { version: 1, type: "text" },
          tool: { version: 1, type: "manual-input" },
        },
      }),
    );

    expect(result).toEqual({});
    expect(lockCallCount).toBe(1);
    expect(deleteCalled).toBe(false);
    expect(updatePatches).toEqual([
      expect.objectContaining({
        name: "New name",
        content: { version: 1, type: "text" },
      }),
    ]);
    expect(auditedDependencies).toEqual({
      old: oldDependencies,
      new: oldDependencies,
    });
  });

  test.each(["fresh", "stale"])(
    "leaves a %s AI column untouched after resolving its implicit input",
    async (status) => {
      const fileId = fileProperty.id;
      const content = { version: 1, type: "text" } satisfies PropertyContent;
      const storedTool = {
        version: 1,
        type: "ai-model",
        prompt: "Summarize\n",
      } satisfies PropertyTool;
      const oldDependencies = [
        { dependsOnPropertyId: fileId, condition: null },
      ];
      const writes: unknown[] = [];
      const { safeDb, scopedDb } = createScopedDbMock({
        update: () => ({
          set: (patch: unknown) => {
            writes.push(patch);
            return { where: async () => undefined };
          },
        }),
        select: () => ({
          from: () => ({
            where: () => ({
              for: async () => [
                {
                  id: toSafeId<"property">("property_test"),
                  name: "Summary",
                  content,
                  tool: storedTool,
                  role: null,
                  status,
                  kinds: ["document"],
                  playbookSourceId: null,
                },
              ],
            }),
          }),
        }),
        query: {
          propertyDependencies: { findMany: async () => oldDependencies },
          properties: {
            findMany: async () => [fileProperty],
          },
        },
      });

      expect(
        await updateProperty.handler(
          createContext({
            safeDb,
            scopedDb,
            body: {
              name: "Summary",
              content,
              tool: { ...storedTool, prompt: "Summarize", dependencies: [] },
            },
          }),
        ),
      ).toEqual({});
      expect(writes).toEqual([]);
    },
  );

  test("rejects updates that would create a second document type classifier", async () => {
    let updateCalled = false;
    const { safeDb, scopedDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [
              {
                id: toSafeId<"property">("property_test"),
                name: "Ordinary",
                content: { version: 1, type: "text" },
                tool: { version: 1, type: "manual-input" },
                role: null,
                status: "fresh",
                playbookSourceId: null,
              },
            ],
          }),
        }),
      }),
      query: {
        propertyDependencies: { findMany: async () => [] },
        properties: {
          findMany: async () => [
            fileProperty,
            {
              id: toSafeId<"property">("property_test"),
              name: "Document Type",
              content: {
                version: 1,
                type: "single-select",
                options: [{ value: "NDA", color: "blue" }],
                fallback: null,
              },
              tool: { version: 1, type: "ai-model", prompt: "classify" },
              role: null,
              dependencies: [],
            },
            {
              id: toSafeId<"property">("property_existing"),
              name: "Type de document",
              content: {
                version: 1,
                type: "single-select",
                options: [{ value: "MSA", color: "green" }],
                fallback: null,
              },
              tool: { version: 1, type: "ai-model", prompt: "classify" },
              role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
              dependencies: [],
            },
          ],
        },
      },
      update: () => {
        updateCalled = true;
        return { set: () => ({ where: async () => undefined }) };
      },
    });

    const result = await updateProperty.handler(
      createContext({
        safeDb,
        scopedDb,
        body: {
          name: "Document Type",
          content: {
            version: 1,
            type: "single-select",
            options: [{ value: "NDA", color: "blue" }],
            fallback: null,
          },
          tool: {
            version: 1,
            type: "ai-model",
            prompt: "classify",
            dependencies: [],
          },
        },
      }),
    );

    expect(result).toEqual({
      code: 422,
      response: { message: "Document type classifier already exists" },
    });
    expect(updateCalled).toBe(false);
  });

  test("clears the classifier role when the updated shape no longer matches", async () => {
    let updatePatch: unknown;
    const { safeDb, scopedDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [
              {
                id: toSafeId<"property">("property_test"),
                name: "Type de document",
                content: {
                  version: 1,
                  type: "single-select",
                  options: [{ value: "NDA", color: "blue" }],
                  fallback: null,
                },
                tool: { version: 1, type: "ai-model", prompt: "classify" },
                role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
                status: "fresh",
                playbookSourceId: null,
              },
            ],
          }),
        }),
      }),
      query: {
        propertyDependencies: { findMany: async () => [] },
        properties: {
          findMany: async () => [
            fileProperty,
            {
              id: toSafeId<"property">("property_test"),
              name: "Type de document",
              content: {
                version: 1,
                type: "single-select",
                options: [{ value: "NDA", color: "blue" }],
                fallback: null,
              },
              tool: { version: 1, type: "ai-model", prompt: "classify" },
              role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
              dependencies: [],
            },
          ],
        },
      },
      update: () => ({
        set: (patch: unknown) => {
          updatePatch = patch;
          return { where: async () => undefined };
        },
      }),
      delete: () => ({ where: async () => undefined }),
    });

    const result = await updateProperty.handler(
      createContext({
        safeDb,
        scopedDb,
        body: {
          name: "Type de document",
          content: { version: 1, type: "text" },
          tool: { version: 1, type: "manual-input" },
        },
      }),
    );

    expect(result).toEqual({});
    expect(updatePatch).toMatchObject({ role: null });
  });

  test("preserves legacy classifier identity when renaming before backfill", async () => {
    let updatePatch: unknown;
    const content = {
      version: 1,
      type: "single-select",
      options: [{ value: "NDA", color: "blue" }],
      fallback: null,
    } satisfies PropertyContent;
    const tool = {
      version: 1,
      type: "ai-model",
      prompt: "classify",
    } satisfies PropertyTool;
    const { safeDb, scopedDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [
              {
                id: toSafeId<"property">("property_test"),
                name: "Document Type",
                content,
                tool,
                role: null,
                status: "fresh",
                playbookSourceId: null,
              },
            ],
          }),
        }),
      }),
      query: {
        propertyDependencies: { findMany: async () => [] },
        properties: {
          findMany: async () => [
            fileProperty,
            {
              id: toSafeId<"property">("property_test"),
              name: "Document Type",
              content,
              tool,
              role: null,
              dependencies: [],
            },
          ],
        },
      },
      update: () => ({
        set: (patch: unknown) => {
          updatePatch = patch;
          return { where: async () => undefined };
        },
      }),
      delete: () => ({ where: async () => undefined }),
    });

    const result = await updateProperty.handler(
      createContext({
        safeDb,
        scopedDb,
        body: {
          name: "Type de document",
          content,
          tool: {
            ...tool,
            dependencies: [],
          },
        },
      }),
    );

    expect(result).toEqual({});
    expect(updatePatch).toMatchObject({ role: DOCUMENT_TYPE_CLASSIFIER_ROLE });
  });

  test("allows roleless legacy duplicates to be renamed when a tagged classifier exists", async () => {
    let updatePatch: unknown;
    const content = {
      version: 1,
      type: "single-select",
      options: [{ value: "NDA", color: "blue" }],
      fallback: null,
    } satisfies PropertyContent;
    const tool = {
      version: 1,
      type: "ai-model",
      prompt: "classify",
    } satisfies PropertyTool;
    const { safeDb, scopedDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [
              {
                id: toSafeId<"property">("property_legacy"),
                name: "Document Type",
                content,
                tool,
                role: null,
                status: "fresh",
                playbookSourceId: null,
              },
            ],
          }),
        }),
      }),
      query: {
        propertyDependencies: { findMany: async () => [] },
        properties: {
          findMany: async () => [
            fileProperty,
            {
              id: toSafeId<"property">("property_legacy"),
              name: "Document Type",
              content,
              tool,
              role: null,
              dependencies: [],
            },
            {
              id: toSafeId<"property">("property_classifier"),
              name: "Type de document",
              content,
              tool,
              role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
              dependencies: [],
            },
          ],
        },
      },
      update: () => ({
        set: (patch: unknown) => {
          updatePatch = patch;
          return { where: async () => undefined };
        },
      }),
      delete: () => ({ where: async () => undefined }),
    });

    const result = await updateProperty.handler(
      createContext({
        safeDb,
        scopedDb,
        body: {
          name: "Legacy Type",
          content,
          tool: {
            ...tool,
            dependencies: [],
          },
        },
      }),
    );

    expect(result).toEqual({});
    expect(updatePatch).toMatchObject({ role: null });
  });

  test("allows duplicate roleless legacy classifiers to be renamed before backfill", async () => {
    let updatePatch: unknown;
    const content = {
      version: 1,
      type: "single-select",
      options: [{ value: "NDA", color: "blue" }],
      fallback: null,
    } satisfies PropertyContent;
    const tool = {
      version: 1,
      type: "ai-model",
      prompt: "classify",
    } satisfies PropertyTool;
    const { safeDb, scopedDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [
              {
                id: toSafeId<"property">("property_legacy"),
                name: "Document Type",
                content,
                tool,
                role: null,
                status: "fresh",
                playbookSourceId: null,
              },
            ],
          }),
        }),
      }),
      query: {
        propertyDependencies: { findMany: async () => [] },
        properties: {
          findMany: async () => [
            fileProperty,
            {
              id: toSafeId<"property">("property_legacy"),
              name: "Document Type",
              content,
              tool,
              role: null,
              dependencies: [],
            },
            {
              id: toSafeId<"property">("property_duplicate"),
              name: "Document Type",
              content,
              tool,
              role: null,
              dependencies: [],
            },
          ],
        },
      },
      update: () => ({
        set: (patch: unknown) => {
          updatePatch = patch;
          return { where: async () => undefined };
        },
      }),
      delete: () => ({ where: async () => undefined }),
    });

    const result = await updateProperty.handler(
      createContext({
        safeDb,
        scopedDb,
        body: {
          name: "Legacy Type",
          content,
          tool: {
            ...tool,
            dependencies: [],
          },
        },
      }),
    );

    expect(result).toEqual({});
    expect(updatePatch).toMatchObject({ role: null });
  });

  test("allows edits to a tagged classifier when legacy duplicates remain", async () => {
    let updatePatch: unknown;
    const { safeDb, scopedDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [
              {
                id: toSafeId<"property">("property_test"),
                name: "Type de document",
                content: {
                  version: 1,
                  type: "single-select",
                  options: [{ value: "NDA", color: "blue" }],
                  fallback: null,
                },
                tool: { version: 1, type: "ai-model", prompt: "classify" },
                role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
                status: "fresh",
                playbookSourceId: null,
              },
            ],
          }),
        }),
      }),
      query: {
        propertyDependencies: { findMany: async () => [] },
        properties: {
          findMany: async () => [
            fileProperty,
            {
              id: toSafeId<"property">("property_test"),
              name: "Type de document",
              content: {
                version: 1,
                type: "single-select",
                options: [{ value: "NDA", color: "blue" }],
                fallback: null,
              },
              tool: { version: 1, type: "ai-model", prompt: "classify" },
              role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
              dependencies: [],
            },
            {
              id: toSafeId<"property">("property_legacy"),
              name: "Document Type",
              content: {
                version: 1,
                type: "single-select",
                options: [{ value: "MSA", color: "green" }],
                fallback: null,
              },
              tool: { version: 1, type: "ai-model", prompt: "classify" },
              role: null,
              dependencies: [],
            },
          ],
        },
      },
      update: () => ({
        set: (patch: unknown) => {
          updatePatch = patch;
          return { where: async () => undefined };
        },
      }),
      delete: () => ({ where: async () => undefined }),
    });

    const result = await updateProperty.handler(
      createContext({
        safeDb,
        scopedDb,
        body: {
          name: "Type de document",
          content: {
            version: 1,
            type: "single-select",
            options: [{ value: "NDA", color: "blue" }],
            fallback: null,
          },
          tool: {
            version: 1,
            type: "ai-model",
            prompt: "updated classifier",
            dependencies: [],
          },
        },
      }),
    );

    expect(result).toEqual({});
    expect(updatePatch).toMatchObject({ role: DOCUMENT_TYPE_CLASSIFIER_ROLE });
  });

  describe("dependency cap on a list stored past it", () => {
    const storedCount = LIMITS.propertyDependenciesPerProperty + 4;
    const dependencyAt = (index: number) => ({
      dependsOnPropertyId: toSafeId<"property">(`input_${index}`),
      condition: null,
    });
    const storedDependencies = Array.from({ length: storedCount }, (_, index) =>
      dependencyAt(index),
    );
    const content = { version: 1, type: "text" } satisfies PropertyContent;
    const tool = {
      version: 1,
      type: "ai-model",
      prompt: "summarise",
    } satisfies PropertyTool;

    const mockDb = () => {
      let insertedCount: number | null = null;
      const { safeDb, scopedDb } = createScopedDbMock({
        select: () => ({
          from: () => ({
            where: () => ({
              for: async () => [
                {
                  id: toSafeId<"property">("property_test"),
                  name: "Summary",
                  content,
                  tool,
                  role: null,
                  status: "fresh",
                  playbookSourceId: null,
                },
              ],
            }),
          }),
        }),
        query: {
          propertyDependencies: { findMany: async () => storedDependencies },
          properties: { findMany: async () => [] },
        },
        update: () => ({
          set: () => ({ where: async () => undefined }),
        }),
        delete: () => ({ where: async () => undefined }),
        insert: () => ({
          values: async (rows: unknown[]) => {
            insertedCount = rows.length;
          },
        }),
      });
      return { safeDb, scopedDb, insertedCount: () => insertedCount };
    };

    test("keeps a stored list at its size", async () => {
      const db = mockDb();
      const result = await updateProperty.handler(
        createContext({
          safeDb: db.safeDb,
          scopedDb: db.scopedDb,
          body: {
            name: "Summary",
            content,
            tool: { ...tool, dependencies: storedDependencies },
          },
        }),
      );

      expect(storedCount).toBeGreaterThan(
        LIMITS.propertyDependenciesPerProperty,
      );
      expect(result).toEqual({});
      expect(db.insertedCount()).toBe(storedCount);
    });

    test("rejects growing a stored list past the cap", async () => {
      const db = mockDb();
      const result = await updateProperty.handler(
        createContext({
          safeDb: db.safeDb,
          scopedDb: db.scopedDb,
          body: {
            name: "Summary",
            content,
            tool: {
              ...tool,
              dependencies: [...storedDependencies, dependencyAt(storedCount)],
            },
          },
        }),
      );

      expect(result).toEqual({
        code: 422,
        response: { message: "Too many dependencies" },
      });
      expect(db.insertedCount()).toBeNull();
    });
  });
});
