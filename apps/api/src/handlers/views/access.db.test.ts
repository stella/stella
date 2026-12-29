import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { VIEW_FILTERS_MAX } from "@stll/api-contract";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import {
  workspaceMembers,
  workspaces,
  workspaceViews,
  workspaceViewTemplates,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import exportReport from "@/api/handlers/reports/views/export";
import createViewTemplate from "@/api/handlers/view-templates/create";
import deleteViewTemplate from "@/api/handlers/view-templates/delete";
import listViewTemplates from "@/api/handlers/view-templates/list";
import readNavigation from "@/api/handlers/workspaces/read-navigation";
import { HttpStatusResponse } from "@/api/http/status";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { avtViewAccessStatus } from "@/api/lib/auth/feature-access/view-eligibility";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { FeatureAccessGrants } from "@/api/lib/feature-access/grants-schema";
import type { ViewLayout } from "@/api/lib/views-schema";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import convertView from "./convert";
import createView from "./create";
import deleteView from "./delete";
import listViews from "./list";
import reorderViews from "./reorder";
import exportTableView from "./table/export";
import updateView from "./update";

const testState = createTestState({ file: import.meta.path, config: env });

setDefaultTimeout(120_000);
let testDb: TestDatabase;
let shared: TestIds;
let ids: TestIds;
const seededTemplateIds: SafeId<"workspaceViewTemplate">[] = [];
const layout = (type: "avt" | "filesystem"): ViewLayout =>
  type === "avt"
    ? {
        type,
        version: 1,
        listId: null,
        filters: [],
        sorts: [],
        hiddenProperties: [],
        calculations: [],
      }
    : {
        type,
        version: 1,
        filters: [],
        sorts: [],
        hiddenProperties: [],
        calculations: [],
      };

const seed = async (type: "avt" | "filesystem") => {
  const id = createSafeId<"workspaceView">();
  await testDb.insert(workspaceViews).values({
    id,
    workspaceId: ids.wsA1,
    name: "View",
    layout: layout(type),
    position: 0,
  });
  return id;
};

const context = () => ({
  audit: auditRecorderDouble(),
  workspaceId: ids.wsA1,
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
  safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
});

const withAccess = async <T>(
  status: "available" | "unavailable" | "colleague",
  run: () => Promise<T>,
) => {
  const restoreRuntime = setRuntimeModeForTesting({
    mode: RUNTIME_MODE.strict,
  });
  const previous = env.API_FEATURE_ACCESS_GRANTS;
  const previousDeployment = env.FEATURE_LEGAL_LISTS;
  testState.setConfig("FEATURE_LEGAL_LISTS", true);
  const grantsByStatus = {
    available: {
      "legal-lists": [{ type: "organization", organizationId: ids.orgA }],
      "list-verification": [{ type: "organization", organizationId: ids.orgA }],
    },
    unavailable: {},
    colleague: {
      "list-verification": [
        {
          type: "member",
          organizationId: ids.orgA,
          email: `${ids.userA2}@example.test`,
        },
      ],
    },
  } satisfies Record<typeof status, FeatureAccessGrants>;
  testState.setConfig("API_FEATURE_ACCESS_GRANTS", grantsByStatus[status]);
  try {
    const resolved = await context().safeDb(
      async (tx) =>
        await resolveFeatureAccessSnapshot({
          tx,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
    );
    if (resolved.isErr()) {
      throw resolved.error;
    }
    expect(
      avtViewAccessStatus({
        snapshot: resolved.value,
        organizationId: ids.orgA,
        userId: ids.userA1,
      }),
    ).toBe(status === "available" ? "available" : "unavailable");
    return await run();
  } finally {
    restoreRuntime();
    testState.setConfig("API_FEATURE_ACCESS_GRANTS", previous);
    testState.setConfig("FEATURE_LEGAL_LISTS", previousDeployment);
  }
};

const expectNotFound = (result: unknown) => {
  expect(result).toBeInstanceOf(HttpStatusResponse);
  if (result instanceof HttpStatusResponse) {
    expect(result.code).toBe(404);
    expect(result.response).toEqual({ message: "Not found" });
  }
};

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  shared = fixture.ids;
  await testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, shared.userA1));
});

// Reorder checks every view of the matter, including the view count limit.
// Give each case its own matter so earlier cases cannot add to that list.
beforeEach(async () => {
  ids = {
    ...shared,
    wsA1: createSafeId<"workspace">(),
    memberA1wsA1: createSafeId<"workspaceMember">(),
  };
  await testDb.insert(workspaces).values({
    id: ids.wsA1,
    organizationId: ids.orgA,
    clientId: ids.contactA,
    name: "Views",
    reference: ids.wsA1,
    status: "active",
  });
  await testDb.insert(workspaceMembers).values({
    id: ids.memberA1wsA1,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
  });
});

afterEach(async () => {
  if (seededTemplateIds.length > 0) {
    await testDb
      .delete(workspaceViewTemplates)
      .where(inArray(workspaceViewTemplates.id, seededTemplateIds.splice(0)));
  }
  await testDb.delete(workspaces).where(eq(workspaces.id, ids.wsA1));
});

afterAll(async () => {
  await releaseRlsFixture();
});

test("edits of different layout parts by two people both stay", async () => {
  const viewId = createSafeId<"workspaceView">();
  const stored = {
    type: "table",
    version: 1,
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
    columnOrder: [],
    columnPinning: [],
    groupByPropertyId: "_kind",
  } as const satisfies ViewLayout;
  await testDb.insert(workspaceViews).values({
    id: viewId,
    workspaceId: ids.wsA1,
    name: "Shared table",
    layout: stored,
    position: 0,
  });
  type Context = Parameters<typeof updateView.handler>[0];
  const edit = async (layoutChange: Context["body"]["layout"]) =>
    await updateView.handler(
      createTestHandlerContext<Context>({
        ...context(),
        params: { workspaceId: ids.wsA1, viewId },
        body: { layout: layoutChange },
      }),
    );
  const readLayout = async () =>
    (
      await testDb.query.workspaceViews.findFirst({
        where: { id: { eq: viewId } },
      })
    )?.layout;
  const filters = [
    {
      type: "predicate" as const,
      operand: { type: "kind" as const },
      op: "in" as const,
      value: ["document"],
    },
  ];
  const sorts = [{ propertyId: "_name", desc: true }];

  // Neither person read the other's change: each names only their own part.
  expect(await edit({ type: "table", filters })).toEqual({});
  expect(await edit({ type: "table", sorts })).toEqual({});
  expect(await readLayout()).toEqual({ ...stored, filters, sorts });

  expect(await edit({ type: "table", groupByPropertyId: null })).toEqual({});
  const { groupByPropertyId: _cleared, ...ungrouped } = stored;
  expect(await readLayout()).toEqual({ ...ungrouped, filters, sorts });

  expect(await edit({ type: "kanban", sorts: [] })).toMatchObject({
    code: 400,
    response: { message: "Cannot change view type" },
  });
});

test("two simultaneous edits and a conversion retain an unfamiliar group only in storage", async () => {
  const viewId = createSafeId<"workspaceView">();
  const params = { workspaceId: ids.wsA1, viewId };
  const leaf = {
    type: "predicate" as const,
    operand: { type: "kind" as const },
    op: "is_empty" as const,
  };
  const extra = { ...leaf, futureSetting: "later" };
  const group = {
    type: "group" as const,
    combinator: "or" as const,
    children: [leaf, extra],
  };
  await testDb.insert(workspaceViews).values({
    id: viewId,
    workspaceId: ids.wsA1,
    name: "Grouped",
    layout: { ...layout("filesystem"), filters: [group] },
    position: 0,
  });
  type Context = Parameters<typeof updateView.handler>[0];
  const edit = async (change: Context["body"]["layout"]) =>
    await updateView.handler(
      createTestHandlerContext<Context>({
        ...context(),
        params,
        body: { layout: change },
      }),
    );
  const sorts = [{ propertyId: "_name", desc: true }];
  expect(
    await Promise.all([
      edit({ type: "filesystem", filters: [leaf] }),
      edit({ type: "filesystem", sorts }),
    ]),
  ).toEqual([{}, {}]);
  const predicate = {
    ...leaf,
    operand: { type: "builtin" as const, field: "priority" as const },
  };
  expect(
    await edit({
      type: "filesystem",
      filters: Array.from({ length: VIEW_FILTERS_MAX }, () => predicate),
    }),
  ).toMatchObject({ code: 400, response: { code: "validation_error" } });
  const converted = await convertView.handler(
    createTestHandlerContext<Parameters<typeof convertView.handler>[0]>({
      ...context(),
      params,
      body: { targetType: "table" },
    }),
  );
  expect(converted).toMatchObject({
    unknownFilterCount: 1,
    layout: { filters: [leaf], sorts },
  });
  const stored = await testDb.query.workspaceViews.findFirst({
    where: { id: { eq: viewId } },
  });
  if (stored?.layout.type !== "table") {
    throw new Error("Expected the converted view to be stored as a table");
  }
  expect(stored.layout.filters).toEqual([group, leaf]);
  const views = await listViews.handler(
    createTestHandlerContext<Parameters<typeof listViews.handler>[0]>(
      context(),
    ),
  );
  expect(
    Array.isArray(views) && views.find((view) => view.id === viewId),
  ).toMatchObject({ unknownFilterCount: 1, layout: { filters: [leaf] } });
  expect(await edit({ type: "table", filters: [] })).toEqual({});
  const afterClear = await testDb.query.workspaceViews.findFirst({
    where: { id: { eq: viewId } },
  });
  expect(afterClear?.layout.filters).toEqual([group]);
  expect(await edit({ type: "table", filters: [leaf] })).toEqual({});
  expect(
    await updateView.handler(
      createTestHandlerContext<Context>({
        ...context(),
        params,
        body: { removeUnknownFilters: true },
      }),
    ),
  ).toEqual({});
  const removed = await testDb.query.workspaceViews.findFirst({
    where: { id: { eq: viewId } },
  });
  expect(removed?.layout).toEqual({ ...stored.layout, filters: [leaf] });

  expect(
    await edit({
      type: "table",
      filters: Array.from({ length: VIEW_FILTERS_MAX }, () => predicate),
    }),
  ).toEqual({});
});

describe("AVT views follow the current access grant", () => {
  test("denies proposed AVT creation without inserting a view", async () => {
    const id = createSafeId<"workspaceView">();
    const result = await withAccess(
      "unavailable",
      async () =>
        await createView.handler(
          createTestHandlerContext<Parameters<typeof createView.handler>[0]>({
            ...context(),
            body: { id, name: "View", layout: layout("avt") },
          }),
        ),
    );
    expectNotFound(result);
    expect(
      await testDb
        .select({ id: workspaceViews.id })
        .from(workspaceViews)
        .where(eq(workspaceViews.id, id)),
    ).toEqual([]);
  });

  test("denies renaming and converting a persisted AVT view", async () => {
    const viewId = await seed("avt");
    await withAccess("unavailable", async () => {
      expectNotFound(
        await updateView.handler(
          createTestHandlerContext<Parameters<typeof updateView.handler>[0]>({
            ...context(),
            params: { workspaceId: ids.wsA1, viewId },
            body: { name: "Renamed" },
          }),
        ),
      );
      expectNotFound(
        await convertView.handler(
          createTestHandlerContext<Parameters<typeof convertView.handler>[0]>({
            ...context(),
            params: { workspaceId: ids.wsA1, viewId },
            body: { targetType: "filesystem" },
          }),
        ),
      );
    });
    const stored = await testDb.query.workspaceViews.findFirst({
      where: { id: { eq: viewId } },
    });
    expect(stored?.name).toBe("View");
    expect(stored?.layout.type).toBe("avt");
  });

  test("denies converting an ordinary view to AVT", async () => {
    const viewId = await seed("filesystem");
    expectNotFound(
      await withAccess(
        "unavailable",
        async () =>
          await convertView.handler(
            createTestHandlerContext<Parameters<typeof convertView.handler>[0]>(
              {
                ...context(),
                params: { workspaceId: ids.wsA1, viewId },
                body: { targetType: "avt" },
              },
            ),
          ),
      ),
    );
    const stored = await testDb.query.workspaceViews.findFirst({
      where: { id: { eq: viewId } },
    });
    expect(stored?.layout.type).toBe("filesystem");
  });

  test("retains unavailable view identities without layout details", async () => {
    const avtId = await seed("avt");
    const ordinaryId = await seed("filesystem");
    const read = async () =>
      await listViews.handler(
        createTestHandlerContext<Parameters<typeof listViews.handler>[0]>(
          context(),
        ),
      );
    const denied = await withAccess("unavailable", read);
    expect(Array.isArray(denied)).toBe(true);
    if (Array.isArray(denied)) {
      expect(denied.find((view) => view.id === avtId)).toEqual({
        id: avtId,
        eligibility: "unavailable",
      });
      expect(denied.some((view) => view.id === ordinaryId)).toBe(true);
    }
    const granted = await withAccess("available", read);
    expect(Array.isArray(granted)).toBe(true);
    if (Array.isArray(granted)) {
      expect(granted.find((view) => view.id === avtId)).toMatchObject({
        id: avtId,
        name: "View",
        layout: layout("avt"),
      });
    }
  });

  test("allows creating, renaming and converting AVT with a current grant", async () => {
    await withAccess("available", async () => {
      const newViewId = createSafeId<"workspaceView">();
      expect(
        await createView.handler(
          createTestHandlerContext<Parameters<typeof createView.handler>[0]>({
            ...context(),
            body: { id: newViewId, name: "View", layout: layout("avt") },
          }),
        ),
      ).not.toBeInstanceOf(HttpStatusResponse);
      const templateName = createSafeId<"workspaceViewTemplate">();
      const template = await createViewTemplate.handler(
        createTestHandlerContext<
          Parameters<typeof createViewTemplate.handler>[0]
        >({
          ...context(),
          body: { name: templateName, layout: layout("avt") },
        }),
      );
      expect(template).not.toBeInstanceOf(HttpStatusResponse);
      if (!(template instanceof HttpStatusResponse)) {
        seededTemplateIds.push(template.id);
        expect(
          await deleteViewTemplate.handler(
            createTestHandlerContext<
              Parameters<typeof deleteViewTemplate.handler>[0]
            >({
              ...context(),
              params: { workspaceId: ids.wsA1, templateId: template.id },
            }),
          ),
        ).not.toBeInstanceOf(HttpStatusResponse);
      }
      const tableExport = await exportTableView.handler(
        createTestHandlerContext<Parameters<typeof exportTableView.handler>[0]>(
          {
            ...context(),
            params: { workspaceId: ids.wsA1, viewId: newViewId },
            query: { format: "csv" },
          },
        ),
      );
      expect(tableExport).toBeInstanceOf(HttpStatusResponse);
      if (tableExport instanceof HttpStatusResponse) {
        expect(tableExport.code).toBe(400);
      }
      const id = createSafeId<"workspaceView">();
      const created = await createView.handler(
        createTestHandlerContext<Parameters<typeof createView.handler>[0]>({
          ...context(),
          body: { id, name: "View", layout: layout("avt") },
        }),
      );
      expect(created).not.toBeInstanceOf(HttpStatusResponse);
      const renamed = await updateView.handler(
        createTestHandlerContext<Parameters<typeof updateView.handler>[0]>({
          ...context(),
          params: { workspaceId: ids.wsA1, viewId: id },
          body: { name: "Renamed" },
        }),
      );
      expect(renamed).toEqual({});
      const converted = await convertView.handler(
        createTestHandlerContext<Parameters<typeof convertView.handler>[0]>({
          ...context(),
          params: { workspaceId: ids.wsA1, viewId: id },
          body: { targetType: "filesystem" },
        }),
      );
      expect(converted).not.toBeInstanceOf(HttpStatusResponse);
      const stored = await testDb.query.workspaceViews.findFirst({
        where: { id: { eq: id } },
      });
      expect(stored?.name).toBe("Renamed");
      expect(stored?.layout.type).toBe("filesystem");
    });
  });
  test("denies AVT table exports before preparing a file", async () => {
    const viewId = await seed("avt");
    expectNotFound(
      await withAccess(
        "unavailable",
        async () =>
          await exportTableView.handler(
            createTestHandlerContext<
              Parameters<typeof exportTableView.handler>[0]
            >({
              ...context(),
              params: { workspaceId: ids.wsA1, viewId },
              query: { format: "csv" },
            }),
          ),
      ),
    );
  });

  test("projects personal AVT templates according to the current grant", async () => {
    const templateId = createSafeId<"workspaceViewTemplate">();
    seededTemplateIds.push(templateId);
    await testDb.insert(workspaceViewTemplates).values({
      id: templateId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      name: templateId,
      layout: layout("avt"),
    });
    const read = async () =>
      await listViewTemplates.handler(
        createTestHandlerContext<
          Parameters<typeof listViewTemplates.handler>[0]
        >(context()),
      );
    const denied = await withAccess("unavailable", read);
    expect(Array.isArray(denied)).toBe(true);
    if (Array.isArray(denied)) {
      expect(denied.some((template) => template.id === templateId)).toBe(false);
    }
    const granted = await withAccess("available", read);
    expect(Array.isArray(granted)).toBe(true);
    if (Array.isArray(granted)) {
      expect(granted.some((template) => template.id === templateId)).toBe(true);
    }
    expectNotFound(
      await withAccess(
        "unavailable",
        async () =>
          await createViewTemplate.handler(
            createTestHandlerContext<
              Parameters<typeof createViewTemplate.handler>[0]
            >({
              ...context(),
              body: { name: "Template", layout: layout("avt") },
            }),
          ),
      ),
    );
  });
});

test.each(["unavailable", "colleague"] as const)(
  "%s denies AVT controls and retains ordinary discovery",
  async (status) => {
    const viewId = await seed("avt");
    const ordinaryId = await seed("filesystem");
    const templateId = createSafeId<"workspaceViewTemplate">();
    seededTemplateIds.push(templateId);
    await testDb.insert(workspaceViewTemplates).values({
      id: templateId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      name: templateId,
      layout: layout("avt"),
    });
    await withAccess(status, async () => {
      const newId = createSafeId<"workspaceView">();
      expectNotFound(
        await createView.handler(
          createTestHandlerContext<Parameters<typeof createView.handler>[0]>({
            ...context(),
            body: { id: newId, name: "View", layout: layout("avt") },
          }),
        ),
      );
      expectNotFound(
        await updateView.handler(
          createTestHandlerContext<Parameters<typeof updateView.handler>[0]>({
            ...context(),
            params: { workspaceId: ids.wsA1, viewId },
            body: { name: "Renamed" },
          }),
        ),
      );
      expectNotFound(
        await convertView.handler(
          createTestHandlerContext<Parameters<typeof convertView.handler>[0]>({
            ...context(),
            params: { workspaceId: ids.wsA1, viewId },
            body: { targetType: "filesystem" },
          }),
        ),
      );
      expectNotFound(
        await exportTableView.handler(
          createTestHandlerContext<
            Parameters<typeof exportTableView.handler>[0]
          >({
            ...context(),
            params: { workspaceId: ids.wsA1, viewId },
            query: { format: "csv" },
          }),
        ),
      );
      expectNotFound(
        await createViewTemplate.handler(
          createTestHandlerContext<
            Parameters<typeof createViewTemplate.handler>[0]
          >({ ...context(), body: { name: "View", layout: layout("avt") } }),
        ),
      );
      const templates = await listViewTemplates.handler(
        createTestHandlerContext<
          Parameters<typeof listViewTemplates.handler>[0]
        >(context()),
      );
      expect(
        Array.isArray(templates) &&
          templates.some((row) => row.id === templateId),
      ).toBe(false);
      expectNotFound(
        await deleteView.handler(
          createTestHandlerContext<Parameters<typeof deleteView.handler>[0]>({
            ...context(),
            params: { workspaceId: ids.wsA1, viewId },
          }),
        ),
      );
      expectNotFound(
        await reorderViews.handler(
          createTestHandlerContext<Parameters<typeof reorderViews.handler>[0]>({
            ...context(),
            body: {
              expectedOrder: [viewId, ordinaryId].toSorted().join(","),
              viewIds: [viewId, ordinaryId],
            },
          }),
        ),
      );
      expectNotFound(
        await deleteViewTemplate.handler(
          createTestHandlerContext<
            Parameters<typeof deleteViewTemplate.handler>[0]
          >({ ...context(), params: { workspaceId: ids.wsA1, templateId } }),
        ),
      );
      expectNotFound(
        await exportReport.handler(
          createTestHandlerContext<Parameters<typeof exportReport.handler>[0]>({
            ...context(),
            body: {
              viewId,
              mode: "download",
              aiNarrative: false,
              templateRef: { type: "builtin", key: "summary" },
            },
          }),
        ),
      );
      const views = await listViews.handler(
        createTestHandlerContext<Parameters<typeof listViews.handler>[0]>(
          context(),
        ),
      );
      expect(
        Array.isArray(views) && views.find((view) => view.id === viewId),
      ).toEqual({
        id: viewId,
        eligibility: "unavailable",
      });
      expect(
        Array.isArray(views) && views.some((view) => view.id === ordinaryId),
      ).toBe(true);
    });
    expect(
      (
        await testDb.query.workspaceViews.findFirst({
          where: { id: { eq: viewId } },
        })
      )?.layout.type,
    ).toBe("avt");
    expect(
      await testDb.query.workspaceViewTemplates.findFirst({
        where: { id: { eq: templateId } },
      }),
    ).toBeDefined();
  },
);

test("granted AVT targets support rename, conversion and dedicated controls", async () => {
  // Keep another view so this case never deletes the last one.
  const ordinaryId = await seed("filesystem");
  const viewId = await seed("avt");
  await withAccess("available", async () => {
    const renamed = await updateView.handler(
      createTestHandlerContext<Parameters<typeof updateView.handler>[0]>({
        ...context(),
        params: { workspaceId: ids.wsA1, viewId },
        body: { name: "Granted view" },
      }),
    );
    expect(renamed).not.toBeInstanceOf(HttpStatusResponse);
    const converted = await convertView.handler(
      createTestHandlerContext<Parameters<typeof convertView.handler>[0]>({
        ...context(),
        params: { workspaceId: ids.wsA1, viewId },
        body: { targetType: "filesystem" },
      }),
    );
    expect(converted).not.toBeInstanceOf(HttpStatusResponse);
    expect(
      await convertView.handler(
        createTestHandlerContext<Parameters<typeof convertView.handler>[0]>({
          ...context(),
          params: { workspaceId: ids.wsA1, viewId },
          body: { targetType: "avt" },
        }),
      ),
    ).not.toBeInstanceOf(HttpStatusResponse);
    const report = await exportReport.handler(
      createTestHandlerContext<Parameters<typeof exportReport.handler>[0]>({
        ...context(),
        body: {
          viewId,
          mode: "download",
          aiNarrative: false,
          templateRef: { type: "builtin", key: "summary" },
        },
      }),
    );
    expect(report).toBeInstanceOf(HttpStatusResponse);
    if (report instanceof HttpStatusResponse) {
      expect(report.code).toBe(400);
    }
    const viewIds = (
      await testDb
        .select({ id: workspaceViews.id })
        .from(workspaceViews)
        .where(eq(workspaceViews.workspaceId, ids.wsA1))
        .orderBy(workspaceViews.position, workspaceViews.id)
    ).map((row) => row.id);
    expect(viewIds).toEqual([ordinaryId, viewId].toSorted());
    expect(
      await reorderViews.handler(
        createTestHandlerContext<Parameters<typeof reorderViews.handler>[0]>({
          ...context(),
          body: { expectedOrder: viewIds.join(","), viewIds },
        }),
      ),
    ).not.toBeInstanceOf(HttpStatusResponse);
    expect(
      await deleteView.handler(
        createTestHandlerContext<Parameters<typeof deleteView.handler>[0]>({
          ...context(),
          params: { workspaceId: ids.wsA1, viewId },
        }),
      ),
    ).not.toBeInstanceOf(HttpStatusResponse);
  });
});

test.each(["unavailable", "colleague", "available"] as const)(
  "%s navigation selects the first permitted view",
  async (status) => {
    const viewId = await seed("avt");
    const ordinaryId = await seed("filesystem");
    await testDb
      .update(workspaceViews)
      .set({ position: -2 })
      .where(eq(workspaceViews.id, viewId));
    await testDb
      .update(workspaceViews)
      .set({ position: -1 })
      .where(eq(workspaceViews.id, ordinaryId));
    const result = await withAccess(
      status,
      async () =>
        await readNavigation.handler(
          createTestHandlerContext<
            Parameters<typeof readNavigation.handler>[0]
          >({ ...context(), query: {} }),
        ),
    );
    expect(result).not.toBeInstanceOf(HttpStatusResponse);
    if (!(result instanceof HttpStatusResponse)) {
      expect(
        result.items.find((row) => row.id === ids.wsA1)?.defaultViewId,
      ).toBe(status === "available" ? viewId : ordinaryId);
    }
    await testDb
      .update(workspaceViews)
      .set({ position: 0 })
      .where(inArray(workspaceViews.id, [viewId, ordinaryId]));
  },
);

test("deployment availability remains a ceiling for granted AVT controls", async () => {
  const viewId = await seed("avt");
  const ordinaryId = await seed("filesystem");
  const templateId = createSafeId<"workspaceViewTemplate">();
  seededTemplateIds.push(templateId);
  await testDb.insert(workspaceViewTemplates).values({
    id: templateId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    name: templateId,
    layout: layout("avt"),
  });
  await withAccess("available", async () => {
    testState.setConfig("FEATURE_LEGAL_LISTS", false);
    expectNotFound(
      await deleteView.handler(
        createTestHandlerContext<Parameters<typeof deleteView.handler>[0]>({
          ...context(),
          params: { workspaceId: ids.wsA1, viewId },
        }),
      ),
    );
    expectNotFound(
      await reorderViews.handler(
        createTestHandlerContext<Parameters<typeof reorderViews.handler>[0]>({
          ...context(),
          body: {
            expectedOrder: [viewId, ordinaryId].toSorted().join(","),
            viewIds: [viewId, ordinaryId],
          },
        }),
      ),
    );
    expectNotFound(
      await deleteViewTemplate.handler(
        createTestHandlerContext<
          Parameters<typeof deleteViewTemplate.handler>[0]
        >({ ...context(), params: { workspaceId: ids.wsA1, templateId } }),
      ),
    );
    const views = await listViews.handler(
      createTestHandlerContext<Parameters<typeof listViews.handler>[0]>(
        context(),
      ),
    );
    expect(
      Array.isArray(views) && views.find((view) => view.id === viewId),
    ).toEqual({
      id: viewId,
      eligibility: "unavailable",
    });
    expect(
      Array.isArray(views) && views.some((view) => view.id === ordinaryId),
    ).toBe(true);
  });
});
