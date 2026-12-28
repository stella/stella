import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { ok } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { MAX_ORGANIZATION_LETTERHEAD_BYTES } from "@stll/api-contract/organization-letterhead";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge/styles" });
const originalFetch = globalThis.fetch;
const router = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { DocumentDesignLibrary } = await import("./document-design-library");

afterEach(() => {
  cleanup();
  mock.restore();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const user = {
  activeOrganizationId: "org-1",
  email: "member@example.test",
  id: "member-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const mount = async (
  role: "owner" | "member",
  styleActions?: { onImport: () => void; onCreate: () => void },
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(roleOptions.queryKey, role);
  const routes = router.createRootRoute({
    component: () => (
      <DocumentDesignLibrary styles={[]} styleActions={styleActions} />
    ),
  });
  const app = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: ["/knowledge/styles"],
    }),
    isServer: false,
    routeTree: routes,
  });
  await app.load();
  render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <TooltipProvider>
            <router.RouterProvider router={app} />
          </TooltipProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  return client;
};

test("saved designs lead the library and their default is distinct from the default style", async () => {
  const { compose } = messages.styleSets;
  const name = "Commercial lease";
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/api/auth/get-session") {
        return Response.json({
          session: {
            userId: user.id,
            activeOrganizationId: user.activeOrganizationId,
          },
          user,
        });
      }
      if (path === "/v1/organization-settings/letterhead") {
        return Response.json({ configured: true, revision: "initial" });
      }
      expect(path).toBe("/v1/organization-settings/document-designs");
      return Response.json({
        configured: true,
        letterheads: [],
        designs: [
          {
            id: "f8016926-e953-4539-a3a1-206b954a942e",
            name,
            isDefault: true,
            options: {
              styleSetId: null,
              stationery: { type: "none" },
              body: "agreement",
              cover: false,
              contents: false,
              annex: false,
            },
          },
        ],
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = await mount("member");
  await screen.findByText(name);
  expect(
    screen
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent),
  ).toEqual([
    compose.paired,
    messages.folio.textFormattingGroup,
    compose.letterheads,
  ]);
  const [design, style] = screen.getAllByRole("listitem");
  ok(design && style);
  expect(
    within(design).getByText(messages.styleSets.defaultBadge),
  ).toBeTruthy();
  expect(within(style).getByText(messages.styleSets.defaultBadge)).toBeTruthy();
  client.clear();
});

test("the style menu distinguishes creating a set from importing a DOCX", async () => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        configured: false,
        designs: [],
        letterheads: [],
        revision: "initial",
      }),
    { preconnect: originalFetch.preconnect },
  );
  const actions: string[] = [];
  const client = await mount("owner", {
    onCreate: () => {
      actions.push("create");
    },
    onImport: () => {
      actions.push("import");
    },
  });
  const trigger = await screen.findByRole("button", {
    name: messages.styleSets.compose.addStyle,
  });
  for (const name of [
    messages.styleSets.editor.createTitle,
    messages.styleSets.import,
  ]) {
    fireEvent.keyDown(trigger, { key: "ArrowDown", code: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name }));
    await waitFor(() =>
      expect(trigger.getAttribute("aria-expanded")).toBe("false"),
    );
  }
  expect(actions).toEqual(["create", "import"]);
  client.clear();
});

test("a named letterhead is read back by a member and can only be removed when no design uses it", async () => {
  const { compose } = messages.styleSets;
  const name = "Proceedings";
  const id = "5512b419-8350-409d-aefa-d850cfbb9791";
  const writes: string[] = [];
  let stored = false;
  let inUse = true;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/api/auth/get-session") {
        return Response.json({
          session: {
            userId: user.id,
            activeOrganizationId: user.activeOrganizationId,
          },
          user,
        });
      }
      expect(request.headers.has("Idempotency-Key")).toBe(false);
      if (path === "/v1/organization-settings/letterhead") {
        return Response.json({ configured: false, revision: "initial" });
      }
      if (path === "/v1/organization-settings/document-designs/letterheads") {
        const body = init?.body;
        ok(body instanceof FormData);
        expect(body.get("name")).toBe(name);
        const file = body.get("file");
        ok(file instanceof File);
        expect(file.name).toBe("head.docx");
        writes.push(request.method);
        stored = true;
        return Response.json({ id });
      }
      expect(path).toBe("/v1/organization-settings/document-designs");
      if (request.method === "DELETE") {
        expect(await request.json()).toEqual({ type: "letterhead", id });
        writes.push(request.method);
        if (inUse) {
          return Response.json(
            { message: "In use", code: "conflict" },
            { status: 409 },
          );
        }
        stored = false;
        return Response.json({ id });
      }
      return Response.json({
        configured: false,
        designs: [],
        letterheads: stored ? [{ name, id }] : [],
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const owner = await mount("owner");
  const add = await screen.findByRole("button", {
    name: compose.addLetterhead,
  });
  const organizationRow = screen
    .getAllByRole("listitem")
    .find((row) => within(row).queryByText(messages.common.letterhead.title));
  ok(organizationRow);
  await within(organizationRow).findByRole("button", {
    name: messages.common.chooseFile,
  });
  fireEvent.click(add);
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(dialog.getByRole("textbox"), { target: { value: name } });
  fireEvent.click(
    dialog.getByRole("button", {
      name: `${messages.styleSets.sourceDocument} ${messages.common.chooseFile}`,
    }),
  );
  const picker = document.querySelector('input[type="file"]');
  ok(picker instanceof HTMLInputElement);
  fireEvent.change(picker, {
    target: {
      files: [new File(["fixture"], "head.docx", { type: DOCX_MIME_TYPE })],
    },
  });
  fireEvent.click(dialog.getByRole("button", { name: messages.common.save }));
  await screen.findByText(name);
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(writes).toEqual(["POST"]);
  cleanup();
  owner.clear();
  const member = await mount("member");
  await screen.findByText(name);
  expect(
    screen.queryByRole("button", { name: messages.common.actions }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: compose.addLetterhead }),
  ).toBeNull();
  cleanup();
  member.clear();
  const management = await mount("owner");
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.remove }),
  );
  const confirm = within(await screen.findByRole("alertdialog"));
  fireEvent.change(confirm.getByRole("textbox"), { target: { value: name } });
  const remove = confirm.getByRole("button", { name: messages.common.remove });
  fireEvent.click(remove);
  await waitFor(() => expect(writes).toEqual(["POST", "DELETE"]));
  await waitFor(() => expect(isDisabledControl(remove)).toBe(false));
  expect(screen.getByRole("alertdialog")).toBeTruthy();
  inUse = false;
  fireEvent.click(remove);
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  await waitFor(() => expect(screen.queryByText(name) === null).toBe(true));
  expect(writes).toEqual(["POST", "DELETE", "DELETE"]);
  cleanup();
  management.clear();
});

test("the organization's letterhead refuses a file over the limit and stays in reach when the designs cannot be read", async () => {
  const writes: string[] = [];
  let readable = false;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method !== "GET") {
        writes.push(path);
      }
      if (path === "/v1/organization-settings/letterhead" && readable) {
        return Response.json({ configured: true, revision: "initial" });
      }
      return Response.json({ message: "Unavailable" }, { status: 503 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = await mount("owner");
  const row = async () => {
    const title = await screen.findByText(messages.common.letterhead.title);
    const item = title.closest("li");
    ok(item);
    return within(item);
  };
  await (await row()).findByRole("alert");
  readable = true;
  fireEvent.click(
    (await row()).getByRole("button", { name: messages.common.retry }),
  );
  await (await row()).findByText(messages.styleSets.defaultBadge);
  const replace = (await row()).getByRole("button", {
    name: messages.common.actions,
  });
  expect(
    (await row()).queryByText(messages.common.letterhead.description),
  ).toBeNull();
  await waitFor(() => expect(isDisabledControl(replace)).toBe(false));
  fireEvent.keyDown(replace, { key: "ArrowDown", code: "ArrowDown" });
  await screen.findByRole("menuitem", { name: messages.common.remove });
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: messages.common.letterhead.replace,
    }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByText(messages.common.letterhead.description);
  fireEvent.click(
    dialog.getByRole("button", { name: messages.common.chooseFile }),
  );
  const picker = document.querySelector('input[type="file"]');
  ok(picker instanceof HTMLInputElement);
  const file = new File(["fixture"], "head.docx", { type: DOCX_MIME_TYPE });
  Object.defineProperty(file, "size", {
    value: MAX_ORGANIZATION_LETTERHEAD_BYTES + 1,
  });
  const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
  fireEvent.change(picker, { target: { files: [file] } });
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(writes).toEqual([]);
  client.clear();
});

test("a letterhead can be removed while the saved designs could not be read again", async () => {
  const name = "Proceedings";
  let readable = true;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(new Request(input, init).url).pathname;
      if (path === "/v1/organization-settings/letterhead") {
        return Response.json({ configured: false, revision: "initial" });
      }
      return readable
        ? Response.json({
            configured: false,
            designs: [],
            letterheads: [{ name, id: "5512b419-8350-409d-aefa-d850cfbb9791" }],
          })
        : Response.json({ message: "Unavailable" }, { status: 503 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = await mount("owner");
  await screen.findByText(name);
  readable = false;
  await act(async () => await client.refetchQueries());
  await screen.findByText(name);
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.remove }),
  );
  const question = within(await screen.findByRole("alertdialog"));
  expect(
    question.getByText(messages.styleSets.compose.removeLetterhead),
  ).toBeDefined();
  cleanup();
  client.clear();
});
