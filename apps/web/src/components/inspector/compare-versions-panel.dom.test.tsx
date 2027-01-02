import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { CompareVersionSelection } from "@/components/inspector/compare-facet.logic";
import type { EntityVersion } from "@/lib/workspaces/queries/entity-versions";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { CompareVersionsPanel } = await import("./compare-versions-panel");

const workspaceId = "019a0000-0000-7000-8000-000000000201";
const entityId = "019a0000-0000-7000-8000-000000000202";
const propertyId = "019a0000-0000-7000-8000-000000000205";

const version = (versionNumber: number): EntityVersion => ({
  id: `019a0000-0000-7000-8000-00000000030${versionNumber}`,
  versionNumber,
  stamp: null,
  label: null,
  description: null,
  diffWordsAdded: null,
  diffWordsRemoved: null,
  importOrigin: null,
  sourceKind: "upload",
  browserDownload: null,
  unresolvedTrackedChanges: null,
  createdAt: "2026-10-01T12:00:00.000Z",
  author: null,
  file: {
    fieldId: `019a0000-0000-7000-8000-00000000040${versionNumber}`,
    propertyId,
    fileName: "Lease.docx",
    uploadedFileName: null,
    mimeType: DOCX_MIME_TYPE,
    sizeBytes: 3,
  },
});
const base = version(1);
const target = version(2);

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  mock.restore();
});
afterAll(unregisterDomEnvironment);

type Counts = { base: number; target: number };

/** The panel with an API whose comparison left `counts` in the versions;
 *  undefined for a server that does not answer them yet. */
const mount = (
  counts: Counts | undefined,
  initialSelection: CompareVersionSelection | null = null,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        await Promise.resolve(
          Response.json({
            results: [
              {
                status: "previewed",
                baseVersionId: base.id,
                targetVersionId: target.id,
                changes: [],
                verification: { status: "verified" },
                unsupported: [],
                compatibility: { status: "standard-ooxml" },
                unresolvedTrackedChanges: counts,
              },
            ],
          }),
        ),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  clients.push(client);
  const app = router.createRouter({
    history: router.createMemoryHistory(),
    routeTree: router.createRootRoute(),
  });
  render(
    <QueryClientProvider client={client}>
      <router.RouterContextProvider router={app}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <CompareVersionsPanel
              currentFieldId={target.file?.fieldId ?? ""}
              entityId={entityId}
              filePropertyId={propertyId}
              initialSelection={initialSelection}
              versions={[version(3), target, base]}
              workspaceId={workspaceId}
            />
          </FormattingProvider>
        </IntlProvider>
      </router.RouterContextProvider>
    </QueryClientProvider>,
  );
  return client;
};

const LEFT = /could not be accepted or rejected/u;

const CASES: {
  counts: Counts | undefined;
  sentences: string[];
}[] = [
  {
    counts: { base: 3, target: 1 },
    sentences: [
      "3 tracked changes in the base version could not be accepted or rejected and are still in it.",
      "1 tracked change in the target version could not be accepted or rejected and is still in it.",
    ],
  },
  { counts: { base: 0, target: 0 }, sentences: [] },
  { counts: undefined, sentences: [] },
];

test.each(CASES)(
  "a comparison says how many tracked changes stayed in each version: $counts",
  async ({ counts, sentences }) => {
    mount(counts);

    fireEvent.click(
      screen.getByRole("button", { name: messages.fileDetail.compare }),
    );

    // The save button belongs to the shown result, with or without a sentence.
    await screen.findByRole("button", {
      name: messages.fileDetail.saveComparison,
    });
    expect(
      screen.queryAllByText(messages.fileDetail.compareVerified),
    ).toHaveLength(sentences.length === 0 ? 1 : 0);
    expect(screen.queryAllByText(LEFT).map((node) => node.textContent)).toEqual(
      sentences,
    );
  },
);

test("a kept comparison stands only for the versions it compared", async () => {
  const compareButton = { name: messages.fileDetail.compare };
  const saveButton = { name: messages.fileDetail.saveComparison };
  const client = mount(undefined);
  fireEvent.click(screen.getByRole("button", compareButton));
  await screen.findByRole("button", saveButton);
  cleanup();

  const same = { baseVersionId: base.id, targetVersionId: target.id };
  mount(undefined, same, client);
  expect(screen.getByRole("button", saveButton)).toBeTruthy();
  cleanup();

  mount(undefined, { ...same, targetVersionId: version(3).id }, client);
  expect(screen.queryByRole("button", saveButton)).toBeNull();
  expect(screen.getByRole("button", compareButton)).toBeTruthy();
});
