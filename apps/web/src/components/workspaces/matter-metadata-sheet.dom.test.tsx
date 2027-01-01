import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
const originalUrl = import.meta.env["VITE_API_URL"];
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const writes: unknown[] = [];
type Answer = "refused" | "stored";
let answer = Promise.withResolvers<Answer>();
const holdAnswer = () => {
  answer = Promise.withResolvers<Answer>();
  return answer;
};
/** Every save is refused at once, unless a test holds the answer. */
const refuseAtOnce = () => holdAnswer().resolve("refused");
refuseAtOnce();
// Only the seeded matters are read; every other request is refused.
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (
      request.method === "POST" &&
      new URL(request.url).pathname === "/v1/workspaces/matter-one"
    ) {
      writes.push(await request.json());
      return (await answer.promise) === "stored"
        ? Response.json(null)
        : Response.json({ message: "Unavailable" }, { status: 400 });
    }
    return Response.json({ message: "No session" }, { status: 401 });
  },
  { preconnect: () => undefined },
);

const { useState } = await import("react");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { workspacesKeys } = await import("@/lib/workspaces/queries");
const { pageWorkUnderWay } = await import("@/lib/account/page-work");
const { openWorkNow } = await import("@/hooks/open-work");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { MatterMetadataPanel } = await import("./matter-metadata-sheet");

afterEach(() => {
  cleanup();
  mock.restore();
  writes.length = 0;
  refuseAtOnce();
});
afterAll(async () => {
  cleanup();
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) {
    Reflect.deleteProperty(import.meta.env, "VITE_API_URL");
  } else {
    Object.assign(import.meta.env, { VITE_API_URL: originalUrl });
  }
  await unregisterDomEnvironment();
});

// What the panel and the sections beside it read from the matter.
const matter = (name: string, reference: string) => ({
  client: null,
  leadUserId: null,
  name,
  reference,
  stampedVersionCount: 0,
  visibility: "all_members",
});

const mountMatters = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData(
    workspacesKeys.byId("matter-one"),
    matter("Lease", "L-1"),
  );
  queryClient.setQueryData(
    workspacesKeys.byId("matter-two"),
    matter("Merger", "M-2"),
  );
  const Harness = () => {
    const [workspaceId, setWorkspaceId] = useState("matter-one");
    return (
      <>
        <button
          data-testid="show-matter-two"
          onClick={() => setWorkspaceId("matter-two")}
          type="button"
        />
        <MatterMetadataPanel workspaceId={workspaceId} />
      </>
    );
  };
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: router.createRootRoute({ component: Harness }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: "test-org",
          email: "member@example.test",
          id: "member",
          image: null,
          name: "Member",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <TooltipProvider>
            <router.RouterProvider router={appRouter} />
          </TooltipProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  const nameInput = () => {
    const input = view.container.querySelector("input");
    if (input === null) {
      throw new TypeError("no name field");
    }
    return input;
  };
  // Hidden, the field is either gone or under a host that is not displayed.
  const nameShown = () => {
    const input = view.container.querySelector("input");
    let node: HTMLElement | null = input;
    while (node !== null) {
      if (node.style.display === "none") {
        return false;
      }
      node = node.parentElement;
    }
    return input !== null;
  };
  const nameValue = () =>
    view.container.querySelector("input")?.value ?? "(no field)";
  return { nameInput, nameShown, nameValue, queryClient, view };
};

test("matter edits survive refused writes and failed reads until the user switches matters", async () => {
  const notices = spyOn(stellaToast, "add").mockReturnValue("notice");
  const { nameInput, nameShown, nameValue, queryClient, view } = mountMatters();

  await waitFor(() => {
    expect(nameValue()).toBe("Lease");
  });

  // Untouched, a refetched name comes through.
  await act(async () => {
    queryClient.setQueryData(
      workspacesKeys.byId("matter-one"),
      matter("Lease renewal", "L-1"),
    );
  });
  await waitFor(() => {
    expect(nameValue()).toBe("Lease renewal");
  });

  // Edited, the draft stays over a refetch.
  fireEvent.change(nameInput(), { target: { value: "Draft name" } });
  await act(async () => {
    queryClient.setQueryData(
      workspacesKeys.byId("matter-one"),
      matter("Lease renewal 2", "L-1"),
    );
  });
  await waitFor(() => {
    expect(nameValue()).toBe("Draft name");
  });

  // A background refetch that fails keeps the form, and the draft, on screen.
  await act(async () => {
    queryClient
      .getQueryCache()
      .find({ queryKey: workspacesKeys.byId("matter-one") })
      ?.setState({ error: new Error("offline"), status: "error" });
  });
  await waitFor(() => {
    expect(
      queryClient.getQueryState(workspacesKeys.byId("matter-one"))?.status,
    ).toBe("error");
  });
  expect(nameShown()).toBe(true);
  expect(nameValue()).toBe("Draft name");
  await act(async () => {
    queryClient.setQueryData(
      workspacesKeys.byId("matter-one"),
      matter("Lease renewal 3", "L-1"),
    );
  });
  await waitFor(() => {
    expect(nameValue()).toBe("Draft name");
  });

  fireEvent.blur(nameInput());
  await waitFor(() => {
    expect(writes).toEqual([{ name: "Draft name" }]);
    expect(queryClient.isMutating()).toBe(0);
  });
  expect(nameValue()).toBe("Draft name");

  await waitFor(() =>
    expect(nameInput().getAttribute("aria-invalid")).toBe("true"),
  );
  const nameErrorId = nameInput().getAttribute("aria-describedby");
  expect(nameErrorId).toBeTruthy();
  expect(
    nameErrorId !== null
      ? view.container.querySelector(`[id="${nameErrorId}"]`)?.textContent
      : null,
  ).toBe(messages.errors.actionFailed);

  const reference = view.getByPlaceholderText(
    messages.workspaces.referencePlaceholder,
  );
  fireEvent.change(reference, { target: { value: "L-2" } });
  fireEvent.blur(reference);
  await waitFor(() => {
    expect(writes).toEqual([{ name: "Draft name" }, { reference: "L-2" }]);
    expect(queryClient.isMutating()).toBe(0);
  });
  await waitFor(() =>
    expect(reference.getAttribute("aria-invalid")).toBe("true"),
  );
  const referenceErrorId = reference.getAttribute("aria-describedby");
  expect(referenceErrorId).toBeTruthy();
  expect(
    referenceErrorId !== null
      ? view.container.querySelector(`[id="${referenceErrorId}"]`)?.textContent
      : null,
  ).toBe(messages.errors.actionFailed);
  expect(view.getByDisplayValue("L-2")).toBe(reference);
  expect(nameValue()).toBe("Draft name");

  // Editing a failed field clears its local error state and message.
  fireEvent.change(nameInput(), { target: { value: "Draft name 2" } });
  expect(nameInput().getAttribute("aria-invalid")).toBe("false");
  expect(nameInput().getAttribute("aria-describedby")).toBeNull();
  fireEvent.change(reference, { target: { value: "L-3" } });
  expect(reference.getAttribute("aria-invalid")).toBe("false");
  expect(reference.getAttribute("aria-describedby")).toBeNull();

  // The fields said it; a refusal that comes once they are gone is a notice.
  expect(notices).not.toHaveBeenCalled();
  const late = holdAnswer();
  fireEvent.blur(nameInput());
  await waitFor(() => expect(writes).toHaveLength(3));

  // Another matter starts from its own saved name.
  fireEvent.click(view.getByTestId("show-matter-two"));
  await waitFor(() => {
    expect(nameValue()).toBe("Merger");
    expect(view.getByDisplayValue("M-2")).toBeDefined();
  });
  late.resolve("refused");
  await waitFor(() => expect(notices).toHaveBeenCalledTimes(1));
  expect(nameInput().getAttribute("aria-invalid")).not.toBe("true");
  view.unmount();
  queryClient.clear();
});

const unsaved = () => [
  isTypedTextHeld(),
  openWorkNow().some((work) => work.isUnsaved()),
];
type Matters = ReturnType<typeof mountMatters>;
const SAVED_FIELDS = [
  {
    name: "a matter's name",
    label: messages.common.name,
    stored: matter("Typed", "L-1"),
  },
  {
    name: "a matter's reference number",
    label: messages.workspaces.reference,
    stored: matter("Lease", "Typed"),
  },
];
const typeInto = async ({ view }: Matters, label: string) => {
  const field = await view.findByRole("textbox", { name: label });
  expect(unsaved()).toEqual([false, false]);
  fireEvent.change(field, { target: { value: "Typed" } });
  return field;
};

for (const { name, label, stored } of SAVED_FIELDS) {
  test(`${name} counts as unsaved until the server has stored it`, async () => {
    const matters = mountMatters();
    const { queryClient, view } = matters;
    const first = holdAnswer();
    const field = await typeInto(matters, label);
    expect(unsaved()).toEqual([true, true]);
    fireEvent.blur(field);
    // Before the request goes out: a sign-out now waits for the save.
    expect([...pageWorkUnderWay()]).toEqual(["write"]);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(unsaved()).toEqual([true, true]);
    first.resolve("refused");
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(view.getByDisplayValue("Typed")).toBe(field);
    expect(unsaved()).toEqual([true, true]);

    const second = holdAnswer();
    fireEvent.blur(field);
    await waitFor(() => expect(writes).toHaveLength(2));
    second.resolve("stored");
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    await waitFor(() => expect(unsaved()).toEqual([false, false]));
    view.unmount();
    queryClient.clear();
  });

  test(`${name} is no longer unsaved once a fresh read holds its text`, async () => {
    const matters = mountMatters();
    const { queryClient, view } = matters;
    const field = await typeInto(matters, label);
    fireEvent.blur(field);
    await waitFor(() => expect(writes).toHaveLength(1));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(unsaved()).toEqual([true, true]);
    await act(async () => {
      queryClient.setQueryData(workspacesKeys.byId("matter-one"), stored);
    });
    await waitFor(() => expect(unsaved()).toEqual([false, false]));
    view.unmount();
    queryClient.clear();
  });
}

test("a matter stored with spaces around its name and number is not unsaved", async () => {
  const { queryClient, view } = mountMatters();
  await act(async () => {
    queryClient.setQueryData(
      workspacesKeys.byId("matter-one"),
      matter("Lease ", " L-1"),
    );
  });
  for (const { label } of SAVED_FIELDS) {
    const field = await view.findByRole("textbox", { name: label });
    expect(unsaved()).toEqual([false, false]);
    fireEvent.focus(field);
    fireEvent.blur(field);
  }
  expect(queryClient.isMutating()).toBe(0);
  view.unmount();
  queryClient.clear();
});

test("a reference number counts as unsaved while its question is open", async () => {
  const matters = mountMatters();
  const { queryClient, view } = matters;
  queryClient.setQueryData(workspacesKeys.byId("matter-one"), {
    ...matter("Lease", "L-1"),
    stampedVersionCount: 2,
  });
  const field = await typeInto(matters, messages.workspaces.reference);
  fireEvent.blur(field);
  const cancel = await view.findByRole("button", {
    name: messages.common.cancel,
  });
  expect(unsaved()).toEqual([true, true]);
  fireEvent.click(cancel);
  await waitFor(() => expect(unsaved()).toEqual([false, false]));
  expect(writes).toEqual([]);
  view.unmount();
  queryClient.clear();
});
