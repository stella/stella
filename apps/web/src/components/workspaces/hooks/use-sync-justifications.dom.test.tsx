import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, spyOn, test } from "bun:test";

import {
  RESOURCE_TYPE,
  resourceSetUpdatedRealtimeEvent,
} from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { getWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { selectJustificationByFieldId, useWorkspaceStore } =
  await import("@/lib/workspaces/store");
const { useSyncJustifications } = await import("./use-sync-justifications");

afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "019a0000-0000-7000-8000-000000000001";
const DOCUMENT_ID = "019a0000-0000-7000-8000-000000000002";
const CURRENT_FIELD_ID = "019a0000-0000-7000-8000-000000000003";
const RESTORED_FIELD_ID = "019a0000-0000-7000-8000-000000000004";

test("the explanations of a restored version are there without opening the document again", async () => {
  let fieldId = CURRENT_FIELD_ID;
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        Response.json([
          {
            id: `justification-${fieldId}`,
            fieldId,
            content: { version: 1, blocks: [] },
            boundingBoxes: null,
            fileFieldIds: [],
          },
        ]),
      { preconnect: () => undefined },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const hook = renderHook(
    () => {
      useSyncJustifications({
        workspaceId: WORKSPACE_ID,
        entityIds: [DOCUMENT_ID],
      });
      const justifications = useWorkspaceStore((state) => state.justifications);
      return (id: string) =>
        selectJustificationByFieldId(justifications, id) !== undefined;
    },
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  try {
    await waitFor(() =>
      expect(hook.result.current(CURRENT_FIELD_ID)).toBe(true),
    );
    // Restoring a version copies its fields, so each has a new id.
    fieldId = RESTORED_FIELD_ID;
    await act(async () => {
      applyWorkspaceRealtimeQueryActions(
        client,
        getWorkspaceRealtimeQueryActions(
          resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.ENTITY),
          { workspaceId: WORKSPACE_ID, queryClient: client },
        ),
      );
    });
    await waitFor(() =>
      expect(hook.result.current(RESTORED_FIELD_ID)).toBe(true),
    );
  } finally {
    hook.unmount();
    client.clear();
    useWorkspaceStore.getState().clearJustifications();
    transport.mockRestore();
  }
});
