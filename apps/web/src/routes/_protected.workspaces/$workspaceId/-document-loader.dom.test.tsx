import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
afterAll(async () => {
  await unregisterDomEnvironment();
});

const { QueryClient } = await import("@tanstack/react-query");
const { documentReviewPartiesOptions, documentReviewRunsOptions } =
  await import("@/components/ai-suggestions/document-review-queries");
const { mcpConnectorsOptions } = await import("@/lib/knowledge/queries");
const { overviewOptions } = await import("@/lib/workspaces/queries");
const { entityVersionsOptions } =
  await import("@/lib/workspaces/queries/entity-versions");
const { Route: documentRoute } = await import("./$viewId.document");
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
const target = { workspaceId, entityId: "entity-a", fileFieldId: "field-a" };
const params = { workspaceId, viewId: "view-a" };
const user = { activeOrganizationId: organizationId };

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
      expect(keys).not.toContainEqual(
        mcpConnectorsOptions(organizationId).queryKey,
      );
      for (const key of [
        documentReviewPartiesOptions(target, "cached").queryKey,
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

for (const documentOpen of [true, false]) {
  test(`workspace overview warmup with document open = ${String(documentOpen)}`, async () => {
    const queryClient = new QueryClient();
    const query = spyOn(queryClient, "query").mockResolvedValue({
      status: "active",
    });
    try {
      const documentMatch = {
        routeId: "/_protected/workspaces/$workspaceId/$viewId/document",
        params,
        search: { entity: target.entityId, field: target.fileFieldId },
      };
      const layout = invokeRouteHook(workspaceRoute.options.beforeLoad, {
        matches: documentOpen ? [documentMatch] : [],
      });
      const layoutContext =
        typeof layout === "object" && layout !== null ? layout : {};
      await invokeRouteHook(workspaceRoute.options.loader, {
        context: { queryClient, user, ...layoutContext },
        params,
      });
      const keys = query.mock.calls.map(([options]) => options.queryKey);
      const key = overviewOptions({ workspaceId, organizationId }).queryKey;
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
