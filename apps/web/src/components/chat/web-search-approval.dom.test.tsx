import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import type { ChatStandingPermission } from "@stll/api-contract/chat-agent-permissions";
import type { ChatLocalRunApprovalScope } from "@stll/api-contract/chat-local-run-approval-paths";
import type { GrantableBuiltInChatToolName } from "@stll/api-contract/chat-tool-grants";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const { act, render, fireEvent, cleanup, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { roleOptions } = await import("@/lib/auth-queries");
const { chatToolGrantsOptions } =
  await import("@/features/chat/chat-tool-grants");
const { resourceMutation } = await import("@/lib/workspace-realtime");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { ChatApprovalContext } = await import("./chat-approval-context");
const { ToolApprovalCard } = await import("./tool-approval-card");
const { giveFocusToQuestions } = await import("@/hooks/chat-question-focus");
const {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} = await import("@tanstack/react-router");
const { AlwaysAllowedGroup, useAlwaysAllowed } =
  await import("@/routes/_protected.settings/-components/account/connections/always-allowed");
const { Route: connectionsRoute } =
  await import("@/routes/_protected.settings/account.connections");
const original = globalThis.fetch;
afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = original;
  listOnCard = nothingAllowed;
});
afterAll(async () => await unregisterDomEnvironment());
const USER = {
  id: "member-one",
  activeOrganizationId: "org-one",
  name: "Maria",
  image: null,
  email: "maria@example.com",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const labels = messages.chat.approval;
const words = messages.settings.connections.permissions;
const grant = {
  harness: "antigravity",
  subject: { type: "web_search" },
} as const;
const stored = { ...grant, id: "0199a3c4-5b6d-7e8f-9a0b-000000002001" };
const path = "/v1/chat/agent-permissions";
const grantsPath = "/v1/chat/tool-grants";
const stepGrant = {
  id: "0199a3c4-5b6d-7e8f-9a0b-000000003001",
  scope: "always",
  chatThreadId: null,
  toolName: "create_matter_document",
  mcpConnectorId: null,
  mcpConnectorToolNamespace: null,
  mcpConnectorName: null,
  mcpConnectorCovers: null,
  offByOrganization: false,
};
const serviceGrant = {
  ...stepGrant,
  id: "0199a3c4-5b6d-7e8f-9a0b-000000003002",
  toolName: null,
  mcpConnectorId: "0199a3c4-5b6d-7e8f-9a0b-000000003003",
  mcpConnectorToolNamespace: "example_notes",
  mcpConnectorName: "Example Notes",
  mcpConnectorCovers: "reading",
};
const fixture = (
  respond: (request: Request) => Promise<Response> | Response,
  respondGrants: typeof respond = () => Response.json({ grants: [] }),
) => {
  const calls: string[] = [];
  const grantCalls: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname, search } = new URL(request.url);
      if (pathname.startsWith(grantsPath)) {
        grantCalls.push(`${request.method} ${pathname}${search}`);
        return await respondGrants(request);
      }
      calls.push(`${request.method} ${pathname}`);
      return await respond(request);
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: USER.id },
    session: {
      ...MEMBER_SESSION.session,
      userId: USER.id,
      activeOrganizationId: USER.activeOrganizationId,
    },
  });
  client.setQueryData(roleOptions.queryKey, "member");
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/chat"] }),
    isServer: false,
  });
  const wrap = (children: ReactNode, user = USER) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <RouterContextProvider router={router}>
              {children}
            </RouterContextProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  return { calls, grantCalls, wrap, client };
};
/** The list as the Connections page draws it, filtered by its search. */
const PermissionList = ({ query = "" }: { query?: string }) => (
  <AlwaysAllowedGroup list={useAlwaysAllowed({ query, read: true })} />
);
const setByOrganization = messages.admin.toolHints.setByOrganization;
/** Under the list when it holds a row the organization has turned off. */
const offLine = messages.settings.connections.permissions.limited.replace(
  "{label}",
  () => setByOrganization,
);
const listTitle = messages.settings.connections.browserSiteAllowed;
const nothingAllowed = () =>
  Response.json({ permissions: [], organizationLimit: "none" });
/** What the server answers a card that asks whether anything is allowed. */
let listOnCard: () => Response = nothingAllowed;
const steps = messages.chat.approval.steps;
const GRANTABLE_STEPS = [
  "add_comment",
  "calendar_list_events",
  "counterparty_check",
  "create_matter_document",
  "fetch_url",
  "fill_template",
  "reply_comment",
  "web_search",
] as const satisfies readonly GrantableBuiltInChatToolName[];
/** Beside these, a card only reads whether there is a list to lead to. */
const writes = (calls: readonly string[]) =>
  calls.filter((call) => !call.startsWith("GET "));
const searchScope = (...names: string[]): ChatLocalRunApprovalScope => ({
  type: "known",
  paths: [],
  command: null,
  fields: [],
  lasting: null,
  grants: names.map((name) => ({
    type: "tool",
    by: "approve_for_session",
    name,
  })),
});
const show = (
  permission: ChatStandingPermission | null | undefined,
  session: boolean | "only",
  respond: (request: Request) => Promise<Response> | Response,
  delivery: "sent" | "not_sent" = "sent",
  reason: string | null = null,
  scope: ChatLocalRunApprovalScope = searchScope(),
  toolNamedBy: "harness" | "agent" = "harness",
  waiting = false,
  tool: "harness_web_search" | "mcp__registry__send" = "harness_web_search",
) => {
  const { wrap, calls, client } = fixture(async (request) =>
    request.method === "GET" && new URL(request.url).pathname === path
      ? listOnCard()
      : await respond(request),
  );
  const input = { query: "court fees" };
  const answers: string[] = [];
  const decisions: ("approve" | "approve_for_session" | "deny")[] = ["deny"];
  if (session !== "only") {
    decisions.push("approve");
  }
  if (session) {
    decisions.push("approve_for_session");
  }
  const answer = (value: string) => async (id: string) => {
    answers.push(`${value} ${id}`);
    return await Promise.resolve(delivery);
  };
  const id = engineApprovalId("search");
  const view = render(
    wrap(
      <ChatApprovalContext
        value={{
          ...testChatApprovalContextValue,
          activeOrganizationId: USER.activeOrganizationId,
          waitsForDocument: (name) => waiting && name === "harness_web_search",
          handleDeny: (approvalId) => {
            answers.push(`deny ${approvalId}`);
          },
          handleAlwaysAllow: answer("always"),
          handleApprove: answer("approve"),
          handleApproveForRun: answer("approve_for_session"),
        }}
      >
        <ToolApprovalCard
          isAwaitingUser
          isTurnActive
          asked={{
            kind: "approval",
            toolName: tool,
            message: "Search",
            toolNamedBy,
            input,
            approvalKind: "tool",
            reason,
            scope,
            decisions,
            ...(permission === undefined
              ? {}
              : { standingPermission: permission }),
          }}
          part={{
            approval: {
              id: engineApprovalId("search"),
              needsApproval: true,
            },
            arguments: JSON.stringify(input),
            id: "search",
            input,
            name: tool,
            state: "approval-requested",
            type: "tool-call",
          }}
        />
      </ChatApprovalContext>,
    ),
  );
  return { view, answers, calls, client, id };
};
test.each([
  { permission: grant, name: labels.alwaysAllow },
  { permission: null, name: labels.allowInConversation },
  { permission: grant, name: labels.allowOnce },
])(
  "waiting for the document blocks $name but not denial",
  ({ permission, name }) => {
    const { view, calls, answers, id } = show(
      permission,
      true,
      () => Response.json(stored),
      "sent",
      null,
      searchScope(),
      "harness",
      true,
    );
    const button = view.getByRole("button", { name });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(
      view.getByRole("button", {
        name,
        description: messages.docxReview.blockedOpening,
      }),
    ).toBe(button);
    fireEvent.click(button);
    expect(calls).toEqual([]);
    expect(answers).toEqual([]);
    fireEvent.click(view.getByRole("button", { name: labels.deny }));
    expect(answers).toEqual([`deny ${id}`]);
  },
);

test("the permission list opens in a separate tab and leaves the request unanswered", async () => {
  listOnCard = () =>
    Response.json({ permissions: [stored], organizationLimit: "none" });
  const { view, calls, answers } = show(grant, true, () => Response.json({}));
  const item = await view.findByRole("link", { name: listTitle });
  expect(item.getAttribute("href")).toBe(
    "/settings/account/connections#settings.connections.browserSiteAllowed",
  );
  expect(item.getAttribute("target")).toBe("_blank");
  expect(view.getByRole("button", { name: labels.allowOnce })).toBeDefined();
  expect(answers).toEqual([]);
  expect(calls).toEqual([`GET ${path}`]);
});
test("a card leads to the list only while the list is there", async () => {
  const { view, calls, client } = show(grant, true, () => Response.json({}));
  const link = () => view.queryByRole("link", { name: listTitle });
  const readAgain = async () => {
    const reads = calls.length;
    await act(async () => await client.invalidateQueries());
    expect(calls.length).toBeGreaterThan(reads);
  };
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(link()).toBeNull();
  // Given elsewhere, then removed again while the card is still open.
  listOnCard = () =>
    Response.json({ permissions: [stored], organizationLimit: "none" });
  await readAgain();
  await waitFor(() => expect(link()).not.toBeNull());
  listOnCard = nothingAllowed;
  await readAgain();
  await waitFor(() => expect(link()).toBeNull());
  // Settings says that the list could not be read, so there is a place to go.
  listOnCard = () => Response.json({}, { status: 503 });
  await readAgain();
  await waitFor(() => expect(link()).not.toBeNull());
});
test.each([null, undefined])(
  "no standing choice without an offer (%s)",
  (permission) => {
    const { view, calls } = show(permission, false, () => Response.json({}));
    expect(view.queryByRole("button", { name: labels.alwaysAllow })).toBeNull();
    expect(view.getByRole("button", { name: labels.allowOnce })).toBeDefined();
    expect(calls).toEqual([]);
  },
);
test.each([true, false])(
  "stores exactly the offered permission once before answering (session %s)",
  async (session) => {
    const posted: unknown[] = [];
    const pending = Promise.withResolvers<Response>();
    const { view, calls, id, answers } = show(
      grant,
      session,
      async (request) => {
        posted.push(await request.json());
        return await pending.promise;
      },
    );
    const button = view.getByRole("button", { name: labels.alwaysAllow });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(posted).toEqual([grant]));
    expect(answers).toEqual([]);
    pending.resolve(Response.json(stored));
    await waitFor(() =>
      expect(answers).toEqual([
        (session ? "approve_for_session " : "approve ") + id,
      ]),
    );
    expect(writes(calls)).toEqual([`POST ${path}`]);
  },
);
test("the search's card takes the focus, and the pressed answer keeps it while it is sent", async () => {
  const pending = Promise.withResolvers<Response>();
  const { view, calls, answers } = show(
    grant,
    true,
    async () => await pending.promise,
  );
  const closeChat = giveFocusToQuestions({
    content: view.container,
    showsQuestion: () => true,
  });
  await act(async () => {});
  expect(document.activeElement).toBe(
    view.getByRole("group", { name: `${words.search} court fees` }),
  );

  const button = view.getByRole("button", { name: labels.alwaysAllow });
  button.focus();
  fireEvent.click(button);
  await waitFor(() => expect(writes(calls)).toEqual([`POST ${path}`]));
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(button.matches(":disabled")).toBe(false);
  expect(document.activeElement).toBe(button);
  pending.resolve(Response.json(stored));
  await waitFor(() => expect(answers).toHaveLength(1));
  closeChat();
});
test("a refusal saves nothing and leaves Allow once available", async () => {
  const { view, answers, calls, id } = show(grant, true, () =>
    Response.json({}, { status: 409 }),
  );
  fireEvent.click(view.getByRole("button", { name: labels.alwaysAllow }));
  await view.findByText(labels.permissionFailed);
  expect(answers).toEqual([]);
  fireEvent.click(view.getByRole("button", { name: labels.allowOnce }));
  expect(answers).toEqual([`approve ${id}`]);
  expect(writes(calls)).toEqual([`POST ${path}`]);
});
test("a failed answer after storage reports the saved permission and never resends itself", async () => {
  const { view, answers, calls, id } = show(
    grant,
    true,
    () => Response.json(stored),
    "not_sent",
  );
  fireEvent.click(view.getByRole("button", { name: labels.alwaysAllow }));
  await view.findByText(labels.permissionSaved);
  expect(view.queryByRole("button", { name: labels.alwaysAllow })).toBeNull();
  expect(view.container.textContent).not.toContain("Antigravity");
  fireEvent.click(view.getByRole("button", { name: labels.allowOnce }));
  expect(answers).toEqual([`approve_for_session ${id}`, `approve ${id}`]);
  expect(writes(calls)).toEqual([`POST ${path}`]);
});
test("Connections filters saved permissions by program and action in the same row", async () => {
  const { wrap, calls } = fixture(() =>
    Response.json({
      permissions: [
        stored,
        {
          ...stored,
          id: "0199a3c4-5b6d-7e8f-9a0b-000000002002",
          harness: "codex",
        },
        {
          ...stored,
          id: "0199a3c4-5b6d-7e8f-9a0b-000000002003",
          harness: "claude-code",
        },
      ],
      organizationLimit: "none",
    }),
  );
  const results = (query: string) => wrap(<PermissionList query={query} />);
  const view = render(results("Codex"));
  for (const [query, program] of [
    ["Codex", "Codex"],
    ["open the pages", "Codex"],
    ["Claude Code", "Claude Code"],
    ["antigravity search", "Antigravity"],
  ] as const) {
    view.rerender(results(query));
    await view.findByRole("button", {
      name: words.remove.replace("{name}", () => program),
    });
    expect(
      view.getAllByRole("button", { name: /Remove permission/u }),
    ).toHaveLength(1);
  }
  view.rerender(results("Claude open the pages"));
  expect(view.queryByText(listTitle)).toBeNull();
  expect(calls).toEqual([`GET ${path}`]);
});

test("the list names stella's steps and connected services and removes one", async () => {
  let grants = [stepGrant, serviceGrant];
  const { wrap, calls, client, grantCalls } = fixture(
    () =>
      Response.json({ permissions: [stored], organizationLimit: "network" }),
    (request) => {
      if (request.method === "DELETE") {
        grants = [serviceGrant];
        return Response.json({ deleted: true });
      }
      return Response.json({ grants });
    },
  );
  const view = render(wrap(<PermissionList />));
  const step = steps.createDocument;
  await view.findByText(step);
  const openChat = chatToolGrantsOptions({
    activeOrganizationId: USER.activeOrganizationId,
    threadId: "0199a3c4-5b6d-7e8f-9a0b-000000003004",
    userId: USER.id,
  });
  client.setQueryDefaults(openChat.queryKey, { meta: openChat.meta });
  client.setQueryData(openChat.queryKey, { grants: [] });
  expect(view.getByText("Example Notes")).toBeTruthy();
  expect(view.getAllByText(words.description)).toHaveLength(1);
  expect(view.container.textContent).not.toContain("create_matter_document");
  expect(view.container.textContent).not.toContain("example_notes");
  expect(view.getByText(words.serviceReading)).toBeTruthy();
  // A second line says what the first does not; stella's own steps have none.
  expect(view.queryByText("stella")).toBeNull();
  // The organization's limit is about programs, so only theirs is marked.
  expect(
    view.getAllByText(messages.admin.toolHints.setByOrganization),
  ).toHaveLength(1);
  fireEvent.click(
    view.getByRole("button", {
      name: words.remove.replace("{name}", () => step),
    }),
  );
  await waitFor(() => expect(view.container.textContent).not.toContain(step));
  expect(view.getByText("Example Notes")).toBeTruthy();
  expect(client.getQueryState(openChat.queryKey)?.isInvalidated).toBe(true);
  expect(grantCalls).toEqual([
    `GET ${grantsPath}`,
    `DELETE ${grantsPath}/${stepGrant.id}`,
    `GET ${grantsPath}`,
  ]);
  expect(calls).not.toContain(`DELETE ${path}/${stored.id}`);
});

test("steps and services stand without any program's permission, and search finds them", async () => {
  const { wrap } = fixture(
    () => Response.json({ permissions: [], organizationLimit: "network" }),
    () => Response.json({ grants: [stepGrant, serviceGrant] }),
  );
  const results = (query: string) => wrap(<PermissionList query={query} />);
  const view = render(results("example notes"));
  await view.findByText("Example Notes");
  expect(view.queryByText(steps.createDocument)).toBeNull();
  expect(view.queryByText(offLine)).toBeNull();
  view.rerender(results("new documents"));
  await view.findByText(steps.createDocument);
  expect(view.queryByText("Example Notes")).toBeNull();
  for (const query of ["Codex", "web search"]) {
    view.rerender(results(query));
    expect(view.queryByText(listTitle)).toBeNull();
  }
});

test("steps that could not be read are a failure, never an empty list", async () => {
  let unavailable = true;
  const { wrap } = fixture(
    () => Response.json({ permissions: [], organizationLimit: "none" }),
    () =>
      unavailable
        ? Response.json({}, { status: 503 })
        : Response.json({ grants: [stepGrant] }),
  );
  const view = render(wrap(<PermissionList />));
  await view.findByText(words.loadFailed);
  expect(view.getByText(listTitle)).toBeTruthy();
  unavailable = false;
  fireEvent.click(view.getByRole("button", { name: messages.common.tryAgain }));
  await view.findByText(steps.createDocument);
});

const refused = () => Response.json({}, { status: 503 });

test("programs that could not be read leave the steps in place, and only they are read again", async () => {
  let programs: () => Promise<Response> | Response = refused;
  let grants: (typeof stepGrant | typeof serviceGrant)[] = [
    stepGrant,
    serviceGrant,
  ];
  const { wrap, calls, grantCalls } = fixture(
    async () => await programs(),
    (request) => {
      if (request.method === "DELETE") {
        grants = [serviceGrant];
        return Response.json({ deleted: true });
      }
      return Response.json({ grants });
    },
  );
  const view = render(wrap(<PermissionList />));
  await view.findByText(words.loadFailed);
  expect(view.getByText(steps.createDocument)).toBeTruthy();
  expect(view.getByText("Example Notes")).toBeTruthy();
  const again = Promise.withResolvers<Response>();
  programs = async () => await again.promise;
  fireEvent.click(view.getByRole("button", { name: messages.common.tryAgain }));
  await waitFor(() => expect(calls).toHaveLength(2));
  // The rows and the pressed button stay while the answer is on its way.
  expect(view.getByText(steps.createDocument)).toBeTruthy();
  expect(
    view
      .getByRole("button", { name: messages.common.tryAgain })
      .getAttribute("aria-busy"),
  ).toBe("true");
  expect(grantCalls).toEqual([`GET ${grantsPath}`]);
  again.resolve(
    Response.json({ permissions: [stored], organizationLimit: "none" }),
  );
  await view.findByText(/Antigravity/u);
  expect(view.queryByText(words.loadFailed)).toBeNull();
  expect(grantCalls).toEqual([`GET ${grantsPath}`]);
  fireEvent.click(
    view.getByRole("button", {
      name: words.remove.replace("{name}", () => steps.createDocument),
    }),
  );
  await waitFor(() =>
    expect(view.container.textContent).not.toContain(steps.createDocument),
  );
});

test("steps that could not be read leave the programs in place, each removable", async () => {
  let removed = false;
  const { wrap, calls, grantCalls } = fixture((request) => {
    if (request.method === "DELETE") {
      removed = true;
      return Response.json({ deleted: true });
    }
    return Response.json({
      permissions: removed ? [] : [stored],
      organizationLimit: "none",
    });
  }, refused);
  const view = render(wrap(<PermissionList />));
  await view.findByText(words.loadFailed);
  fireEvent.click(view.getByRole("button", { name: messages.common.tryAgain }));
  await waitFor(() => expect(grantCalls).toHaveLength(2));
  expect(calls).toEqual([`GET ${path}`]);
  fireEvent.click(view.getByRole("button", { name: /Remove.*Antigravity/u }));
  await waitFor(() =>
    expect(view.container.textContent).not.toContain("Antigravity"),
  );
  // Still a failure, not an empty list.
  expect(view.getByText(listTitle)).toBeTruthy();
  await view.findByText(words.loadFailed);
});

test("two failed reads say it once and one press reads both again", async () => {
  let available = false;
  const { wrap, calls, grantCalls } = fixture(
    () => (available ? nothingAllowed() : refused()),
    () => (available ? Response.json({ grants: [stepGrant] }) : refused()),
  );
  const view = render(wrap(<PermissionList />));
  await view.findByText(words.loadFailed);
  expect(view.queryByText(words.description)).toBeNull();
  available = true;
  fireEvent.click(view.getByRole("button", { name: messages.common.tryAgain }));
  await view.findByText(steps.createDocument);
  expect(view.queryByText(words.loadFailed)).toBeNull();
  expect([calls.length, grantCalls.length]).toEqual([2, 2]);
});

test("rows already read stay when reading them again fails", async () => {
  let available = true;
  const { wrap, client } = fixture(
    () =>
      available
        ? Response.json({ permissions: [stored], organizationLimit: "none" })
        : refused(),
    () => (available ? Response.json({ grants: [stepGrant] }) : refused()),
  );
  const view = render(wrap(<PermissionList />));
  await view.findByText(steps.createDocument);
  available = false;
  await act(async () => await client.invalidateQueries());
  await view.findByText(words.loadFailed);
  expect(view.getByText(steps.createDocument)).toBeTruthy();
  expect(view.getByText(/Antigravity/u)).toBeTruthy();
  expect(
    view.getAllByRole("button", { name: /^Remove permission/u }),
  ).toHaveLength(2);
});

test("a permission for a step nobody knows has a readable row, is counted and can be removed", async () => {
  const captured = spyOn(getAnalytics(), "captureError");
  try {
    let grants = [{ ...stepGrant, toolName: "step_taken_out" }];
    const { wrap } = fixture(nothingAllowed, (request) => {
      if (request.method === "DELETE") {
        grants = [];
        return Response.json({ deleted: true });
      }
      return Response.json({ grants });
    });
    const view = render(wrap(<PermissionList />));
    await view.findByText(words.unknown);
    expect(view.container.innerHTML).not.toContain("step_taken_out");
    expect(captured).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(captured.mock.calls)).not.toContain("step_taken_out");
    fireEvent.click(
      view.getByRole("button", {
        name: words.remove.replace("{name}", () => words.unknown),
      }),
    );
    await waitFor(() => expect(view.container.textContent).toBe(""));
  } finally {
    captured.mockRestore();
  }
});

test("only the rows the organization turned off are marked, and each can be removed", async () => {
  const { wrap } = fixture(nothingAllowed, () =>
    Response.json({
      grants: [stepGrant, { ...serviceGrant, offByOrganization: true }],
    }),
  );
  const view = render(wrap(<PermissionList />));
  const service = (await view.findByText("Example Notes")).closest("li");
  const step = view.getByText(steps.createDocument).closest("li");
  expect(service?.textContent).toContain(setByOrganization);
  expect(step?.textContent).not.toContain(setByOrganization);
  expect(view.getByText(offLine)).toBeTruthy();
  expect(
    view.getAllByRole("button", { name: /^Remove permission/u }),
  ).toHaveLength(2);
});

test("a link lands on the title once the list is read", async () => {
  const { landOnSetting } =
    await import("@/routes/_protected.settings/-components/settings-shell/setting-landing");
  const { wrap } = fixture(() =>
    Response.json({ permissions: [stored], organizationLimit: "none" }),
  );
  const view = render(wrap(<PermissionList />));
  const stop = landOnSetting({ content: view.container, titles: [listTitle] });
  try {
    await waitFor(() =>
      expect(document.activeElement?.textContent).toBe(listTitle),
    );
  } finally {
    stop();
  }
});

test("nothing allowed shows no list, and neither does an unanswered read", async () => {
  const pending = Promise.withResolvers<Response>();
  const { wrap, client } = fixture(async () => await pending.promise);
  const view = render(wrap(<PermissionList />));
  await waitFor(() => expect(client.isFetching()).toBe(1));
  expect(view.container.textContent).toBe("");
  pending.resolve(nothingAllowed());
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(view.container.textContent).toBe("");
});

test("more than five permissions show five and the rest on request", async () => {
  const names = GRANTABLE_STEPS;
  const { wrap } = fixture(nothingAllowed, () =>
    Response.json({
      grants: names.map((toolName, index) => ({
        ...stepGrant,
        id: `0199a3c4-5b6d-7e8f-9a0b-00000000400${index}`,
        toolName,
      })),
    }),
  );
  const view = render(wrap(<PermissionList />));
  const more = await view.findByRole("button", { name: "+ 3 more" });
  const removals = () =>
    view.getAllByRole("button", { name: /^Remove permission/u });
  expect(removals()).toHaveLength(5);
  fireEvent.click(more);
  expect(removals()).toHaveLength(8);
});

test("the line about the organization stands only while a marked row is shown", async () => {
  const { wrap } = fixture(nothingAllowed, () =>
    Response.json({
      grants: GRANTABLE_STEPS.map((toolName, index) => ({
        ...stepGrant,
        id: `0199a3c4-5b6d-7e8f-9a0b-00000000500${index}`,
        toolName,
        offByOrganization: index === GRANTABLE_STEPS.length - 1,
      })),
    }),
  );
  const view = render(wrap(<PermissionList />));
  const more = await view.findByRole("button", { name: "+ 3 more" });
  expect(view.queryByText(offLine)).toBeNull();
  fireEvent.click(more);
  expect(view.getByText(setByOrganization)).toBeTruthy();
  expect(view.getByText(offLine)).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: messages.common.showLess }));
  expect(view.queryByText(setByOrganization)).toBeNull();
  expect(view.queryByText(offLine)).toBeNull();
});

test.each([
  ["reading", words.serviceReading],
  ["everything", words.serviceEverything],
  [null, null],
] as const)(
  "a service that covers %s says so",
  async (mcpConnectorCovers, line) => {
    const { wrap } = fixture(nothingAllowed, () =>
      Response.json({ grants: [{ ...serviceGrant, mcpConnectorCovers }] }),
    );
    const view = render(wrap(<PermissionList />));
    const row = (await view.findByText("Example Notes")).closest("li");
    for (const text of [words.serviceReading, words.serviceEverything]) {
      expect(row?.textContent.includes(text)).toBe(text === line);
    }
  },
);

test("a changed connection reads the list again", async () => {
  let grants = [serviceGrant];
  const { wrap, client } = fixture(nothingAllowed, () =>
    Response.json({ grants }),
  );
  const view = render(wrap(<PermissionList />));
  await view.findByText("Example Notes");
  grants = [];
  const change = resourceMutation({
    mutation: "updateMcpConnection",
    scope: { type: "organization" },
    queryClient: client,
    mutationFn: async () => await Promise.resolve(null),
  });
  await act(async () => await change(undefined));
  await waitFor(() => expect(view.container.textContent).toBe(""));
});

test("each visit to Connections reads the list once, with what a chat allowed a moment before", async () => {
  let permissions: (typeof stored)[] = [];
  const { wrap, calls, grantCalls, client } = fixture((request) =>
    Response.json(
      new URL(request.url).pathname === path
        ? { permissions, organizationLimit: "none" }
        : {},
    ),
  );
  const { loader } = connectionsRoute.options;
  if (typeof loader !== "function") {
    throw new TypeError("Expected a route loader");
  }
  const view = render(wrap(null));
  const visit = async () => {
    view.rerender(wrap(null));
    // The page's other reads are not what is shown here.
    await act(
      async () =>
        await Promise.allSettled([
          Reflect.apply(loader, undefined, [
            { context: { queryClient: client, user: USER } },
          ]),
        ]),
    );
    view.rerender(wrap(<PermissionList />));
    await waitFor(() => expect(client.isFetching()).toBe(0));
  };
  await visit();
  expect(view.container.textContent).toBe("");
  permissions = [stored];
  await visit();
  expect(view.getByText(/Antigravity/u)).toBeTruthy();
  expect(calls.filter((call) => call === `GET ${path}`)).toHaveLength(2);
  expect(grantCalls).toHaveLength(2);
});

test("the list never shows the previous member's rows", async () => {
  let reads = 0;
  const other = Promise.withResolvers<Response>();
  const { wrap } = fixture(async () =>
    ++reads === 2
      ? await other.promise
      : Response.json({ permissions: [stored], organizationLimit: "none" }),
  );
  const view = render(wrap(<PermissionList />));
  await view.findByText(/Antigravity/u);
  view.rerender(wrap(<PermissionList />, { ...USER, id: "member-two" }));
  expect(view.queryByText(/Antigravity/u)).toBeNull();
  other.resolve(
    Response.json({
      permissions: [{ ...stored, harness: "codex" }],
      organizationLimit: "none",
    }),
  );
  await view.findByText(words.open);
});
test.each(["network", "approvals"])(
  "an inactive permission can still be removed under %s",
  async (organizationLimit) => {
    let removed = false;
    const { wrap, calls } = fixture((request) => {
      if (request.method === "DELETE") {
        removed = true;
        return Response.json({ deleted: true });
      }
      return Response.json({
        permissions: removed ? [] : [stored],
        organizationLimit,
      });
    });
    const view = render(wrap(<PermissionList />));
    await view.findByText(/Antigravity/u);
    expect(view.getByText(offLine)).toBeTruthy();
    expect(
      view.getByText(messages.admin.toolHints.setByOrganization),
    ).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: /Remove.*Antigravity/u }));
    await waitFor(() => expect(view.container.textContent).toBe(""));
    expect(calls).toEqual([
      `GET ${path}`,
      `DELETE ${path}/${stored.id}`,
      `GET ${path}`,
    ]);
  },
);
test("a read error offers retry and a failed removal leaves the permission visible", async () => {
  let unavailable = true;
  const removal = Promise.withResolvers<Response>();
  const { wrap, calls } = fixture(async (request) => {
    if (request.method === "DELETE") {
      return await removal.promise;
    }
    if (unavailable) {
      return Response.json({}, { status: 503 });
    }
    return Response.json({ permissions: [stored], organizationLimit: "none" });
  });
  const view = render(wrap(<PermissionList />));
  await view.findByText(words.loadFailed);
  expect(view.getByText(listTitle)).toBeTruthy();
  unavailable = false;
  fireEvent.click(view.getByRole("button", { name: messages.common.tryAgain }));
  const remove = await view.findByRole("button", {
    name: /Remove.*Antigravity/u,
  });
  fireEvent.click(remove);
  await waitFor(() => expect(remove.getAttribute("aria-busy")).toBe("true"));
  fireEvent.click(remove);
  removal.resolve(Response.json({}, { status: 503 }));
  await view.findByText(words.removeFailed);
  expect(remove.hasAttribute("aria-busy")).toBe(false);
  expect(calls.filter((call) => call.startsWith("DELETE"))).toHaveLength(1);
  expect(view.getByText(/Antigravity/u)).toBeDefined();
});

test.each([
  { name: "organization limit", permission: null, session: true },
  {
    name: "older ask offering only session approval",
    permission: undefined,
    session: "only",
  },
] as const)(
  "$name keeps the run decision without storing anything",
  ({ permission, session }) => {
    const { view, answers, calls, id } = show(permission, session, () =>
      Response.json({}),
    );
    expect(view.queryByRole("button", { name: labels.alwaysAllow })).toBeNull();
    expect(
      view.queryByRole("button", { name: labels.allowOnce }) !== null,
    ).toBe(session !== "only");
    fireEvent.click(
      view.getByRole("button", { name: labels.allowInConversation }),
    );
    expect(answers).toEqual([`approve_for_session ${id}`]);
    expect(calls).toEqual([]);
  },
);
test.each([grant, null])(
  "the search keeps the program's reason with or without a standing offer (%j)",
  (permission) => {
    const reason = "Check the published schedule.";
    const { view } = show(
      permission,
      true,
      () => Response.json({}),
      "sent",
      reason,
    );
    expect(view.getByText(reason)).toBeDefined();
  },
);

const also = messages.chat.localRun.approvalAlsoAllowsInConversation;
test("a standing offer already describes the same harness search", () => {
  const { view } = show(
    grant,
    true,
    () => Response.json({}),
    "sent",
    null,
    searchScope("search_web"),
  );
  expect(view.queryByRole("list")).toBeNull();
  expect(view.getByRole("button", { name: labels.alwaysAllow })).toBeDefined();
});
test("other grants are named beside the standing offer", () => {
  const { view } = show(
    grant,
    true,
    () => Response.json({}),
    "sent",
    null,
    searchScope("search_web", "search_web_other"),
  );
  expect(view.getByRole("list", { name: also }).textContent).toContain(
    "search_web_other",
  );
  expect(view.queryByText("search_web")).toBeNull();
});
test("a name from the model cannot hide a scope entry", () => {
  const { view } = show(
    grant,
    true,
    () => Response.json({}),
    "sent",
    null,
    searchScope("search_web"),
    "agent",
  );
  expect(view.getByText("search_web")).toBeDefined();
});
test("without a standing offer even the matching grant stays", () => {
  const { view } = show(
    null,
    true,
    () => Response.json({}),
    "sent",
    null,
    searchScope("search_web"),
  );
  expect(
    view.getByRole("list", {
      name: messages.chat.localRun.approvalAlsoAllowsInConversation,
    }).textContent,
  ).toContain(messages.catalogue.toolNames.webSearch);
});
test("an unknown search scope stays visible", () => {
  const { view } = show(grant, true, () => Response.json({}), "sent", null, {
    type: "unknown",
  });
  expect(
    view.getByText(messages.chat.localRun.approvalScopeUnknown),
  ).toBeDefined();
});

test("a narrower rule never disappears with the search grant", () => {
  const scope: ChatLocalRunApprovalScope = {
    type: "known",
    paths: [],
    command: null,
    fields: [],
    lasting: null,
    grants: [{ type: "rule", name: "search_web", by: "approve_for_session" }],
  };
  const { view } = show(
    grant,
    true,
    () => Response.json({}),
    "sent",
    null,
    scope,
  );
  expect(view.getByRole("list", { name: also }).textContent).toContain(
    "search_web",
  );
});

test.each([
  { harness: "claude-code", name: "WebSearch", hidden: true },
  { harness: "claude-code", name: "websearch", hidden: false },
  { harness: "codex", name: "WebSearch", hidden: false },
  { harness: "antigravity", name: "search_Web", hidden: false },
] as const)(
  "$harness matches only its exact tool name ($name)",
  ({ harness, name, hidden }) => {
    const { view } = show(
      { ...grant, harness },
      true,
      () => Response.json({}),
      "sent",
      null,
      searchScope(name),
    );
    expect(view.queryByText(name) === null).toBe(hidden);
  },
);

test("always allowing a connected service's tool never stores the search permission", async () => {
  const { view, calls, answers, id } = show(
    grant,
    true,
    async ({ url }) => {
      if (!url.endsWith("/mcp/connections")) {
        return await Promise.withResolvers<never>().promise;
      }
      return Response.json({
        connections: [
          {
            connectorSlug: "registry",
            enabled: true,
            readOnlyExposedToolNames: [],
            writePolicy: "allow_writes",
          },
        ],
      });
    },
    "sent",
    null,
    searchScope(),
    "harness",
    false,
    "mcp__registry__send",
  );
  fireEvent.click(
    await view.findByRole("button", { name: labels.alwaysAllow }),
  );
  expect(answers).toEqual([`always ${id}`]);
  expect(calls).not.toContain(`POST ${path}`);
});
