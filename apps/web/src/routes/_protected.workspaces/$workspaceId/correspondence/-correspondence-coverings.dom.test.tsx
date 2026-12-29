import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type {
  CorrespondenceCoverings as Coverings,
  CorrespondenceDetailResponse,
} from "@stll/api-contract/correspondence";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import en from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { CorrespondenceCoverings } = await import("./-correspondence-coverings");

const MATTER_ID = "019086ce-4321-7000-8000-000000000001";
const WITH_TEXT = "019086ce-4321-7000-8000-000000000002";
const FILE_ONLY = "019086ce-4321-7000-8000-000000000003";
const RECEIVED_AT = "2026-11-02T09:00:00.000Z";

const COVERINGS: Coverings = {
  total: 2,
  items: [
    {
      id: toSafeId<"correspondence">(WITH_TEXT),
      from: { address: "jana@firm.example", name: "Jana Weber" },
      receivedAt: RECEIVED_AT,
      excerpt: "Please check the term",
      attachmentCount: 0,
    },
    {
      id: toSafeId<"correspondence">(FILE_ONLY),
      from: { address: "paul@firm.example", name: null },
      receivedAt: RECEIVED_AT,
      excerpt: "",
      attachmentCount: 1,
    },
  ],
};

const detail = (
  id: string,
  bodyText: string,
  attachments: CorrespondenceDetailResponse["attachments"],
): CorrespondenceDetailResponse => {
  const address = "jana@firm.example";
  return {
    record: {
      id: toSafeId<"correspondence">(id),
      subject: "Fwd: Lease",
      from: { address, name: null },
      to: [],
      cc: [],
      receivedAt: RECEIVED_AT,
      sentAt: null,
      handlingState: "new",
      assigneeId: null,
      channel: "email",
      dataBox: null,
      certifiedEmail: null,
      source: "delivery",
      intake: "direct",
      originalSignature: null,
      authenticatedSender: {
        address,
        spf: "pass",
        dkim: "pass",
        dmarc: "pass",
        alignedIdentifier: null,
      },
      direction: "in",
      messageId: null,
      inReplyTo: null,
      references: [],
      bodyText,
      bodyHtml: null,
      createdAt: RECEIVED_AT,
      updatedAt: RECEIVED_AT,
      coverings: { total: 0, items: [] },
      coveringOf: toSafeId<"correspondence">(MATTER_ID),
    },
    filers: [],
    attachments,
    dataBoxContacts: null,
  };
};

const ANSWERS = new Map([
  [
    WITH_TEXT,
    detail(WITH_TEXT, "Please check the term.\nIt should end in 2029.", []),
  ],
  [
    FILE_ONLY,
    detail(FILE_ONLY, "", [
      {
        entityId: toSafeId<"entity">("site-plan"),
        filename: "site-plan.pdf",
        mediaType: "application/pdf",
        byteSize: 2048,
        scanVerdict: "clean",
      },
    ]),
  ],
]);

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Answers reads of the coverings and returns the ids read, in order. */
const answerReads = (answers: ReadonlyMap<string, unknown>) => {
  const reads: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : input,
      );
      const id = pathname.slice(pathname.lastIndexOf("/") + 1);
      reads.push(id);
      const answer = answers.get(id);
      return answer === undefined
        ? Response.json({ message: "Synthetic failure" }, { status: 500 })
        : Response.json(answer);
    },
    { preconnect: originalFetch.preconnect },
  );
  return reads;
};

const show = async (coverings: Coverings) => {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <CorrespondenceCoverings
          coverings={coverings}
          workspaceId={MATTER_ID}
        />
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await router.load();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <RouterProvider router={router} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const row = (sender: string) =>
  screen.getByRole("button", { name: new RegExp(`by ${sender}`, "u") });

test("a closed row reads nothing; opening it reads that message alone", async () => {
  const reads = answerReads(ANSWERS);
  await show(COVERINGS);
  expect(row("Jana Weber").textContent).toContain("Please check the term");
  expect(row("paul@firm.example").textContent).toContain("1 file");
  expect(reads).toEqual([]);

  fireEvent.click(row("Jana Weber"));

  expect(await screen.findByText(/It should end in 2029\./u)).toBeDefined();
  expect(screen.getByText("jana@firm.example")).toBeDefined();
  expect(reads).toEqual([WITH_TEXT]);
});

test("a message without text shows its files and no empty text", async () => {
  answerReads(ANSWERS);
  await show(COVERINGS);

  fireEvent.click(row("paul@firm.example"));

  expect(await screen.findByText("site-plan.pdf")).toBeDefined();
  expect(
    screen.queryByRole("region", { name: en.emailViewer.bodyTitle }),
  ).toBeNull();
});

test("a formatted message shows what its plain part lacks", async () => {
  const html = "<p>By <s>Monday</s> Friday</p>";
  const plain = detail(WITH_TEXT, "By Monday Friday", []);
  answerReads(
    new Map([
      [WITH_TEXT, { ...plain, record: { ...plain.record, bodyHtml: html } }],
    ]),
  );
  await show(COVERINGS);

  fireEvent.click(row("Jana Weber"));

  const frame = await screen.findByTitle(en.emailViewer.bodyTitle);
  expect(frame.getAttribute("srcdoc")).toBe(html);
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(screen.queryByText("By Monday Friday")).toBeNull();
});

test("a message that cannot be read says so in its row and is read again on request", async () => {
  const answers = new Map<string, unknown>();
  const reads = answerReads(answers);
  await show(COVERINGS);
  fireEvent.click(row("Jana Weber"));
  const retry = await screen.findByRole("button", { name: en.common.retry });
  expect(row("paul@firm.example")).toBeDefined();

  answers.set(WITH_TEXT, ANSWERS.get(WITH_TEXT));
  fireEvent.click(retry);

  await waitFor(() =>
    expect(screen.queryByText(/It should end in 2029\./u) !== null).toBe(true),
  );
  expect(reads).toEqual([WITH_TEXT, WITH_TEXT]);
});

test("only more messages than one read carries are counted", async () => {
  await show(COVERINGS);
  expect(screen.queryByText(/^Showing/u)).toBeNull();
  cleanup();

  await show({ ...COVERINGS, total: 25 });
  expect(screen.getByText("Showing 2 of 25")).toBeDefined();
});

test("an original sent alone has no such part", async () => {
  await show({ total: 0, items: [] });
  expect(document.body.textContent).toBe("");
  expect(document.querySelector("section")).toBeNull();
});
