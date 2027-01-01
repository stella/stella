import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import type { TransferLeftOut } from "@stll/api-contract/handler-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
/** The answer to a test's first copy, for a test that lets it wait. */
let heldCopy: PromiseWithResolvers<Response> | null = null;
const transfers: unknown[] = [];
const lostReplies = { remaining: 0 };
const reads: string[] = [];
const NOTHING_LEFT_OUT: TransferLeftOut = {
  droppedColumns: [],
  droppedFiles: { count: 0, files: [] },
};
let leftOut: Partial<TransferLeftOut> = NOTHING_LEFT_OUT;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/copy-to-workspace")) {
      transfers.push(await request.json());
      if (heldCopy !== null && transfers.length === 1) {
        return await heldCopy.promise;
      }
      if (lostReplies.remaining > 0) {
        lostReplies.remaining -= 1;
        throw new TypeError("Copy reply lost");
      }
      return Response.json({
        entityId: "copy-id",
        field: { fieldId: "fresh-field" },
        ...leftOut,
      });
    }
    if (path.endsWith("/workspaces")) {
      return Response.json({ workspaces: [] });
    }
    if (path.includes("/copy-id")) {
      reads.push(path);
      return Response.json({
        fields: [
          {
            id: "fresh-field",
            propertyId: "property-1",
            content: {
              version: 1,
              type: "file",
              id: "fresh-file",
              fileName: "Copy.pdf",
              mimeType: "application/pdf",
              sizeBytes: 128,
              encrypted: false,
              sha256Hex: "a".repeat(64),
              pdfFileId: null,
            },
          },
        ],
        name: "Copy",
      });
    }
    return Response.json(null, { status: 401 });
  },
  { preconnect: () => undefined },
);
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useInspectorTabsStore } = await import("./inspector-tabs-store");
const { useInspectorGroupTransfer } =
  await import("./inspector-group-transfer");

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
beforeEach(() => {
  heldCopy = null;
  transfers.length = 0;
  reads.length = 0;
  lostReplies.remaining = 0;
  leftOut = NOTHING_LEFT_OUT;
  client.clear();
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
});
afterEach(cleanup);
afterAll(async () => {
  cleanup();
  client.clear();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const openSource = (id: string) => {
  useInspectorTabsStore.getState().openFile({
    id,
    entityId: "entity-1",
    label: "Document",
    fileName: "Document.pdf",
    mimeType: "application/pdf",
    pdfFileId: "pdf-1",
    propertyId: "property-1",
    workspaceId: "source",
  });
};
const click = async (label: HTMLElement) => {
  await act(async () => {
    fireEvent.click(label);
  });
};
const copyButton = () =>
  screen.getByText(messages.inspector.groups.copyIntoMatter);
const blocked = (label: HTMLElement) =>
  label.closest("button")?.matches(':disabled, [aria-disabled="true"]');

const Source = () => {
  const { requestMove, dialog } = useInspectorGroupTransfer();
  return (
    <>
      <button
        type="button"
        onClick={() => requestMove("field-1", "matter:target")}
      >
        {messages.common.next}
      </button>
      {dialog}
    </>
  );
};
const surface = (activeOrganizationId: string) => (
  <QueryClientProvider client={client}>
    <AuthenticatedUserProvider
      user={{
        id: "reader",
        activeOrganizationId,
        email: "reader@example.com",
        image: null,
        name: "Reader",
        preferredName: null,
        timezoneId: "UTC",
        wordEditShortcut: null,
      }}
    >
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <Source />
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </AuthenticatedUserProvider>
  </QueryClientProvider>
);

test("returning to an organization starts a fresh transfer even while its previous copy settles", async () => {
  const copying = Promise.withResolvers<Response>();
  heldCopy = copying;
  openSource("field-1");
  const view = render(surface("first"));
  await click(screen.getByText(messages.common.next));
  await click(copyButton());
  await waitFor(() => expect(transfers).toHaveLength(1));
  expect(blocked(copyButton())).toBeTrue();
  view.rerender(surface("other"));
  const retained =
    screen.queryByText(messages.inspector.groups.copyIntoMatter) !== null;
  view.rerender(surface("first"));
  await click(screen.getByText(messages.common.next));
  expect(blocked(copyButton())).toBeFalse();
  const cancel = screen.getByText(messages.common.cancel);
  expect(blocked(cancel)).toBeFalse();
  await click(cancel);
  await waitFor(() =>
    expect(
      screen.queryByText(messages.inspector.groups.copyIntoMatter) === null,
    ).toBeTrue(),
  );
  await click(screen.getByText(messages.common.next));
  await act(async () => {
    copying.resolve(
      Response.json({
        entityId: "copy-id",
        field: { fieldId: "copy-field" },
        ...NOTHING_LEFT_OUT,
      }),
    );
    await copying.promise;
  });
  await waitFor(() => expect(blocked(copyButton())).toBeFalse());
  expect({ retained, reads }).toEqual({ retained: false, reads: [] });
  expect(transfers).toHaveLength(1);

  await click(copyButton());
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().activeId).toBe("fresh-field"),
  );
  expect(transfers).toHaveLength(2);
  expect(reads).toEqual(["/v1/entities/target/entity/copy-id"]);
});

test("copying again after a lost reply names the same copy, and a finished copy frees the id", async () => {
  openSource("field-1");
  render(surface("third"));
  const sent = transfers.length;
  lostReplies.remaining = 1;
  await click(screen.getByText(messages.common.next));
  await click(copyButton());
  await waitFor(() => expect(transfers).toHaveLength(sent + 1));
  await waitFor(() => expect(blocked(copyButton())).toBeFalse());
  await click(screen.getByText(messages.common.cancel));
  await waitFor(() =>
    expect(
      screen.queryByText(messages.inspector.groups.copyIntoMatter) === null,
    ).toBeTrue(),
  );

  await click(screen.getByText(messages.common.next));
  await click(copyButton());
  await waitFor(() => expect(transfers).toHaveLength(sent + 2));
  const [lost, repeated] = transfers.slice(sent);
  expect(lost).toMatchObject({ targetEntityId: expect.any(String) });
  expect(repeated).toEqual(lost);

  await waitFor(() =>
    expect(
      screen.queryByText(messages.inspector.groups.copyIntoMatter) === null,
    ).toBeTrue(),
  );
  openSource("field-1");
  await click(screen.getByText(messages.common.next));
  await click(copyButton());
  await waitFor(() => expect(transfers).toHaveLength(sent + 3));
  expect(transfers.at(-1)).not.toEqual(lost);
});

test("a copy says which values it could not take along", async () => {
  openSource("field-1");
  leftOut = {
    ...NOTHING_LEFT_OUT,
    droppedColumns: [{ columnName: "Judge", documents: 1 }],
  };
  const add = spyOn(stellaToast, "add").mockReturnValue("copied");
  try {
    render(surface("fourth"));
    await click(screen.getByText(messages.common.next));
    await click(copyButton());
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    const { description } =
      add.mock.lastCall?.[0] ?? panic("No notification was shown");
    const { container } = render(<div>{description}</div>);
    expect(container.textContent).toContain("Judge");
  } finally {
    add.mockRestore();
    leftOut = NOTHING_LEFT_OUT;
  }
});

test("a copy goes through when an older API does not say what it left out", async () => {
  openSource("field-1");
  leftOut = {};
  const sent = transfers.length;
  const add = spyOn(stellaToast, "add").mockReturnValue("copied");
  try {
    render(surface("fifth"));
    await click(screen.getByText(messages.common.next));
    await click(copyButton());
    await waitFor(() => expect(transfers).toHaveLength(sent + 1));
    await waitFor(() =>
      expect(
        screen.queryByText(messages.inspector.groups.copyIntoMatter) === null,
      ).toBeTrue(),
    );
    expect(add).not.toHaveBeenCalled();
  } finally {
    add.mockRestore();
    leftOut = NOTHING_LEFT_OUT;
  }
});
