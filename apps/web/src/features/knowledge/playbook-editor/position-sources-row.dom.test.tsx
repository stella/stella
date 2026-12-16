import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ResolvedPositionSource } from "@/features/knowledge/playbook-editor/playbook-editor.logic";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const testing = await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { toSafeId } = await import("@/lib/safe-id");
const { PositionSourcesRow } =
  await import("@/features/knowledge/playbook-editor/position-sources-row");

const SUPPLY_AGREEMENT: ResolvedPositionSource = {
  workspaceId: toSafeId<"workspace">("11111111-1111-4111-8111-111111111111"),
  entityId: toSafeId<"entity">("22222222-2222-4222-8222-222222222222"),
  name: "Supply agreement.docx",
  workspaceName: "Brennhaus supply",
};
const LICENCE_AGREEMENT: ResolvedPositionSource = {
  workspaceId: toSafeId<"workspace">("11111111-1111-4111-8111-111111111111"),
  entityId: toSafeId<"entity">("33333333-3333-4333-8333-333333333333"),
  name: "Licence agreement.docx",
  workspaceName: "Brennhaus supply",
};

type RenderRowOptions = {
  storedCount: number;
  sources: readonly ResolvedPositionSource[];
};

const renderRow = async ({ storedCount, sources }: RenderRowOptions) => {
  const removed: ResolvedPositionSource[] = [];
  const root = router.createRootRoute({
    component: () => (
      <div data-testid="row">
        <PositionSourcesRow
          onRemove={(source) => {
            removed.push(source);
          }}
          sources={sources}
          storedCount={storedCount}
        />
      </div>
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root,
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  const view = testing.render(
    <IntlProvider locale="en" messages={messages}>
      <router.RouterProvider router={appRouter} />
    </IntlProvider>,
  );
  const row = await view.findByTestId("row");
  return { removed, row, view };
};

afterEach(() => {
  testing.cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a reader who can open every source sees the count and each name", async () => {
  const { row, view } = await renderRow({
    storedCount: 2,
    sources: [SUPPLY_AGREEMENT, LICENCE_AGREEMENT],
  });

  expect(view.getByText("2 source documents")).toBeDefined();
  expect(row.querySelectorAll("li")).toHaveLength(2);
  expect(row.textContent).toContain(SUPPLY_AGREEMENT.name);
  expect(row.textContent).toContain(LICENCE_AGREEMENT.name);
});

test("hidden sources add to the count and show no name", async () => {
  const { removed, row, view } = await renderRow({
    storedCount: 3,
    sources: [SUPPLY_AGREEMENT],
  });

  expect(view.getByText("3 source documents")).toBeDefined();
  expect(row.querySelectorAll("li")).toHaveLength(1);

  testing.fireEvent.click(
    view.getByRole("button", {
      name: `Remove source ${SUPPLY_AGREEMENT.name}`,
    }),
  );
  expect(removed).toEqual([SUPPLY_AGREEMENT]);
});

test("a reader who can open no source sees only the count", async () => {
  const { row } = await renderRow({ storedCount: 1, sources: [] });

  expect(row.textContent).toBe("1 source document");
  expect(row.querySelector("ul")).toBeNull();
  expect(row.querySelector("button")).toBeNull();
});

test("a position with no stored source shows no row", async () => {
  const { row } = await renderRow({ storedCount: 0, sources: [] });

  expect(row.childElementCount).toBe(0);
});
