import { GlobalRegistrator } from "@happy-dom/global-registrator";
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

import type { DraftVerification } from "@stll/api-contract/chat-draft-verification";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { RegisteredChatUIToolCallPart } from "@/components/chat/chat-ui-tools";
import type {
  CreateDocumentDestination,
  NeedsMatterMatter,
} from "@/components/chat/needs-matter-card";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
let fetch: Mock<typeof globalThis.fetch>;
const { act } = await import("react");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { queryView } = await import("@/lib/query-view.logic");
const { ChatMattersContext } = await import("./chat-matters-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { letterheadOptions } = await import("@/queries/organization-settings");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { NeedsMatterCard } = await import("./needs-matter-card");

const clients: InstanceType<typeof QueryClient>[] = [];
beforeEach(() => {
  fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json({}), {
      preconnect: globalThis.fetch.preconnect,
    }),
  );
});

afterEach(() => {
  mock.restore();
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  fetch.mockRestore();
  await unregisterDomEnvironment();
});

const part = {
  type: "tool-call",
  name: "create-document",
  id: "draft-tool",
  state: "complete",
  arguments: "{}",
  input: { name: "Draft", source: "@doc kind=other locale=en page=A4" },
  output: { success: true, destination: "draft", fileName: "Draft.docx" },
} satisfies RegisteredChatUIToolCallPart;

const matter = {
  id: "matter-1",
  name: "Matter one",
  color: null,
  client: null,
} satisfies NeedsMatterMatter;
const queryKey = ["needs-matter-picker-test"];

const mountPicker = (
  queryFn: () => Promise<NeedsMatterMatter[]>,
  cached?: NeedsMatterMatter[],
  shownPart: Parameters<typeof NeedsMatterCard>[0]["part"] = part,
  onResolve?: Parameters<typeof NeedsMatterCard>[0]["onResolve"],
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData(
    letterheadOptions({ organizationId: "org-1", userId: "user-1" }).queryKey,
    { configured: onResolve !== undefined, revision: "a".repeat(64) },
  );
  if (cached) {
    client.setQueryData(queryKey, cached);
  }
  const Picker = () => {
    const query = useQuery({ queryKey, queryFn });
    const value = {
      createDocumentMattersView: queryView(query),
    };
    return (
      <ChatMattersContext value={value}>
        <NeedsMatterCard
          part={shownPart}
          onResolve={onResolve ?? (() => {})}
          onOpenCreated={() => {}}
        />
      </ChatMattersContext>
    );
  };
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-1",
            email: "member@example.test",
            id: "user-1",
            image: null,
            name: "Member",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <Picker />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

test("failed matter reads show retry instead of the empty matter message, then recover", async () => {
  const pending = Promise.withResolvers<NeedsMatterMatter[]>();
  let calls = 0;
  const view = mountPicker(async () => {
    calls += 1;
    return calls === 1 ? pending.promise : Promise.resolve([matter]);
  });
  expect(view.getByText(messages.common.loading)).toBeDefined();
  await act(async () => pending.reject(new Error("matter read failed")));
  await waitFor(() => expect(view.queryByRole("alert") === null).toBe(false));
  expect(view.queryByText(messages.inspector.matterPicker.empty)).toBeNull();
  fireEvent.click(view.getByRole("button", { name: messages.common.retry }));
  await waitFor(() =>
    expect(view.getByRole("button", { name: matter.name })).toBeDefined(),
  );
  expect(calls).toBe(2);
  expect(view.queryByRole("alert")).toBeNull();
});

test("failed matter refetches keep cached choices and a retry notice", async () => {
  const pending = Promise.withResolvers<NeedsMatterMatter[]>();
  const view = mountPicker(async () => pending.promise, [matter]);
  expect(view.getByRole("button", { name: matter.name })).toBeDefined();
  await act(async () => pending.reject(new Error("matter refetch failed")));
  await waitFor(() => expect(view.queryByRole("alert") === null).toBe(false));
  expect(view.getByRole("button", { name: matter.name })).toBeDefined();
  expect(
    view.getByRole("button", { name: messages.common.retry }),
  ).toBeDefined();
  expect(view.queryByText(messages.inspector.matterPicker.empty)).toBeNull();
});

test("a search that misses under a failed refetch still names the query", async () => {
  const pending = Promise.withResolvers<NeedsMatterMatter[]>();
  const view = mountPicker(async () => pending.promise, [matter]);
  await act(async () => pending.reject(new Error("matter refetch failed")));
  await waitFor(() => expect(view.queryByRole("alert") === null).toBe(false));

  await act(async () => {
    fireEvent.change(view.getByRole("searchbox"), {
      target: { value: "  xyz " },
    });
  });

  const missLine = messages.search.noResults.replace("{query}", () => "xyz");
  await waitFor(() => expect(view.queryByText(missLine) === null).toBe(false));
  expect(view.queryByRole("button", { name: matter.name })).toBeNull();
  expect(
    view.getByRole("button", { name: messages.common.retry }),
  ).toBeDefined();
});

test("a successful zero-matter read shows the empty matter message", async () => {
  const view = mountPicker(async () => []);
  await waitFor(() =>
    expect(
      view.queryByText(messages.inspector.matterPicker.empty) === null,
    ).toBe(false),
  );
  expect(view.queryByRole("alert")).toBeNull();
});

test("a failed refetch of a cached empty matter list still shows retry", async () => {
  const pending = Promise.withResolvers<NeedsMatterMatter[]>();
  const view = mountPicker(async () => pending.promise, []);
  expect(view.getByText(messages.inspector.matterPicker.empty)).toBeDefined();
  await act(async () =>
    pending.reject(new Error("empty matter refetch failed")),
  );
  await waitFor(() => expect(view.queryByRole("alert") === null).toBe(false));
  expect(view.queryByText(messages.inspector.matterPicker.empty)).toBeNull();
  expect(
    view.getByRole("button", { name: messages.common.retry }),
  ).toBeDefined();
});

const fixableFinding = {
  kind: "date",
  fixability: "fixable",
  problem: "The recital date differs from the source agreement.",
  sourceQuote: "dated 3 March 2026",
  draftQuote: "dated 3 April 2026",
} as const;
const needsUserFinding = {
  kind: "other",
  fixability: "needs_user",
  problem: "The sources name no governing law for the new agreement.",
  sourceQuote: "",
  draftQuote: "[[governing law]]",
} as const;

/** The draft card for a draft whose result carries `verification`. */
const mountCheckedDraft = (verification?: DraftVerification) =>
  mountPicker(async () => [matter], [matter], {
    ...part,
    output: {
      ...part.output,
      ...(verification === undefined ? {} : { verification }),
    },
  });

const checkLine = (view: ReturnType<typeof mountPicker>) =>
  view.container.querySelector("[data-draft-verification]");

test("a draft the check could not run on says so on its card", () => {
  const view = mountCheckedDraft({ status: "failed", reason: "timeout" });
  expect(view.getByRole("status").textContent).toBe(
    messages.chat.createDocument.verification.failed,
  );
});

test("a draft the check sent back for revision shows a quiet line", () => {
  const view = mountCheckedDraft({
    status: "revised",
    findings: [fixableFinding, needsUserFinding],
  });
  expect(checkLine(view)?.textContent).toBe(
    messages.chat.createDocument.verification.revised,
  );
  expect(view.queryByRole("status")).toBeNull();
});

test("a draft with points for the user counts them", () => {
  const view = mountCheckedDraft({
    status: "needs_user",
    findings: [needsUserFinding, needsUserFinding],
  });
  expect(checkLine(view)?.textContent).toBe(
    "Checked against the sources. 2 points need your decision.",
  );
});

test("a draft that passed the check carries a subtle mark", () => {
  const view = mountCheckedDraft({ status: "passed" });
  expect(checkLine(view)?.textContent).toBe(
    messages.chat.createDocument.verification.passed,
  );
});

test.each([
  ["stored before the check", undefined],
  [
    "the check did not apply to",
    { status: "not_applicable", reason: "round_used" },
  ],
] as const)("a draft %s shows no check line", (_name, verification) => {
  const view = mountCheckedDraft(verification);
  expect(
    view.getByText(messages.chat.createDocument.headerReady),
  ).toBeDefined();
  expect(checkLine(view)).toBeNull();
});

test("draft download and matter filing share one choice; a new toggle resets the prepared output", async () => {
  const destinations: CreateDocumentDestination[] = [];
  const view = mountPicker(
    async () => [matter],
    [matter],
    part,
    (_, destination) => {
      destinations.push(destination);
    },
  );
  const control = view.getByRole("switch", {
    name: messages.common.letterhead.use,
  });
  const download = view.getByRole("button", { name: messages.common.download });
  const submit = view.getByRole("button", {
    name: messages.chat.createDocument.continue,
  });
  expect(control.getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    fireEvent.click(download);
  });
  expect(destinations.at(0)?.type).toBe("download");
  expect(typeof destinations.at(0)?.letterhead).toBe("function");
  fireEvent.click(view.getByRole("button", { name: matter.name }));
  await act(async () => {
    fireEvent.click(submit);
  });
  expect(destinations.at(1)?.type).toBe("matter");
  expect(destinations.at(1)?.letterhead).toBe(destinations.at(0)?.letterhead);
  fireEvent.click(control);
  await waitFor(() =>
    expect(control.getAttribute("aria-checked")).toBe("false"),
  );
  await act(async () => {
    fireEvent.click(submit);
  });
  expect(destinations.at(2)?.letterhead).toBeNull();
  fireEvent.click(control);
  await act(async () => {
    fireEvent.click(download);
  });
  expect(typeof destinations.at(3)?.letterhead).toBe("function");
  expect(destinations.at(3)?.letterhead).not.toBe(
    destinations.at(0)?.letterhead,
  );
});
