import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
afterAll(async () => {
  await unregisterDomEnvironment();
});

const { QueryClient, partialMatchKey } = await import("@tanstack/react-query");
const { documentReviewCachedPartiesOptions, documentReviewRunsOptions } =
  await import("@/components/ai-suggestions/document-review-queries");
const { forgetDocxDocuments, writeDocxDocument } =
  await import("@/components/docx/docx-document-cache");
const { fileChatThreadOptions } = await import("@/features/chat/queries");
const { fileOptions } = await import("@/lib/files/queries");
const { mcpConnectorsOptions } = await import("@/lib/knowledge/queries");
const { roleOptions } = await import("@/lib/auth-queries");
const { timeEntriesKeys } =
  await import("@/lib/workspaces/queries/time-entries");
const { viewsOptions } = await import("@/lib/workspaces/queries/views");
const { overviewOptions } = await import("@/lib/workspaces/queries");
const { entityVersionsOptions } =
  await import("@/lib/workspaces/queries/entity-versions");
const { Route: documentRoute } = await import("./$viewId.document");
const { Route: viewRoute } = await import("./$viewId.route");
const { Route: workspaceRoute } = await import("./route");

const invokeRouteHook = (
  hook: unknown,
  args: Record<string, unknown>,
): unknown => {
  if (typeof hook !== "function") {
    throw new TypeError("Expected a callable route hook");
  }
  return Reflect.apply(hook, undefined, [args]);
};

const workspaceId = "00000000-0000-4000-8000-000000000001";
const organizationId = "org-a";
const userId = "user-a";
const target = { workspaceId, entityId: "entity-a", fileFieldId: "field-a" };
const params = { workspaceId, viewId: "view-a" };
const user = { activeOrganizationId: organizationId, id: userId };

for (const pane of [undefined, "margin", "review"]) {
  test(`DOCX open with ${pane ?? "default"} pane starts only visible queries`, async () => {
    const queryClient = new QueryClient();
    const query = spyOn(queryClient, "query").mockResolvedValue({
      fields: [
        {
          id: target.fileFieldId,
          content: { type: "file", mimeType: DOCX_MIME_TYPE },
        },
      ],
    });
    try {
      await invokeRouteHook(documentRoute.options.loader, {
        context: { queryClient, user },
        params,
        deps: invokeRouteHook(documentRoute.options.loaderDeps, {
          search: { entity: target.entityId, field: target.fileFieldId, pane },
        }),
      });
      const keys = query.mock.calls.map(([options]) => options.queryKey);
      expect(keys).toContainEqual(entityVersionsOptions(target).queryKey);
      expect(keys).toContainEqual(
        fileOptions({
          workspaceId,
          fieldId: target.fileFieldId,
          purpose: "native-display",
        }).queryKey,
      );
      expect(keys).toContainEqual(
        fileChatThreadOptions({
          activeOrganizationId: organizationId,
          key: {
            entityId: target.entityId,
            fieldId: target.fileFieldId,
            userId,
            workspaceId,
          },
          hasDocxEditSurface: true,
        }).queryKey,
      );
      expect(keys).not.toContainEqual(
        mcpConnectorsOptions(organizationId).queryKey,
      );
      for (const key of [
        documentReviewCachedPartiesOptions(target).queryKey,
        documentReviewRunsOptions(target).queryKey,
      ]) {
        if (pane === undefined) {
          expect(keys).not.toContainEqual(key);
        } else {
          expect(keys).toContainEqual(key);
        }
      }
    } finally {
      query.mockRestore();
      queryClient.clear();
    }
  });
}

test("DOCX link preload skips audited native-display delivery", async () => {
  const queryClient = new QueryClient();
  const query = spyOn(queryClient, "query").mockResolvedValue({
    fields: [
      {
        id: target.fileFieldId,
        content: { type: "file", mimeType: DOCX_MIME_TYPE },
      },
    ],
  });
  try {
    await invokeRouteHook(documentRoute.options.loader, {
      cause: "preload",
      context: { queryClient, user },
      params,
      deps: invokeRouteHook(documentRoute.options.loaderDeps, {
        search: { entity: target.entityId, field: target.fileFieldId },
      }),
    });
    const keys = query.mock.calls.map(([options]) => options.queryKey);
    expect(keys).not.toContainEqual(
      fileOptions({
        workspaceId,
        fieldId: target.fileFieldId,
        purpose: "native-display",
      }).queryKey,
    );
  } finally {
    query.mockRestore();
    queryClient.clear();
  }
});

test("DOCX reopen seeds cached bytes and timestamp onto native-display prefetch", async () => {
  const queryClient = new QueryClient();
  const cachedValue = {
    fileId: "file-a",
    fileName: "contract.docx",
    mimeType: DOCX_MIME_TYPE,
    originalMimeType: DOCX_MIME_TYPE,
    buffer: new ArrayBuffer(8),
  };
  const cachedAt = 1_700_000_000_000;
  writeDocxDocument(
    { workspaceId, fileFieldId: target.fileFieldId },
    { dataUpdatedAt: cachedAt, value: cachedValue },
  );
  const query = spyOn(queryClient, "query").mockResolvedValue({
    fields: [
      {
        id: target.fileFieldId,
        content: { type: "file", mimeType: DOCX_MIME_TYPE },
      },
    ],
  });
  try {
    await invokeRouteHook(documentRoute.options.loader, {
      cause: "enter",
      context: { queryClient, user },
      params,
      deps: invokeRouteHook(documentRoute.options.loaderDeps, {
        search: { entity: target.entityId, field: target.fileFieldId },
      }),
    });
    const nativeDisplayKey = fileOptions({
      workspaceId,
      fieldId: target.fileFieldId,
      purpose: "native-display",
    }).queryKey;
    expect(queryClient.getQueryData(nativeDisplayKey)).toBe(cachedValue);
    expect(queryClient.getQueryState(nativeDisplayKey)?.dataUpdatedAt).toBe(
      cachedAt,
    );
  } finally {
    forgetDocxDocuments([{ workspaceId, fileFieldId: target.fileFieldId }]);
    query.mockRestore();
    queryClient.clear();
  }
});

for (const documentOpen of [true, false]) {
  test(`workspace overview warmup with document open = ${String(documentOpen)}`, async () => {
    const queryClient = new QueryClient();
    const viewParams = {
      workspaceId,
      viewId: "00000000-0000-4000-8000-000000000002",
    };
    const views = viewsOptions(workspaceId).queryKey;
    const query = spyOn(queryClient, "query").mockResolvedValue({
      status: "active",
      features: { timeBilling: true },
    });
    try {
      const documentMatch = {
        routeId: "/_protected/workspaces/$workspaceId/$viewId/document",
        params: viewParams,
        search: { entity: target.entityId, field: target.fileFieldId },
      };
      const layout = invokeRouteHook(workspaceRoute.options.beforeLoad, {
        matches: documentOpen ? [documentMatch] : [],
      });
      const layoutContext =
        typeof layout === "object" && layout !== null ? layout : {};
      const args = {
        context: { queryClient, user, ...layoutContext },
        params: viewParams,
      };
      await invokeRouteHook(workspaceRoute.options.loader, args);
      query.mockResolvedValueOnce([
        { id: viewParams.viewId, layout: { type: "overview" } },
      ]);
      if (!documentOpen) {
        query.mockResolvedValueOnce("owner");
      }
      await invokeRouteHook(viewRoute.options.loader, args);
      const keys = query.mock.calls.map(([options]) => options.queryKey);
      const key = overviewOptions({ workspaceId, organizationId }).queryKey;
      expect(keys).toContainEqual(views);
      expect(
        keys.some((read) => partialMatchKey(read, roleOptions.queryKey)),
      ).toBe(!documentOpen);
      expect(
        keys.some((read) =>
          partialMatchKey(read, timeEntriesKeys.all(workspaceId)),
        ),
      ).toBe(!documentOpen);
      if (documentOpen) {
        expect(keys).not.toContainEqual(key);
      } else {
        expect(keys).toContainEqual(key);
      }
    } finally {
      query.mockRestore();
      queryClient.clear();
    }
  });
}
