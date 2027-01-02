import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { VersionChangesState } from "@/components/versions/version-changes-view";
import type {
  VersionChanges,
  VersionChangeSection,
} from "@/components/versions/version-changes.logic";
import messages from "@/i18n/langs/en.json";

registerDomEnvironment({ url: "http://localhost:3000" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { VersionChangesView } = await import("./version-changes-view");

const words = messages.fileDetail;
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  mock.restore();
});
afterAll(unregisterDomEnvironment);

const section = (
  index: number,
  part: Partial<VersionChangeSection> = {},
): VersionChangeSection => ({
  index,
  area: "body",
  heading: `${String(index + 1)}. Delivery`,
  status: "edited",
  kind: "wording",
  edits: 1,
  excerpt: [
    { kind: "same", text: "within " },
    { kind: "del", text: "seven" },
    { kind: "ins", text: "ten" },
  ],
  place: null,
  ...part,
});

const changesOf = (
  sections: VersionChangeSection[],
  part: Partial<VersionChanges> = {},
): VersionChanges => ({
  unit: "clause",
  sections,
  changedCount: sections.length,
  sectionCount: 40,
  repeated: [],
  ...part,
});

const ready = (changes: VersionChanges): VersionChangesState => ({
  status: "ready",
  changes,
  inDocument: { document: "covered", show: () => undefined },
  source: {
    workspaceId: "019a0000-0000-7000-8000-000000000201",
    entityId: "019a0000-0000-7000-8000-000000000202",
    versionId: "019a0000-0000-7000-8000-000000000203",
    fieldId: "019a0000-0000-7000-8000-000000000204",
    previousVersionId: "019a0000-0000-7000-8000-000000000205",
  },
});

const show = (
  state: VersionChangesState,
  reply: (url: URL) => Response = () => Response.json({}),
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (...request: Parameters<typeof globalThis.fetch>) =>
        await Promise.resolve(reply(new URL(new Request(...request).url))),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  return render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <VersionChangesView isOpen onOpen={null} view={state} />
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
};

test("a comparison that failed, or cannot be made, is never told as no changes", () => {
  const textOf = (state: VersionChangesState) => {
    const text = show(state).container.textContent;
    cleanup();
    return text;
  };
  expect(textOf({ status: "failed" })).toBe(words.changesUnavailable);
  expect(textOf({ status: "incomparable" })).toBe(words.previousNotComparable);
  expect(textOf({ status: "loading" })).toBe("");
  expect(textOf(ready(changesOf([])))).toBe(messages.clauses.noChanges);
});

test("a removed paragraph without a heading shows its words", () => {
  const view = show(
    ready(
      changesOf(
        [
          section(0, {
            heading: null,
            status: "removed",
            excerpt: [{ kind: "del", text: "The annex no longer applies." }],
          }),
        ],
        { unit: "paragraph" },
      ),
    ),
  );
  expect(
    view.getByRole("button", { name: /The annex no longer applies\./u }),
  ).toBeTruthy();
});

test("notes that could not be read are said to differ", () => {
  const view = show(
    ready(
      changesOf([
        section(0, { area: "notes", heading: null, edits: 0, excerpt: [] }),
      ]),
    ),
  );
  expect(view.getByText(words.footnotesAndEndnotes)).toBeTruthy();
  expect(view.getByText(words.notesUnread)).toBeTruthy();
});

test("a clause longer than its answer says that the list ends early", async () => {
  const view = show(ready(changesOf([section(0)])), () =>
    Response.json({
      paragraphs: Array.from({ length: 4 }, (_, index) => ({
        runs: [{ kind: "ins", text: `Item ${String(index)}` }],
        place: null,
      })),
      paragraphCount: 9,
    }),
  );
  fireEvent.click(view.getByRole("button", { name: /1\. Delivery/u }));
  expect(await view.findByText(/first 4 changed paragraphs/u)).toBeTruthy();
});

const many = Array.from({ length: 12 }, (_, index) => section(index));
const searchFor = (view: ReturnType<typeof show>, query: string) =>
  fireEvent.change(view.getByRole("searchbox"), { target: { value: query } });

test("the search asks for all changed text, not only what the list shows", async () => {
  const asked: string[] = [];
  const view = show(ready(changesOf(many)), (url) => {
    asked.push(url.searchParams.get("query") ?? "");
    return Response.json({
      sections: [
        section(30, {
          heading: "31. Disputes",
          excerpt: [{ kind: "ins", text: "arbitration" }],
        }),
      ],
      sectionCount: 1,
      repeated: [{ from: "court", to: "tribunal", count: 6 }],
    });
  });
  searchFor(view, "arbitration");
  await view.findByText("31. Disputes");
  expect(asked).toEqual(["arbitration"]);
  expect(view.getByText("tribunal")).toBeTruthy();
  expect(view.queryByText("1. Delivery")).toBeNull();
  searchFor(view, "");
  await waitFor(() => expect(view.getByText("1. Delivery")).toBeTruthy());
});

test("a search that failed is not told as nothing found", async () => {
  const view = show(ready(changesOf(many)), () =>
    Response.json({ message: "Refused" }, { status: 400 }),
  );
  searchFor(view, "arbitration");
  await view.findByText(words.changesSearchFailed);
  expect(view.queryByText(messages.common.noResults)).toBeNull();
});
