import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { AvtWorkspaceView } from "@/lib/workspaces/view-layout";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { LoadSampleCaseButton } =
  await import("@/features/avt/load-sample-case-button");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { viewsOptions } = await import("@/lib/workspaces/queries/views");
const messages = (await import("@/i18n/langs/en.json")).default;

const originalFetch = globalThis.fetch;
const workspaceId = "00000000-0000-4000-8000-000000000021";
const listId = "00000000-0000-4000-8000-000000000022";
const view = {
  version: 1,
  id: "00000000-0000-4000-8000-000000000023",
  name: "Verification",
  position: 0,
  createdAt: "2026-10-01T12:00:00Z",
  layout: {
    version: 1,
    type: "avt",
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
    listId: null,
  },
} satisfies AvtWorkspaceView;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  mock.restore();
});
afterAll(unregisterDomEnvironment);

const refused = () =>
  Response.json({ message: "Internal error" }, { status: 500 });
const loaded = () =>
  Response.json({
    listId,
    documentEntityId: "00000000-0000-4000-8000-000000000024",
    fileFieldId: "00000000-0000-4000-8000-000000000025",
  });
const opened = () =>
  Response.json({ ...view, layout: { ...view.layout, listId } });

type Answers = { load: () => Response; open: () => Response };

/** The button with a server that answers the two writes as told. */
const renderButton = (answers: Answers) => {
  const notices = spyOn(stellaToast, "add").mockReturnValue("notice");
  const loads: Request[] = [];
  const opens: Request[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname.endsWith("/sample-case")) {
        loads.push(request);
        return answers.load();
      }
      opens.push(request);
      return answers.open();
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false },
      mutations: { retry: false },
    },
  });
  client.setQueryData(viewsOptions(workspaceId).queryKey, [view]);
  client.setQueryData(roleOptions.queryKey, "owner");
  const { getByRole } = render(
    <IntlProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-test",
            email: "reviewer@example.test",
            id: "user-test",
            image: null,
            name: "Reviewer",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <LoadSampleCaseButton view={view} workspaceId={workspaceId} />
        </AuthenticatedUserProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  const button = getByRole("button", { name: messages.avt.view.loadSample });
  const press = async (settled: () => void) => {
    fireEvent.click(button);
    await waitFor(settled);
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await waitFor(() => expect(isDisabledControl(button)).toBe(false));
  };
  return { loads, notices, opens, press };
};

test("a sample that was not loaded says so once and leaves the view alone", async () => {
  const { loads, notices, opens, press } = renderButton({
    load: refused,
    open: opened,
  });
  await press(() => expect(loads).toHaveLength(1));
  expect(notices.mock.calls).toMatchObject([
    [{ title: messages.avt.view.loadSampleFailed }],
  ]);
  expect(opens).toEqual([]);
});

test("a view that did not switch says so once, and a repeat opens the same list", async () => {
  const answers: Answers = { load: loaded, open: refused };
  const { notices, opens, press } = renderButton(answers);
  await press(() => expect(opens).toHaveLength(1));
  expect(notices.mock.calls).toMatchObject([
    [{ title: messages.errors.actionFailed }],
  ]);

  answers.open = opened;
  await press(() => expect(opens).toHaveLength(2));
  expect(notices.mock.calls).toHaveLength(1);
  expect(await opens.at(1)?.json()).toMatchObject({ layout: { listId } });
});
