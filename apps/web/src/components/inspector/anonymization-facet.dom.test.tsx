import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, Result } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, focusManager } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { useInspectorAnonymizationStore } =
  await import("./inspector-anonymization-store");
const { AnonymizedExportNotice } = await import("./anonymized-export-notice");
const { useInspectorCommandStore } = await import("./inspector-command-store");
const { AnonymizationFacet } = await import("./anonymization-facet");
const { stellaToast } = await import("@stll/ui/toast");

afterEach(() => {
  cleanup();
  useInspectorCommandStore.getState().clearPendingPdfPageScroll();
  globalThis.fetch = originalFetch;
  useInspectorAnonymizationStore.setState(
    useInspectorAnonymizationStore.getInitialState(),
  );
});

const renderNotice = (pdfTabId: string | null, pageNumbers = [2, 3, 5]) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnonymizedExportNotice
        blockedPages={{ pageCount: 5, pageNumbers }}
        pdfTabId={pdfTabId}
        disabledReason={undefined}
        onBlackout={() => panic("unexpected download")}
      />
    </IntlProvider>,
  );

test("blocked page ranges jump to the first affected page in the exporting PDF", async () => {
  const view = await act(async () => renderNotice(FIELD));
  expect(view.getByRole("alert").textContent).toContain(
    messages.inspector.anonymization.blackoutHint,
  );
  expect(view.getAllByRole("button")).toHaveLength(3);
  fireEvent.click(view.getByRole("button", { name: "pp. 2–3" }));
  expect(useInspectorCommandStore.getState().pendingPdfPageScroll).toEqual({
    tabId: FIELD,
    pageNumber: 2,
  });
  fireEvent.click(view.getByRole("button", { name: "p. 5" }));
  expect(useInspectorCommandStore.getState().pendingPdfPageScroll).toEqual({
    tabId: FIELD,
    pageNumber: 5,
  });
});

test("a document with no printable pages offers no blackout download", async () => {
  const view = await act(async () => renderNotice(null, [1, 2, 3, 4, 5]));
  expect(view.queryByRole("button")).toBeNull();
  expect(view.getByRole("alert").textContent).toContain(
    messages.inspector.anonymization.unsupportedVisualContent,
  );
});

test("a Word printout lists the same pages without PDF navigation", async () => {
  const view = await act(async () => renderNotice(null));
  expect(view.getAllByRole("button")).toHaveLength(1);
  expect(view.getByRole("button").textContent).toContain(
    messages.inspector.anonymization.blackoutAction,
  );
  expect(view.getByRole("alert").textContent).toContain("pp. 2–3");
  expect(view.getByRole("alert").textContent).toContain("p. 5");
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const FIELD = "active";

const mountTerms = ({
  exceptions = [],
  entityId = "document",
  matches = [],
  entries = [],
  refuseMask,
}: {
  exceptions?: readonly unknown[];
  entityId?: string | null;
  matches?: readonly { surface: string; label: string }[];
  entries?: readonly { id: string; canonical: string; label: string }[];
  /** Answers the search for the organization's terms while it returns one. */
  refuseMask?: () => Response | undefined;
} = {}) => {
  const removed: string[] = [];
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { gcTime: 0 },
    },
  });
  const writes: unknown[] = [];
  const first = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const request = new Request(input, init);
      if (
        request.method === "PUT" &&
        request.url.endsWith("/anonymization-terms")
      ) {
        writes.push(await request.json());
        if (writes.length === 1) {
          return await first.promise;
        }
        return Response.json({ inserted: 1 });
      }
      const path = new URL(request.url).pathname;
      if (path === "/v1/files/workspace/document-mask/active") {
        const refusal = refuseMask?.();
        if (refusal !== undefined) {
          return refusal;
        }
        return Response.json({
          matches,
          textSha256: matches.length ? "a".repeat(64) : null,
        });
      }
      if (path.endsWith("/anonymization-allowlist")) {
        if (request.method === "PUT") {
          writes.push(await request.json());
          return Response.json({ inserted: 1 });
        }
        return Response.json({ entries: exceptions });
      }
      if (request.method === "DELETE") {
        removed.push(path);
        return Response.json({ deleted: 1 });
      }
      return Response.json({ entries });
    },
    { preconnect: originalFetch.preconnect },
  );
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AnonymizationFacet
            activeFieldId={FIELD}
            workspaceId="workspace"
            entityId={entityId}
          />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const input = view.getByPlaceholderText(
    messages.inspector.anonymization.addPlaceholder,
  );
  if (!(input instanceof HTMLInputElement) || !input.form) {
    return panic("Expected a term input inside the add form");
  }
  const form = input.form;
  const select = (text: string) => {
    act(() => {
      useInspectorAnonymizationStore
        .getState()
        .publishDocumentTextSelection(FIELD, text);
    });
    expect(input.value).toBe(text);
  };
  const submit = () => fireEvent.submit(form);
  const settle = async (response = Response.json({ inserted: 1 })) => {
    await waitFor(() => expect(input.disabled).toBe(true));
    await act(async () => {
      first.resolve(response);
      await first.promise;
    });
    await waitFor(() => expect(input.disabled).toBe(false));
  };
  const addFromMenu = (text: string) => {
    const add =
      useInspectorAnonymizationStore.getState().selectionActions.get(FIELD) ??
      panic("Expected the active document menu to be registered");
    act(() => add(text));
  };
  const openPeople = async (detected = true) => {
    act(() => {
      const store = useInspectorAnonymizationStore.getState();
      if (detected) {
        store.publishAnonymizationMatches(FIELD, {
          totalMatches: 1,
          countByCanonical: new Map([["Maya Ellis", 1]]),
          labelByCanonical: new Map([["Maya Ellis", "person"]]),
        });
      }
      store.markAnonymizationPipelineRan(FIELD);
    });
    const group = await view.findByRole("button", { name: /Person/u });
    if (group.getAttribute("aria-expanded") === "false") {
      fireEvent.click(group);
    }
  };
  return {
    client,
    input,
    select,
    submit,
    settle,
    writes,
    addFromMenu,
    view,
    openPeople,
    removed,
  };
};

test.each(["during", "after"])(
  "an export refused %s a rescan identifies the blocked pages",
  async (timing) => {
    const download = await import("./anonymized-file-download");
    const { UnsupportedAnonymizedExportError } =
      await import("@/lib/pdf/anonymized-export-errors");
    const finish = Promise.withResolvers<undefined>();
    const attempt = spyOn(
      download,
      "downloadAnonymizedFile",
    ).mockImplementation(async () => {
      await finish.promise;
      return Result.err(
        new UnsupportedAnonymizedExportError({
          message: "Unsupported page",
          pageNumbers: [5],
          pageCount: 6,
        }),
      );
    });
    try {
      mountTerms();
      const store = useInspectorAnonymizationStore.getState();
      act(() => store.markAnonymizationPipelineRan(FIELD));
      const button = screen.getByRole("button", {
        name: messages.inspector.anonymization.downloadAction,
      });
      await waitFor(() =>
        expect(button.getAttribute("aria-disabled")).not.toBe("true"),
      );
      await act(async () => {
        fireEvent.click(button);
      });
      await waitFor(() => expect(attempt).toHaveBeenCalledTimes(1));
      act(() => store.markAnonymizationPipelineStarted(FIELD));
      if (timing === "after") {
        act(() => store.markAnonymizationPipelineRan(FIELD));
      }
      await act(async () => {
        finish.resolve(undefined);
        await finish.promise;
      });
      expect((await screen.findByRole("alert")).textContent).toContain("p. 5");
      const confirm = screen.getByRole("button", {
        name: messages.inspector.anonymization.blackoutAction,
      });
      expect(
        attempt.mock.calls.at(0)?.at(0)?.confirmedBlackout,
      ).toBeUndefined();
      if (timing === "during") {
        expect(confirm.getAttribute("aria-disabled")).toBe("true");
        fireEvent.click(confirm);
        expect(attempt).toHaveBeenCalledTimes(1);
        act(() => store.markAnonymizationPipelineRan(FIELD));
        expect(screen.getByRole("alert").textContent).toContain("p. 5");
      }
      await act(async () => {
        fireEvent.click(confirm);
      });
      await waitFor(() => expect(attempt).toHaveBeenCalledTimes(2));
      expect(attempt.mock.calls.at(1)?.at(0)).toMatchObject({
        fieldId: FIELD,
        confirmedBlackout: { pageNumbers: [5], pageCount: 6 },
      });
    } finally {
      finish.resolve(undefined);
      attempt.mockRestore();
    }
  },
);

test("a term saved from the document menu keeps the next selection available for submission", async () => {
  const { input, select, submit, settle, writes, addFromMenu } = mountTerms();
  select("First term");
  addFromMenu("First term");
  await waitFor(() =>
    expect(writes).toEqual([
      { entries: [{ canonical: "First term", label: "misc" }] },
    ]),
  );
  select("Next term");
  await settle();
  expect(input.value).toBe("Next term");
  submit();
  await waitFor(() => expect(input.value).toBe(""));
  expect(writes).toEqual([
    { entries: [{ canonical: "First term", label: "misc" }] },
    { entries: [{ canonical: "Next term", label: "misc" }] },
  ]);
});

test("reselecting the same text creates a fresh draft during a form submission", async () => {
  const { input, select, submit, settle, writes } = mountTerms();
  select("Same term");
  submit();
  await waitFor(() => expect(writes).toHaveLength(1));
  select("Another term");
  select("Same term");
  await settle();
  expect(input.value).toBe("Same term");
});

test("the menu saves its captured range without clearing a different typed term", async () => {
  const { input, addFromMenu, settle, writes } = mountTerms();
  fireEvent.change(input, { target: { value: "Typed term" } });
  addFromMenu("Captured term");
  await settle();
  expect(writes).toEqual([
    { entries: [{ canonical: "Captured term", label: "misc" }] },
  ]);
  expect(input.value).toBe("Typed term");
});

test("a refused save retains the term until a corrected retry succeeds", async () => {
  const { input, select, submit, settle, writes } = mountTerms();
  select("Original term");
  submit();
  await settle(Response.json({ message: "Invalid term" }, { status: 400 }));
  expect(input.value).toBe("Original term");
  fireEvent.change(input, { target: { value: "Corrected term" } });
  submit();
  await waitFor(() => expect(input.value).toBe(""));
  expect(writes).toEqual([
    { entries: [{ canonical: "Original term", label: "misc" }] },
    { entries: [{ canonical: "Corrected term", label: "misc" }] },
  ]);
});

const term = { canonical: "Maya Ellis", label: "person" };
test("observed organization terms stay read-only across detections and exceptions while matter terms can be removed", async () => {
  const { view, removed } = mountTerms({
    matches: [
      { surface: "MAYA  ELLIS", label: "person" },
      { surface: "OAK COURT", label: "misc" },
    ],
    exceptions: [
      {
        canonical: "Oak Court",
        label: "misc",
        id: "ignored",
        workspaceId: "workspace",
        entityId: "document",
      },
    ],
    entries: [{ id: "local", canonical: "Lease team", label: "misc" }],
  });
  act(() => {
    const store = useInspectorAnonymizationStore.getState();
    store.publishAnonymizationMatches(FIELD, {
      totalMatches: 2,
      countByCanonical: new Map([
        [term.canonical, 1],
        ["Lease team", 1],
      ]),
      labelByCanonical: new Map([
        [term.canonical, term.label],
        ["Lease team", "misc"],
      ]),
    });
    store.markAnonymizationPipelineRan(FIELD);
  });
  await view.findByText("Matching workspace terms (1)");
  view.getByRole("heading", {
    name: "Organization terms in this document (2)",
  });
  for (const surface of ["MAYA ELLIS", "OAK COURT"]) {
    const row =
      view.getByText(surface).closest("li") ??
      panic("Expected an organization match");
    expect(row.querySelector("button")).toBeNull();
  }
  expect(view.queryByRole("button", { name: /Person/u })).toBeNull();
  expect(view.queryByText(/^Detected/u)).toBeNull();
  fireEvent.click(
    view.getByRole("button", {
      name: messages.inspector.anonymization.deleteAction,
    }),
  );
  fireEvent.click(
    within(await view.findByRole("alertdialog")).getByRole("button", {
      name: messages.inspector.anonymization.deleteAction,
    }),
  );
  await waitFor(() =>
    expect(removed).toEqual([
      "/v1/workspaces/workspace/anonymization-terms/local",
    ]),
  );
});

const doc = { ...term, scope: "document", entityId: "document" };
const matter = { ...term, scope: "workspace" };
for (const [action, expected] of [
  ["Ignore in this document", doc],
  ["Ignore in this matter", matter],
] as const) {
  test(`the menu writes the scope promised by ${action}`, async () => {
    const { view, openPeople, writes } = mountTerms();
    await openPeople();
    fireEvent.click(view.getByRole("button", { name: "Ignore scope" }));
    fireEvent.click(await view.findByRole("menuitem", { name: action }));
    await waitFor(() => expect(writes).toEqual([expected]));
  });
}

test("the shortcut only ignores the name in the open document", async () => {
  const { view, openPeople, writes } = mountTerms();
  await openPeople();
  fireEvent.click(
    view.getByRole("button", { name: "Ignore in this document" }),
  );
  await waitFor(() => expect(writes).toEqual([doc]));
});

test("without a document the only available action explicitly names the matter", async () => {
  const { view, openPeople, writes } = mountTerms({ entityId: null });
  await openPeople();
  expect(
    view.queryByRole("button", { name: "Ignore in this document" }),
  ).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Ignore in this matter" }));
  await waitFor(() => expect(writes).toEqual([matter]));
});

for (const [action, id] of [
  ["Remove document exception", "local"],
  ["Remove matter exception", "shared"],
] as const) {
  test(`${action} leaves overlapping exceptions alone`, async () => {
    const { view, openPeople, removed } = mountTerms({
      exceptions: [
        { ...term, id: "shared", workspaceId: "workspace", entityId: null },
        {
          ...term,
          id: "local",
          workspaceId: "workspace",
          entityId: "document",
          canonical: "MAYA  ELLIS",
        },
        { ...term, id: "firm", workspaceId: null, entityId: null },
      ],
    });
    await openPeople(false);
    expect(
      view.getByText("Ignored across the organization").closest("button"),
    ).toBeNull();
    fireEvent.click(view.getByRole("button", { name: action }));
    await waitFor(() =>
      expect(removed).toEqual([
        `/v1/workspaces/workspace/anonymization-allowlist/${id}`,
      ]),
    );
  });
}

const overLimit = () =>
  Response.json(
    { code: "document_mask_over_limit", message: "Too long to search" },
    { status: 422 },
  );
const overLimitMessage = messages.errors.apiCodes.documentMaskOverLimit;

test("a document too long for the organization's terms says so until the terms change", async () => {
  let refused = true;
  const { view } = mountTerms({
    refuseMask: () => (refused ? overLimit() : undefined),
  });
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain(overLimitMessage);
  expect(view.queryByText(messages.common.somethingWentWrong)).toBeNull();
  expect(
    view.queryByText(messages.inspector.anonymization.scanFailed),
  ).toBeNull();
  expect(
    view.queryByText(messages.inspector.anonymization.detectingMatches),
  ).toBeNull();
  expect(
    view
      .getByRole("button", {
        name: messages.inspector.anonymization.downloadAction,
      })
      .getAttribute("aria-disabled"),
  ).toBe("true");

  refused = false;
  fireEvent.click(
    within(alert).getByRole("button", { name: messages.common.retry }),
  );
  await waitFor(() =>
    expect(view.queryAllByText(overLimitMessage).length).toBe(0),
  );
});

test.each([
  { title: "a search over its limit", refusal: overLimit, repeats: false },
  {
    title: "a search that failed otherwise",
    refusal: () =>
      Response.json(
        { code: "upstream_unavailable", message: "Unavailable" },
        { status: 502 },
      ),
    repeats: true,
  },
])(
  "returning to the window: $title runs again: $repeats",
  async ({ refusal, repeats }) => {
    let searches = 0;
    const { view, client } = mountTerms({
      refuseMask: () => {
        searches++;
        return refusal();
      },
    });
    const settled = async () =>
      await waitFor(() => expect(client.isFetching()).toBe(0));
    await view.findAllByRole("button", { name: messages.common.retry });
    await settled();
    const before = searches;
    try {
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await settled();
    } finally {
      focusManager.setFocused(undefined);
    }
    expect(searches > before).toBe(repeats);
  },
);

test("a failed search for the organization's terms is not shown as still running", async () => {
  const { view } = mountTerms({
    refuseMask: () =>
      Response.json(
        { code: "upstream_unavailable", message: "Unavailable" },
        { status: 502 },
      ),
  });
  await view.findByText(messages.inspector.anonymization.scanFailed);
  expect(
    view.queryByText(messages.inspector.anonymization.detectingMatches),
  ).toBeNull();
  expect(view.queryByText(overLimitMessage)).toBeNull();
});

test("an export names the limit its own search ran into", async () => {
  const download = await import("./anonymized-file-download");
  const { ClientOperationError } = await import("@/lib/errors/client");
  const { toAPIError } = await import("@/lib/errors/api");
  const attempt = spyOn(download, "downloadAnonymizedFile").mockResolvedValue(
    Result.err(
      new ClientOperationError({
        action: "anonymized-export",
        message: "The anonymized PDF could not be prepared",
        cause: toAPIError({
          status: 422,
          value: { code: "document_mask_over_limit", message: "Too long" },
        }),
      }),
    ),
  );
  const notify = spyOn(stellaToast, "add");
  try {
    const { view } = mountTerms();
    act(() =>
      useInspectorAnonymizationStore
        .getState()
        .markAnonymizationPipelineRan(FIELD),
    );
    const button = view.getByRole("button", {
      name: messages.inspector.anonymization.downloadAction,
    });
    await waitFor(() =>
      expect(button.getAttribute("aria-disabled")).not.toBe("true"),
    );
    await act(async () => {
      fireEvent.click(button);
    });
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(notify.mock.calls.at(0)?.at(0)).toMatchObject({
      title: overLimitMessage,
    });
  } finally {
    notify.mockRestore();
    attempt.mockRestore();
  }
});
