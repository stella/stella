import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";
import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceProperty, WorkspaceView } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useCalendarCreateTask } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/calendar/calendar-view");
const { KanbanView } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-view");
const { ExistingFileOrganizerDialog } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/existing-file-organizer-dialog");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");
const { getInternalPropertyId } =
  await import("@/components/workspaces/entity-utils");
const messages = (await import("@/i18n/langs/en.json")).default;
const originalFetch = globalThis.fetch;
const clients: InstanceType<typeof QueryClient>[] = [];
const workspaceId = "00000000-0000-4000-8000-000000000001";
const propertyId = "00000000-0000-4000-8000-000000000002";
const entityId = "00000000-0000-4000-8000-000000000003";
const folderId = "00000000-0000-4000-8000-000000000004";
const oldFolderId = "00000000-0000-4000-8000-000000000005";

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  for (const client of clients.splice(0)) {
    client.clear();
  }
});
afterAll(unregisterDomEnvironment);

const createClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(
    aiAvailabilityOptions({ organizationId: "org", userId: "user" }).queryKey,
    aiAvailableResponse(),
  );
  client.setQueryData(roleOptions.queryKey, "member");
  return client;
};
const Providers = ({
  children,
  client,
}: {
  children: ReactNode;
  client: InstanceType<typeof QueryClient>;
}) => (
  <IntlProvider locale="en" messages={messages}>
    <AuthenticatedUserProvider
      user={{
        id: "user",
        activeOrganizationId: "org",
        email: "reviewer@example.test",
        name: "Reviewer",
        image: null,
        preferredName: null,
        timezoneId: "Europe/Prague",
        wordEditShortcut: null,
      }}
    >
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </FormattingProvider>
    </AuthenticatedUserProvider>
  </IntlProvider>
);
const serveRequests = (respond: (request: Request) => Response) => {
  const requests: Request[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return respond(request);
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
};

test("calendar keys its task create for replay and writes the custom date field without a key", async () => {
  const requests = serveRequests(() => Response.json({ entityId }));
  const client = createClient();
  const { result } = renderHook(
    () => useCalendarCreateTask({ workspaceId, datePropertyId: propertyId }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <Providers client={client}>{children}</Providers>
      ),
    },
  );
  await act(async () => {
    await result.current("2026-10-27", "task");
  });
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(
    requests.map((request) => [request.method, new URL(request.url).pathname]),
  ).toEqual([
    ["PUT", `/v1/tasks/${workspaceId}`],
    ["POST", `/v1/fields/${workspaceId}`],
  ]);
  expect(requests.at(0)?.headers.get("Idempotency-Key")).toEqual(
    expect.any(String),
  );
  expect(await requests.at(0)?.json()).toMatchObject({ name: "" });
  expect(requests.at(1)?.headers.get("Idempotency-Key")).toBeNull();
  expect(await requests.at(1)?.json()).toMatchObject({
    entityId,
    propertyId,
    content: { type: "date", value: "2026-10-27" },
  });
});

test("a refused calendar task creates no date field and retries the same submission before opening it", async () => {
  let attempts = 0;
  const requests = serveRequests((request) => {
    if (request.method === "PUT" && ++attempts === 1) {
      return Response.json(
        { message: "Calendar create refused" },
        { status: 400 },
      );
    }
    return Response.json({ entityId });
  });
  const client = createClient();
  const invalidate = spyOn(client, "invalidateQueries");
  const open = spyOn(
    useInspectorTabsStore.getState(),
    "openTask",
  ).mockImplementation(() => undefined);
  const toast = spyOn(stellaToast, "add").mockReturnValue("calendar-refusal");
  const { result } = renderHook(
    () => useCalendarCreateTask({ workspaceId, datePropertyId: propertyId }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <Providers client={client}>{children}</Providers>
      ),
    },
  );
  try {
    await act(async () => {
      await result.current("2026-10-27", "task");
    });
    expect(requests).toHaveLength(1);
    expect(open).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(1);
    await act(async () => {
      await result.current("2026-10-27", "task");
    });
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(
      requests.map((request) => [
        request.method,
        new URL(request.url).pathname,
      ]),
    ).toEqual([
      ["PUT", `/v1/tasks/${workspaceId}`],
      ["PUT", `/v1/tasks/${workspaceId}`],
      ["POST", `/v1/fields/${workspaceId}`],
    ]);
    const firstKey = requests[0]?.headers.get("Idempotency-Key");
    expect(firstKey).toEqual(expect.any(String));
    expect(requests[1]?.headers.get("Idempotency-Key")).toBe(firstKey);
    expect(requests[2]?.headers.get("Idempotency-Key")).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({
      taskId: entityId,
      workspaceId,
      isNew: true,
    });
    expect(invalidate).toHaveBeenCalled();
  } finally {
    toast.mockRestore();
    open.mockRestore();
    invalidate.mockRestore();
  }
});

test("kanban keys its task create for replay and writes the subgroup field without a key", async () => {
  const property = {
    id: toSafeId<"property">(propertyId),
    workspaceId: toSafeId<"workspace">(workspaceId),
    name: "Phase",
    createdAt: "2026-01-01T00:00:00Z",
    status: "fresh",
    kinds: null,
    content: {
      version: 1,
      type: "single-select",
      options: [{ value: "Review", color: "gray" }],
      fallback: null,
    },
    tool: { version: 1, type: "manual-input" },
  } satisfies WorkspaceProperty;
  const view = {
    id: "kanban-view",
    version: 1,
    name: "Tasks",
    position: 0,
    createdAt: "2026-01-01T00:00:00Z",
    layout: {
      version: 1,
      type: "kanban",
      filters: [],
      sorts: [],
      hiddenProperties: [],
      calculations: [],
      groupByPropertyId: getInternalPropertyId("status"),
      subgroupByPropertyId: propertyId,
    },
  } satisfies WorkspaceView;
  const requests = serveRequests((request) =>
    Response.json(
      request.method === "PUT" ? { entityId } : { items: [], nextCursor: null },
    ),
  );
  const client = createClient();
  client.setQueryData(propertiesOptions(workspaceId).queryKey, [property]);
  const rendered = render(
    <Providers client={client}>
      <KanbanView workspaceId={workspaceId} view={view} />
    </Providers>,
  );
  fireEvent.click(await rendered.findByText("Review"));
  const button = await waitFor(() =>
    rendered.getAllByRole("button", { name: messages.tasks.newTask }).at(0),
  );
  expect(button).toBeDefined();
  assert.ok(button);
  fireEvent.click(button);
  const field = rendered.getByRole("textbox", {
    name: messages.tasks.newTask,
  });
  expect(requests.some((request) => request.method === "PUT")).toBe(false);
  fireEvent.change(field, { target: { value: "Call the client" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() =>
    expect(
      requests.some(
        (request) =>
          new URL(request.url).pathname === `/v1/fields/${workspaceId}`,
      ),
    ).toBe(true),
  );
  const created = requests.find((request) => request.method === "PUT");
  expect(created?.headers.get("Idempotency-Key")).toEqual(expect.any(String));
  expect(await created?.json()).toMatchObject({ name: "Call the client" });
  const placed = requests.find(
    (request) => new URL(request.url).pathname === `/v1/fields/${workspaceId}`,
  );
  expect(placed?.headers.get("Idempotency-Key")).toBeNull();
  expect(await placed?.json()).toMatchObject({
    entityId,
    propertyId,
    content: { type: "single-select", value: "Review" },
  });
});

test("the organizer keys its folder create for replay before it moves, renames and deletes", async () => {
  const requests = serveRequests((request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("organize-suggestions")) {
      return Response.json({
        suggestions: [
          {
            entityId,
            folderPath: "Reviewed",
            suggestedName: "reviewed.docx",
            detectedDate: null,
            documentType: "agreement",
          },
        ],
        deleteFolders: [
          { entityId: oldFolderId, folderPath: "Old", reason: "Empty" },
        ],
        coverage: [],
      });
    }
    return Response.json({ entityId: folderId });
  });
  const client = createClient();
  const rendered = render(
    <Providers client={client}>
      <ExistingFileOrganizerDialog
        workspaceId={workspaceId}
        files={[
          {
            entityId,
            originalName: "original.docx",
            parentId: null,
            mimeType:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          },
        ]}
        existingFolders={[
          { entityId: oldFolderId, name: "Old", path: "Old", parentId: null },
        ]}
        open
        onOpenChange={() => undefined}
      />
    </Providers>,
  );
  fireEvent.click(
    await rendered.findByRole("button", {
      name: messages.workspaces.importOrganizer.generateAi,
    }),
  );
  await pressWhenEnabled(() =>
    rendered.getByRole("button", {
      name: messages.workspaces.importOrganizer.apply,
    }),
  );
  await waitFor(() =>
    expect(requests.some((request) => request.method === "DELETE")).toBe(true),
  );
  const writes = requests.filter(
    (request) =>
      !new URL(request.url).pathname.endsWith("organize-suggestions"),
  );
  expect(
    writes.map((request) => [request.method, new URL(request.url).pathname]),
  ).toEqual([
    ["PUT", `/v1/entities/${workspaceId}`],
    ["PATCH", `/v1/entities/${workspaceId}/move`],
    ["PATCH", `/v1/entities/${workspaceId}/rename`],
    ["DELETE", `/v1/entities/${workspaceId}`],
  ]);
  expect(
    writes.map((request) => request.headers.get("Idempotency-Key")),
  ).toEqual([expect.any(String), null, null, null]);
  expect(await writes.at(1)?.json()).toMatchObject({
    entityId,
    parentId: folderId,
  });
  expect(await writes.at(2)?.json()).toMatchObject({
    entityId,
    name: "reviewed.docx",
  });
  expect(await writes.at(3)?.json()).toEqual({
    entityIds: [oldFolderId],
    mode: "only_if_empty",
  });
});
