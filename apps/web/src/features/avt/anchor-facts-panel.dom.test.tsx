import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

import type { FactDetails, ListItem } from "./types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { Suspense } = await import("react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AnchorFactsPanel } = await import("./anchor-facts-panel");
const { UNDESCRIBED_FACT } = await import("./fact-details.logic");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { legalListItemsOptions } =
  await import("@/lib/workspaces/queries/legal-lists");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { useRenameEntity } = await import("@/lib/workspaces/mutations/entities");
const { toSafeId } = await import("@/lib/safe-id");
const messages = (await import("@/i18n/langs/en.json")).default;

const workspaceId = "019a0000-0000-7000-8000-000000000001";
const listId = "019a0000-0000-7000-8000-000000000002";
const user = {
  id: "reviewer",
  activeOrganizationId: "organization",
  email: "reviewer@example.test",
  image: null,
  name: "Reviewer",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const fact = {
  id: toSafeId<"entity">("019a0000-0000-7000-8000-000000000003"),
  name: "The payment date is disputed",
  itemType: "fact",
  status: "open",
  priority: "none",
  dueDate: null,
  sectionId: null,
  position: "a0",
  description: null,
  reviewStatus: "unreviewed",
  verified: null,
  createdAt: "2026-10-01T12:00:00Z",
  updatedAt: "2026-10-01T12:00:00Z",
  customFields: [],
  firstSource: null,
  factDetails: null,
  sourceTier: "unsourced",
} as const satisfies ListItem;
const clients: InstanceType<typeof QueryClient>[] = [];
const spies: { mockRestore: () => void }[] = [];

afterEach(async () => {
  await act(async () => {
    await waitFor(() => {
      expect(
        clients.every(
          (client) => client.isMutating() === 0 && client.isFetching() === 0,
        ),
      ).toBe(true);
    });
    cleanup();
  });
  for (const client of clients.splice(0)) {
    client.clear();
  }
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
});
afterAll(async () => await unregisterDomEnvironment());

type MountFactOptions = {
  name?: string;
  statement?: string;
  factDetails?: ListItem["factDetails"];
  sourceTier?: ListItem["sourceTier"];
  role?: "owner" | "intern";
  /** Answers a save in place of the stored detail. */
  answerSave?: () => Promise<Response>;
};

const mountFact = ({
  name = fact.name,
  statement = name,
  factDetails = null,
  sourceTier = fact.sourceTier,
  role = "owner",
  answerSave,
}: MountFactOptions = {}) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, role);
  const itemsKey = legalListItemsOptions({
    workspaceId,
    listId,
    viewer: { userId: user.id, organizationId: user.activeOrganizationId },
  }).queryKey;
  client.setQueryData(itemsKey, {
    pages: [
      {
        items: [{ ...fact, name, factDetails, sourceTier }],
        nextCursor: null,
        limit: 100,
      },
    ],
    pageParams: [null],
  });
  const requests: { method: string; pathname: string; body: unknown }[] = [];
  const boundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const pathname = new URL(request.url).pathname;
        if (
          request.method === "PUT" &&
          pathname === `/v1/lists/${workspaceId}/item-fact-details`
        ) {
          const body: unknown = await request.json();
          requests.push({ method: request.method, pathname, body });
          if (typeof body !== "object" || body === null) {
            throw new TypeError("Fact detail PUT must contain an object");
          }
          if (answerSave !== undefined) {
            return await answerSave();
          }
          return Response.json({
            ...UNDESCRIBED_FACT,
            ...factDetails,
            ...Object.fromEntries(
              Object.entries(body).filter(([key]) => key !== "listId"),
            ),
          });
        }
        if (
          request.method === "GET" &&
          pathname === `/v1/lists/${workspaceId}/${listId}/generations`
        ) {
          return Response.json({ items: [], nextCursor: null, limit: 20 });
        }
        if (
          request.method === "GET" &&
          pathname === "/v1/organization-settings"
        ) {
          return Response.json({
            declaredFeatureIds: [],
            deploymentFeatures: { legalLists: false, invoiceLinks: true },
            capabilities: {},
          });
        }
        throw new TypeError(
          `Unexpected request: ${request.method} ${pathname}`,
        );
      },
      { preconnect: () => undefined },
    ),
  );
  spies.push(boundary);
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <QueryClientProvider client={client}>
            <AnchorFactsPanel workspaceId={workspaceId} listId={listId} />
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  expect(
    client.getQueryData(itemsKey)?.pages.at(0)?.items.at(0)?.factDetails,
  ).toEqual(factDetails);
  expect(screen.getByText(statement)).toBeTruthy();
  return requests;
};

/** Opens the fact row's actions menu and returns the named item. */
const factAction = async (name: string) => {
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.actions }),
    );
  });
  return await screen.findByRole("menuitem", { name });
};

const mountUndescribedFact = async () => {
  const requests = mountFact();
  expect(
    screen.getAllByText(messages.avt.anchorFacts.inScoring),
  ).not.toHaveLength(0);
  const hold = await factAction(messages.avt.anchorFacts.holdOutOfScoring);
  expect(isDisabledControl(hold)).toBe(false);
  expect(
    isDisabledControl(
      screen.getByRole("menuitem", {
        name: messages.avt.anchorFacts.addInterpretationNote,
      }),
    ),
  ).toBe(false);
  return requests;
};

test("a new fact can be held out of scoring without assigning confidence", async () => {
  const requests = await mountUndescribedFact();
  await act(async () => {
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: messages.avt.anchorFacts.holdOutOfScoring,
      }),
    );
  });
  await waitFor(() => {
    expect(requests).toEqual([
      {
        method: "PUT",
        pathname: `/v1/lists/${workspaceId}/item-fact-details`,
        body: {
          listId,
          itemEntityId: fact.id,
          scoring: "held",
        },
      },
    ]);
  });
});

test("a new fact can receive an interpretation note without assigning confidence", async () => {
  const requests = await mountUndescribedFact();
  await act(async () => {
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: messages.avt.anchorFacts.addInterpretationNote,
      }),
    );
  });
  fireEvent.change(
    screen.getByRole("textbox", {
      name: messages.avt.anchorFacts.interpretationNote,
    }),
    {
      target: { value: "  The date needs reconciliation.  " },
    },
  );
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  await waitFor(() => {
    expect(requests).toEqual([
      {
        method: "PUT",
        pathname: `/v1/lists/${workspaceId}/item-fact-details`,
        body: {
          listId,
          itemEntityId: fact.id,
          interpretationNote: "The date needs reconciliation.",
        },
      },
    ]);
  });
});

test("a note stays open until it is stored, and a refused one keeps its draft", async () => {
  const answers = [
    Promise.withResolvers<Response>(),
    Promise.withResolvers<Response>(),
  ];
  let saves = 0;
  const requests = mountFact({
    answerSave: async () =>
      await (answers.at(saves++) ?? panic("Unexpected save")).promise,
  });
  const openNote = await factAction(
    messages.avt.anchorFacts.addInterpretationNote,
  );
  await act(async () => {
    fireEvent.click(openNote);
  });
  const note = "The date needs reconciliation.";
  const editor = () =>
    screen.queryByRole<HTMLTextAreaElement>("textbox", {
      name: messages.avt.anchorFacts.interpretationNote,
    });
  const save = () =>
    fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  fireEvent.change(editor() ?? panic("The note editor is closed"), {
    target: { value: note },
  });
  save();
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(editor()?.value).toBe(note);

  await act(async () => {
    answers
      .at(0)
      ?.resolve(Response.json({ message: "Refused" }, { status: 409 }));
  });
  await waitFor(() =>
    expect(clients.every((client) => client.isMutating() === 0)).toBe(true),
  );
  expect(editor()?.value).toBe(note);

  save();
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => {
    answers
      .at(1)
      ?.resolve(
        Response.json({ ...UNDESCRIBED_FACT, interpretationNote: note }),
      );
  });
  await waitFor(() => expect(editor()).toBeNull());
  expect(screen.getByText(note)).toBeTruthy();
});

const describedFact = {
  occurredOn: null,
  occurredOnPrecision: null,
  evidenceKind: null,
  medium: null,
  confidence: "high",
  interpretationNote: null,
} as const satisfies FactDetails;

for (const scenario of [
  {
    role: "intern",
    factDetails: null,
    reason: messages.errors.api.forbidden,
    status: messages.avt.anchorFacts.inScoring,
    name: "a reviewer without update permission cannot edit a new fact",
  },
  {
    role: "owner",
    factDetails: describedFact,
    reason: messages.errors.actionAdmission.notEnabled,
    status: null,
    name: "a fact with scoring omitted cannot be edited even by an owner",
  },
] as const) {
  test(scenario.name, async () => {
    const requests = mountFact(scenario);
    for (const label of [
      messages.avt.anchorFacts.inScoring,
      messages.avt.anchorFacts.heldForReview,
    ]) {
      expect(screen.queryAllByText(label).length > 0).toBe(
        label === scenario.status,
      );
    }
    const hold = await factAction(messages.avt.anchorFacts.holdOutOfScoring);
    const note = screen.getByRole("menuitem", {
      name: messages.avt.anchorFacts.addInterpretationNote,
    });
    expect(hold.getAttribute("aria-disabled")).toBe("true");
    expect(note.getAttribute("aria-disabled")).toBe("true");
    for (const level of screen.getAllByRole("menuitemradio")) {
      expect(level.getAttribute("aria-disabled")).toBe("true");
    }
    expect(screen.getByText(scenario.reason)).toBeTruthy();
    fireEvent.click(hold);
    fireEvent.click(note);
    expect(
      screen.queryByRole("textbox", {
        name: messages.avt.anchorFacts.interpretationNote,
      }),
    ).toBeNull();
    expect(requests).toEqual([]);
  });
}

test("Not stated clears an existing confidence while preserving scoring", async () => {
  const requests = mountFact({
    factDetails: { ...describedFact, scoring: "included" },
  });
  await factAction(messages.avt.anchorFacts.holdOutOfScoring);
  const notStated = screen.getByRole("menuitemradio", {
    name: messages.common.notStated,
  });
  await act(async () => {
    fireEvent.click(notStated);
  });
  await waitFor(() => {
    expect(requests).toEqual([
      {
        method: "PUT",
        pathname: `/v1/lists/${workspaceId}/item-fact-details`,
        body: {
          listId,
          itemEntityId: fact.id,
          confidence: null,
        },
      },
    ]);
  });
});

test("an imported fact reads as reference, statement and one meta line", () => {
  mountFact({
    name: "CAL-01: 9 Mar 2021 (Outlook export p.14): Calendar invitation shown as accepted.",
    statement: "Calendar invitation shown as accepted.",
    factDetails: {
      ...describedFact,
      occurredOn: "2021-03-09",
      occurredOnPrecision: "day",
      evidenceKind: "Calendar",
      medium: "Outlook export p.14",
    },
  });
  expect(screen.getByText("CAL-01")).toBeTruthy();
  expect(screen.getByText("Calendar")).toBeTruthy();
  expect(screen.getAllByText("Outlook export p.14")).toHaveLength(1);
  expect(screen.queryByText(/9 Mar 2021 \(/u)).toBeNull();
});

test("a held fact shows its status and is included from its actions", async () => {
  const requests = mountFact({
    factDetails: { ...describedFact, scoring: "held" },
  });
  expect(
    screen.getAllByText(messages.avt.anchorFacts.heldForReview),
  ).not.toHaveLength(0);
  expect(
    screen.queryAllByText(messages.avt.anchorFacts.inScoring),
  ).toHaveLength(0);
  const include = await factAction(messages.avt.anchorFacts.includeInScoring);
  await act(async () => {
    fireEvent.click(include);
  });
  await waitFor(() => {
    expect(requests).toEqual([
      {
        method: "PUT",
        pathname: `/v1/lists/${workspaceId}/item-fact-details`,
        body: {
          listId,
          itemEntityId: fact.id,
          scoring: "included",
        },
      },
    ]);
  });
});

const TIER_CASES = [
  { sourceTier: "document", label: null },
  { sourceTier: "testimony", label: messages.avt.factTier.testimony.label },
  { sourceTier: "unsourced", label: messages.avt.factTier.unsourced.label },
] as const satisfies readonly {
  sourceTier: NonNullable<ListItem["sourceTier"]>;
  label: string | null;
}[];

test.each(TIER_CASES)(
  "a $sourceTier fact names its footing only when no document records it",
  ({ sourceTier, label }) => {
    mountFact({ sourceTier });
    for (const { label: other } of TIER_CASES) {
      if (other !== null) {
        expect(screen.queryByText(other) !== null).toBe(other === label);
      }
    }
  },
);

const RENAME_ITEM = "rename-item";
const RENAMED = "The payment date is agreed";

/** The rename the matter's table and sidebar make on the same item. */
const RenameItem = () => {
  const rename = useRenameEntity();
  return (
    <button
      data-testid={RENAME_ITEM}
      onClick={() =>
        rename.mutate({ workspaceId, entityId: fact.id, name: RENAMED })
      }
      type="button"
    />
  );
};

/** Serves the list, and the item's new name once it is renamed. */
const serveRenamedFact = () => {
  let name: string = fact.name;
  let itemReads = 0;
  const boundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname === `/v1/entities/${workspaceId}/rename`) {
          name = RENAMED;
          return Response.json({ entityId: fact.id, name });
        }
        if (pathname === `/v1/lists/${workspaceId}/${listId}/items`) {
          itemReads += 1;
          return Response.json({
            items: [{ ...fact, name }],
            nextCursor: null,
            limit: 200,
          });
        }
        if (pathname === `/v1/lists/${workspaceId}/${listId}/generations`) {
          return Response.json({ items: [], nextCursor: null, limit: 20 });
        }
        if (pathname === "/v1/organization-settings") {
          return Response.json({
            declaredFeatureIds: [],
            deploymentFeatures: { legalLists: false, invoiceLinks: true },
            capabilities: {},
          });
        }
        throw new TypeError(
          `Unexpected request: ${request.method} ${pathname}`,
        );
      },
      { preconnect: () => undefined },
    ),
  );
  spies.push(boundary);
  return { itemReads: () => itemReads };
};

test("a fact renamed elsewhere in the matter shows its new name", async () => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(sessionOptions.queryKey, {
    user: { ...MEMBER_SESSION.user, id: user.id },
    session: {
      ...MEMBER_SESSION.session,
      activeOrganizationId: user.activeOrganizationId,
    },
  });
  const served = serveRenamedFact();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <QueryClientProvider client={client}>
            <Suspense fallback={null}>
              <AnchorFactsPanel workspaceId={workspaceId} listId={listId} />
            </Suspense>
            <RenameItem />
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  await screen.findByText(fact.name);
  await act(async () => {
    fireEvent.click(screen.getByTestId(RENAME_ITEM));
  });
  await screen.findByText(RENAMED);
  expect(served.itemReads()).toBe(2);
});
