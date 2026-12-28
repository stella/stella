import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { InferDataFromTag } from "@tanstack/react-query";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  type Mock,
  mock,
  spyOn,
  test,
} from "bun:test";

import {
  RESOURCE_TYPE,
  resourceSetUpdatedRealtimeEvent,
} from "@stll/api-contract";
import { LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH } from "@stll/api-contract/limits";
import type { OrganizationRoleName } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import arabic from "@/i18n/langs/ar.json";
import czech from "@/i18n/langs/cs.json";
import english from "@/i18n/langs/en.json";
import slovak from "@/i18n/langs/sk.json";
import type { OrganizationSettings } from "@/queries/organization-settings";

GlobalRegistrator.register({ url: "http://localhost:3000" });
let respondRequest: (request: Request) => Promise<Response> = async () => {
  throw new TypeError("Unexpected source request");
};
let fetchBoundary: Mock<typeof globalThis.fetch>;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { roleOptions } = await import("@/lib/auth-queries");
const { workspaceFilesOptions } =
  await import("@/lib/workspaces/queries/entities");
const { legalListKeys, legalListSourcesOptions } =
  await import("@/lib/workspaces/queries/legal-lists");
const { getWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { ListSourceAction } = await import("./list-source-action");
const { ListItemSources } =
  await import("@/components/workspaces/list-item-sources");
const { DOCX_MIME_TYPE, PDF_MIME_TYPE } =
  await import("@stll/api-contract/mime-types");
const principal = { organizationId: "org-fixture", userId: "user-fixture" };
const workspaceId = "019a0000-0000-7000-8000-000000000001";
const otherWorkspaceId = "019a0000-0000-7000-8000-000000000099";
const listId = "019a0000-0000-7000-8000-000000000002";
const itemEntityId = "019a0000-0000-7000-8000-000000000003";
const documentId = "019a0000-0000-7000-8000-000000000004";
const versionId = "019a0000-0000-7000-8000-000000000005";
const sourceId = "019a0000-0000-7000-8000-000000000006";
const files = [
  {
    entityId: documentId,
    fieldId: "019a0000-0000-7000-8000-000000000007",
    name: "Signed agreement",
    fileName: "agreement.pdf",
    parentId: null,
    mimeType: PDF_MIME_TYPE,
    sizeBytes: 240_000,
    uploadedAt: "2026-03-01T09:00:00.000Z",
  },
  {
    entityId: "019a0000-0000-7000-8000-000000000008",
    fieldId: "019a0000-0000-7000-8000-000000000009",
    name: "Čapek statement",
    fileName: "statement.docx",
    parentId: null,
    mimeType: DOCX_MIME_TYPE,
    sizeBytes: 36_000,
    uploadedAt: "2026-03-01T09:00:00.000Z",
  },
];
const utcTimeZone =
  parseTimeZoneId("UTC") ?? panic("UTC fixture must be a supported time zone");
const settings = {
  aiInstructions: "",
  aiInstructionsMaxLength: 3000,
  declaredFeatureIds: ["legal-lists", "list-verification"],
  deploymentFeatures: { legalLists: true, invoiceLinks: true },
  capabilities: {},
  documentProcessingMode: "off",
  matterNumberPattern: "{year}/{number}",
  documentNamePattern: null,
  matterNumberPadding: 3,
  matterNumberingEnabled: false,
  protectAiActivity: false,
  notificationDetailsHidden: false,
  citationStyle: null,
  myCitationStyle: null,
  practiceJurisdictions: [],
  promptCachingEnabled: true,
  managedAIResidency: "eu",
  memoryExtractionEnabled: false,
  localRunMaxApprovalMode: "full_auto",
  localRunNetwork: { mode: "open" },
  desktopAIActions: "preferred",
  timeMinimumUnitMinutes: 1,
  timeEditWindowDays: 30,
  timeLockedThroughMonth: null,
  timeNarrativeRequired: false,
  timeZone: utcTimeZone,
  primaryJurisdictionTimeZone: utcTimeZone,
  timeZoneSource: "organization",
} satisfies OrganizationSettings;

const clients: InstanceType<typeof QueryClient>[] = [];
const spies: { mockRestore: () => void }[] = [];
const requests: Request[] = [];
/** The item-source create body; the assertions read these fields as-is. */
type SourceRequestBody = {
  sourceEntityId: unknown;
  sourceEntityVersionId: unknown;
  locator: unknown;
  quote: unknown;
};
type MountActionOptions = {
  locale?: string;
  messages?: typeof english;
  granted?: boolean;
  role?: OrganizationRoleName;
  showSources?: boolean;
  matterFiles?: typeof files;
};
type ListSourcesData = InferDataFromTag<
  unknown,
  ReturnType<typeof legalListSourcesOptions>["queryKey"]
>;
const emptySources = {
  items: [],
  nextCursor: null,
  limit: 200,
} satisfies ListSourcesData;
const mountAction = async ({
  locale = "en",
  messages = english,
  granted = true,
  role = "owner",
  showSources = false,
  matterFiles = files,
}: MountActionOptions = {}) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(organizationSettingsOptions(principal).queryKey, {
    ...settings,
    capabilities: granted
      ? {
          "legal-lists": { status: "enabled" },
          "list-verification": { status: "enabled" },
        }
      : {},
  });
  client.setQueryData(roleOptions.queryKey, role);
  client.setQueryData(workspaceFilesOptions(workspaceId).queryKey, matterFiles);
  client.setQueryData(
    legalListSourcesOptions({
      workspaceId,
      listId,
      itemEntityId,
      viewer: principal,
    }).queryKey,
    emptySources,
  );
  client.setQueryData(legalListKeys.items(workspaceId, listId), { pages: [] });
  client.setQueryData(
    legalListKeys.activity(workspaceId, listId, itemEntityId),
    { items: [] },
  );
  const invalidation = spyOn(client, "invalidateQueries");
  spies.push(invalidation);
  const created: string[] = [];
  const root = createRootRoute({
    component: () => (
      <>
        <ListSourceAction
          workspaceId={workspaceId}
          listId={listId}
          itemEntityId={itemEntityId}
          onCreated={() => {
            created.push(itemEntityId);
          }}
        />
        {showSources && (
          <ListItemSources
            workspaceId={workspaceId}
            listId={listId}
            itemEntityId={itemEntityId}
          />
        )}
      </>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const view = render(
    <IntlProvider locale={locale} messages={messages} timeZone="UTC">
      <FormattingProvider locale={locale} timeZone="UTC">
        <QueryClientProvider client={client}>
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: principal.organizationId,
              id: principal.userId,
              email: "member@example.test",
              image: null,
              name: "Fixture member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <RouterProvider router={router} />
          </AuthenticatedUserProvider>
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  return { view, client, invalidation, created, messages };
};
const answer = (status = 200) => {
  let stored: Record<string, unknown> | undefined;
  respondRequest = async (request) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/auth/")) {
      return Response.json(null);
    }
    requests.push(request);
    if (
      request.method === "GET" &&
      path.startsWith(`/v1/entities/${workspaceId}/entity/`)
    ) {
      const entityId = path.split("/").at(-1);
      return Response.json({
        entityId,
        kind: "document",
        name: "Signed agreement",
        currentVersionId: versionId,
        currentVersionCreatedAt: "2026-10-01T12:00:00Z",
        currentVersionReference: null,
        fields: [],
      });
    }
    if (
      request.method === "POST" &&
      path === `/v1/lists/${workspaceId}/item-sources`
    ) {
      const body: SourceRequestBody = await request.clone().json();
      if (status !== 200) {
        return Response.json({ message: "Not found" }, { status });
      }
      stored = {
        id: sourceId,
        sourceEntityId: body.sourceEntityId,
        sourceEntityVersionId: body.sourceEntityVersionId,
        locator: body.locator,
        quote: body.quote,
        verificationStatus: "unverified",
        verifiedBy: null,
        verifiedAt: null,
        createdAt: "2026-10-01T12:00:00Z",
      };
      return Response.json({ id: sourceId });
    }
    if (request.method === "GET" && path.endsWith("/sources")) {
      return Response.json({
        items: stored === undefined ? [] : [stored],
        nextCursor: null,
      });
    }
    throw new TypeError(`Unexpected source request: ${request.method} ${path}`);
  };
};
const openForm = async (mounted: Awaited<ReturnType<typeof mountAction>>) => {
  fireEvent.click(
    await mounted.view.findByRole("button", {
      name: mounted.messages.lists.sources.add,
    }),
  );
};
/** One document is a single choice: type its name and pick the match. */
const pickDocument = async (
  mounted: Awaited<ReturnType<typeof mountAction>>,
  query: string,
  name: string,
) => {
  await typeInPicker(mounted, query);
  fireEvent.click(await mounted.view.findByRole("option", { name }));
};
const typeInPicker = async (
  mounted: Awaited<ReturnType<typeof mountAction>>,
  value: string,
) => {
  const input = mounted.view.getByRole("combobox", {
    name: mounted.messages.common.document,
  });
  await act(async () => {
    input.focus();
    fireEvent.input(input, { target: { value }, inputType: "insertText" });
  });
};
const save = async (mounted: Awaited<ReturnType<typeof mountAction>>) => {
  await act(async () => {
    fireEvent.click(
      mounted.view.getByRole("button", { name: mounted.messages.common.save }),
    );
  });
};
beforeEach(() => {
  fetchBoundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname.startsWith("/api/auth/")) {
          return Response.json(null);
        }
        return await respondRequest(request);
      },
      { preconnect: () => undefined },
    ),
  );
});

afterEach(() => {
  mock.restore();
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
  requests.length = 0;
});
afterAll(async () => {
  fetchBoundary.mockRestore();
  await unregisterDomEnvironment();
});
for (const { locale, messages } of [
  { locale: "en", messages: english },
  { locale: "cs", messages: czech },
  { locale: "sk", messages: slovak },
  { locale: "ar", messages: arabic },
]) {
  test(`${locale}: attach a PDF page and quote, refresh sources and the fact, and show the new source`, async () => {
    answer();
    const mounted = await mountAction({ locale, messages, showSources: true });
    const sourcesKey = legalListSourcesOptions({
      workspaceId,
      listId,
      itemEntityId,
      viewer: principal,
    }).queryKey;
    const otherSourcesKey = legalListSourcesOptions({
      workspaceId: otherWorkspaceId,
      listId,
      itemEntityId,
      viewer: principal,
    }).queryKey;
    const otherItemsKey = legalListKeys.items(otherWorkspaceId, listId);
    mounted.client.setQueryData(otherSourcesKey, emptySources);
    mounted.client.setQueryData(otherItemsKey, { pages: [] });
    expect(mounted.client.getQueryData(sourcesKey)).toEqual(emptySources);
    await openForm(mounted);
    await pickDocument(mounted, "Signed", "Signed agreement");
    fireEvent.change(mounted.view.getByLabelText(messages.lists.sources.page), {
      target: { value: "12" },
    });
    fireEvent.change(
      mounted.view.getByLabelText(messages.lists.sources.quote),
      { target: { value: "Payment falls due on delivery." } },
    );
    await save(mounted);
    await waitFor(() => expect(mounted.created).toEqual([itemEntityId]));
    const post = requests.find((request) => request.method === "POST");
    expect(post?.headers.get("Idempotency-Key")).toBeTruthy();
    expect(await post?.json()).toEqual({
      listId,
      itemEntityId,
      sourceEntityId: documentId,
      sourceEntityVersionId: versionId,
      locator: { type: "pdf-page", pageNumber: 12 },
      quote: "Payment falls due on delivery.",
    });
    expect(
      await mounted.view.findByText("Payment falls due on delivery."),
    ).toBeTruthy();
    expect(mounted.view.queryByText(messages.common.empty)).toBeNull();
    expect(mounted.client.getQueryData(sourcesKey)).toMatchObject({
      items: [
        {
          id: sourceId,
          sourceEntityId: documentId,
          sourceEntityVersionId: versionId,
          locator: { type: "pdf-page", pageNumber: 12 },
          quote: "Payment falls due on delivery.",
        },
      ],
    });
    expect(mounted.client.getQueryState(sourcesKey)?.isInvalidated).toBe(false);
    expect(mounted.client.getQueryData(otherSourcesKey)).toEqual(emptySources);
    expect(mounted.client.getQueryState(otherSourcesKey)?.isInvalidated).toBe(
      false,
    );
    expect(mounted.client.getQueryState(otherItemsKey)?.isInvalidated).toBe(
      false,
    );
    expect(
      mounted.client.getQueryState(workspaceFilesOptions(workspaceId).queryKey)
        ?.isInvalidated,
    ).toBe(false);
    expect(
      mounted.client.getQueryState(legalListKeys.items(workspaceId, listId))
        ?.isInvalidated,
    ).toBe(true);
    expect(
      mounted.client.getQueryState(
        legalListKeys.activity(workspaceId, listId, itemEntityId),
      )?.isInvalidated,
    ).toBe(true);
    expect(
      mounted.view.queryByLabelText(messages.lists.sources.quote),
    ).toBeNull();
  });
}
for (const value of ["0", "-1", "1.5", "9007199254740992"]) {
  test(`a page reference of ${value} reports validation and sends no request`, async () => {
    answer();
    const mounted = await mountAction();
    await openForm(mounted);
    await pickDocument(mounted, "Signed", "Signed agreement");
    fireEvent.change(mounted.view.getByLabelText(english.lists.sources.page), {
      target: { value },
    });
    await save(mounted);
    expect((await mounted.view.findByRole("alert")).textContent).toBe(
      english.lists.sources.invalidPage,
    );
    expect(requests).toHaveLength(0);
  });
}
test("zero sources show an explicit empty message after a successful query", async () => {
  answer();
  const mounted = await mountAction({ showSources: true });
  expect(
    mounted.client.getQueryState(
      legalListSourcesOptions({
        workspaceId,
        listId,
        itemEntityId,
        viewer: principal,
      }).queryKey,
    )?.status,
  ).toBe("success");
  expect(mounted.view.getByText(english.common.empty)).toBeTruthy();
  expect(mounted.view.queryByRole("article")).toBeNull();
});
test("an open sources list drops a document deleted elsewhere in the matter", async () => {
  answer();
  const mounted = await mountAction({ showSources: true });
  await openForm(mounted);
  await pickDocument(mounted, "Signed", "Signed agreement");
  await save(mounted);
  expect(await mounted.view.findByRole("article")).toBeTruthy();

  // Deleting the document removes the sources that point at it.
  answer();
  await act(async () => {
    for (const resource of [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.USER_FILE]) {
      applyWorkspaceRealtimeQueryActions(
        mounted.client,
        getWorkspaceRealtimeQueryActions(
          resourceSetUpdatedRealtimeEvent(resource),
          { workspaceId, queryClient: mounted.client },
        ),
      );
    }
  });
  await waitFor(() =>
    expect(mounted.view.queryByRole("article") === null).toBe(true),
  );
});
test("zero matter files keep the document picker and no-results message visible", async () => {
  answer();
  const mounted = await mountAction({ matterFiles: [] });
  await openForm(mounted);
  await typeInPicker(mounted, "agreement");
  expect(await mounted.view.findByText(english.common.noResults)).toBeTruthy();
  expect(mounted.view.queryByRole("checkbox")).toBeNull();
});
test("a document is required and the quote limit rejects excess input", async () => {
  answer();
  const mounted = await mountAction();
  await openForm(mounted);
  await save(mounted);
  expect((await mounted.view.findByRole("alert")).textContent).toBe(
    english.lists.sources.documentRequired,
  );
  await pickDocument(mounted, "Signed", "Signed agreement");
  fireEvent.change(mounted.view.getByLabelText(english.lists.sources.quote), {
    target: { value: "x".repeat(LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH + 1) },
  });
  await save(mounted);
  expect((await mounted.view.findByRole("alert")).textContent).toBe(
    english.lists.sources.quoteTooLong.replace("{limit}", () =>
      // English digit grouping, as the form renders it in this locale.
      String(LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH).replace(
        /\B(?=(?:\d{3})+$)/gu,
        ",",
      ),
    ),
  );
  expect(requests).toHaveLength(0);
});
test("correcting a page validation error allows saving without reopening the form", async () => {
  answer();
  const mounted = await mountAction();
  await openForm(mounted);
  await pickDocument(mounted, "Signed", "Signed agreement");
  fireEvent.change(mounted.view.getByLabelText(english.lists.sources.page), {
    target: { value: "0" },
  });
  await save(mounted);
  expect(await mounted.view.findByRole("alert")).toBeTruthy();
  fireEvent.change(mounted.view.getByLabelText(english.lists.sources.page), {
    target: { value: "1" },
  });
  await save(mounted);
  await waitFor(() => expect(mounted.created).toHaveLength(1));
  const body: SourceRequestBody = await requests
    .find((request) => request.method === "POST")
    ?.json();
  expect(body.locator).toEqual({ type: "pdf-page", pageNumber: 1 });
});
test("choosing DOCX replaces PDF, clears its page, and accepts a quote at the limit", async () => {
  answer();
  const mounted = await mountAction();
  await openForm(mounted);
  await pickDocument(mounted, "Signed", "Signed agreement");
  fireEvent.change(mounted.view.getByLabelText(english.lists.sources.page), {
    target: { value: "12" },
  });
  await pickDocument(mounted, "capek", "Čapek statement");
  expect(mounted.view.queryByLabelText(english.lists.sources.page)).toBeNull();
  fireEvent.change(mounted.view.getByLabelText(english.lists.sources.quote), {
    target: { value: "x".repeat(LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH) },
  });
  await save(mounted);
  await waitFor(() => expect(mounted.created).toHaveLength(1));
  const body: SourceRequestBody = await requests
    .find((request) => request.method === "POST")
    ?.json();
  expect(body.locator).toEqual({ type: "document" });
  expect(body.sourceEntityId).toBe(files.at(1)?.entityId);
  expect(body.quote).toHaveLength(LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH);
});
test("an optional page and quote can both be omitted", async () => {
  answer();
  const mounted = await mountAction();
  await openForm(mounted);
  await pickDocument(mounted, "Signed", "Signed agreement");
  await save(mounted);
  await waitFor(() => expect(mounted.created).toHaveLength(1));
  const body: SourceRequestBody = await requests
    .find((request) => request.method === "POST")
    ?.json();
  expect(body.locator).toEqual({ type: "document" });
  expect(body.quote).toBeNull();
});
test("a server refusal preserves the draft, reports an error, and leaves sources unchanged", async () => {
  answer(404);
  const toast = spyOn(stellaToast, "add").mockReturnValue("source-toast");
  spies.push(toast);
  const mounted = await mountAction();
  await openForm(mounted);
  await pickDocument(mounted, "Signed", "Signed agreement");
  fireEvent.change(mounted.view.getByLabelText(english.lists.sources.quote), {
    target: { value: "Keep this quote" },
  });
  await save(mounted);
  await waitFor(() => expect(toast).toHaveBeenCalled());
  expect(
    mounted.view
      .getByLabelText(english.lists.sources.quote)
      .getAttribute("aria-invalid"),
  ).not.toBe("true");
  expect(
    mounted.view.getByLabelText(english.lists.sources.quote).textContent,
  ).toBe("Keep this quote");
  expect(mounted.invalidation).not.toHaveBeenCalled();
  expect(mounted.created).toHaveLength(0);
});
test("overlapping source form submissions prepare and create the selected version once", async () => {
  answer();
  const respond = respondRequest;
  const release = Promise.withResolvers<undefined>();
  const reading = Promise.withResolvers<undefined>();
  respondRequest = async (request) => {
    const response = await respond(request);
    if (
      request.method === "GET" &&
      new URL(request.url).pathname.includes("/entity/")
    ) {
      reading.resolve(undefined);
      await release.promise;
    }
    return response;
  };
  const mounted = await mountAction();
  await openForm(mounted);
  await pickDocument(mounted, "Signed", "Signed agreement");
  const button = mounted.view.getByRole("button", {
    name: english.common.save,
  });
  const form = button.closest("form") ?? panic("Source form is required");
  await act(async () => {
    fireEvent.submit(form);
    fireEvent.submit(form);
  });
  await reading.promise;
  await act(async () => {
    fireEvent.submit(form);
    release.resolve(undefined);
  });
  await waitFor(() => expect(mounted.created).toEqual([itemEntityId]));
  expect(requests.filter((request) => request.method === "GET")).toHaveLength(
    1,
  );
  const posts = requests.filter((request) => request.method === "POST");
  expect(posts).toHaveLength(1);
  const post = posts.at(0) ?? panic("Source request is required");
  expect(post.headers.get("Idempotency-Key")).toBeTruthy();
  expect(await post.json()).toMatchObject({ sourceEntityVersionId: versionId });
});

test("a refused document preparation can be retried without changing the draft", async () => {
  answer();
  const respond = respondRequest;
  let reads = 0;
  respondRequest = async (request) => {
    const response = await respond(request);
    if (
      request.method === "GET" &&
      new URL(request.url).pathname.includes("/entity/")
    ) {
      reads += 1;
      if (reads === 1) {
        return Response.json({ message: "Forbidden" }, { status: 403 });
      }
    }
    return response;
  };
  const toast = spyOn(stellaToast, "add").mockReturnValue("source-toast");
  spies.push(toast);
  const mounted = await mountAction();
  await openForm(mounted);
  await pickDocument(mounted, "Signed", "Signed agreement");
  await save(mounted);
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(requests.filter((request) => request.method === "POST")).toHaveLength(
    0,
  );
  await save(mounted);
  await waitFor(() => expect(mounted.created).toHaveLength(1));
  expect(reads).toBe(2);
  expect(requests.filter((request) => request.method === "POST")).toHaveLength(
    1,
  );
});
test("ambiguous source retries retain each intent's key and document version", async () => {
  answer();
  const respond = respondRequest;
  const nextVersionId = "019a0000-0000-7000-8000-000000000010";
  let currentVersionId = versionId;
  let writes = 0;
  respondRequest = async (request) => {
    const response = await respond(request);
    if (
      request.method === "GET" &&
      new URL(request.url).pathname.includes("/entity/")
    ) {
      return Response.json({ ...(await response.json()), currentVersionId });
    }
    if (request.method === "POST") {
      writes += 1;
      if (writes <= 2) {
        currentVersionId = nextVersionId;
        // The server committed, but the client cannot know whether it did.
        throw new TypeError("Source response lost");
      }
    }
    return response;
  };
  const toast = spyOn(stellaToast, "add").mockReturnValue("source-toast");
  spies.push(toast);
  const mounted = await mountAction({ showSources: true });
  const sourcesKey = legalListSourcesOptions({
    workspaceId,
    listId,
    itemEntityId,
    viewer: principal,
  }).queryKey;
  const sources = () => mounted.client.getQueryData(sourcesKey)?.items;
  await openForm(mounted);
  await pickDocument(mounted, "Signed", "Signed agreement");
  const changeQuote = (value: string) => {
    fireEvent.change(mounted.view.getByLabelText(english.lists.sources.quote), {
      target: { value },
    });
  };
  changeQuote("First intent");
  await save(mounted);
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(mounted.created).toHaveLength(0);
  await waitFor(() =>
    expect(sources()).toMatchObject([
      {
        sourceEntityId: documentId,
        sourceEntityVersionId: versionId,
        quote: "First intent",
      },
    ]),
  );

  changeQuote("Different intent");
  await save(mounted);
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
  expect(mounted.created).toHaveLength(0);
  await waitFor(() =>
    expect(sources()).toMatchObject([
      {
        sourceEntityId: documentId,
        sourceEntityVersionId: nextVersionId,
        quote: "Different intent",
      },
    ]),
  );

  changeQuote("First intent");
  await save(mounted);
  await waitFor(() => expect(mounted.created).toHaveLength(1));
  const posts = requests.filter((request) => request.method === "POST");
  expect(posts).toHaveLength(3);
  const first = posts.at(0) ?? panic("First source request is required");
  const changed = posts.at(1) ?? panic("Changed source request is required");
  const replay = posts.at(2) ?? panic("Replayed source request is required");
  const firstKey = first.headers.get("Idempotency-Key");
  expect(firstKey).toBeTruthy();
  expect(changed.headers.get("Idempotency-Key")).toBeTruthy();
  expect(changed.headers.get("Idempotency-Key")).not.toBe(firstKey);
  expect(replay.headers.get("Idempotency-Key")).toBe(firstKey);
  const firstBody: unknown = await first.clone().json();
  expect(firstBody).toMatchObject({ sourceEntityVersionId: versionId });
  expect(await replay.clone().json()).toEqual(firstBody);
  expect(await changed.clone().json()).toMatchObject({
    quote: "Different intent",
    sourceEntityVersionId: nextVersionId,
  });
  // Refreshing committed sources must not re-resolve the version of a replay.
  expect(
    requests.filter(
      (request) =>
        request.method === "GET" &&
        new URL(request.url).pathname.includes("/entity/"),
    ),
  ).toHaveLength(2);

  // A completed attachment is a new intent if the form is opened again.
  await openForm(mounted);
  await pickDocument(mounted, "Signed", "Signed agreement");
  changeQuote("First intent");
  await save(mounted);
  await waitFor(() => expect(mounted.created).toHaveLength(2));
  const fresh =
    requests.filter((request) => request.method === "POST").at(3) ??
    panic("New source request is required");
  expect(fresh.headers.get("Idempotency-Key")).toBeTruthy();
  expect(fresh.headers.get("Idempotency-Key")).not.toBe(firstKey);
  expect(await fresh.json()).toMatchObject({
    quote: "First intent",
    sourceEntityVersionId: nextVersionId,
  });
});
for (const options of [
  { granted: false },
  { role: "intern" },
] as const satisfies readonly MountActionOptions[]) {
  test(`the attach action is hidden with ${JSON.stringify(options)}`, async () => {
    answer();
    const mounted = await mountAction(options);
    expect(
      mounted.view.queryByRole("button", { name: english.lists.sources.add }),
    ).toBeNull();
    expect(requests).toHaveLength(0);
  });
}
test("revoking the feature closes an open form without a create request", async () => {
  answer();
  const mounted = await mountAction();
  await openForm(mounted);
  act(() => {
    mounted.client.setQueryData(
      organizationSettingsOptions(principal).queryKey,
      settings,
    );
  });
  await waitFor(() => {
    expect(
      mounted.view.queryByRole("button", { name: english.common.save }) ===
        null,
    ).toBe(true);
  });
  expect(requests).toHaveLength(0);
});
