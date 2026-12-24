import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const LISTED = "00000000-0000-4000-8000-000000000001";
const LEFT = "00000000-0000-4000-8000-000000000002";
const DOCUMENT = "00000000-0000-4000-8000-000000000003";
const AT = "2026-11-01T12:00:00.000Z";

let open = true;
/** Every request about the matter since it ended. */
let asked: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    await Promise.resolve();
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
    );
    if (pathname.endsWith("/workspaces/navigation")) {
      return Response.json({
        items: [],
        nextCursor: null,
        workspaces: (open ? [LISTED, LEFT] : [LISTED]).map((id) => ({
          id,
          name: "Kestrel v Heron",
          lastActivityAt: AT,
        })),
        features: { timeBilling: false },
      });
    }
    if (!open) {
      asked.push(pathname);
      return Response.json({ message: "" }, { status: 404 });
    }
    if (pathname.endsWith("/search-preview")) {
      return Response.json({
        upcomingAgenda: [],
        recentDocuments: [
          {
            id: DOCUMENT,
            name: "Draft lease",
            updatedAt: AT,
            mimeType: "application/pdf",
          },
        ],
      });
    }
    if (pathname.includes("/entity/")) {
      return Response.json({
        id: DOCUMENT,
        kind: "document",
        name: "Draft lease",
        fields: [],
      });
    }
    return Response.json({
      id: LEFT,
      name: "Kestrel v Heron",
      reference: "2026/7",
      client: null,
      createdAt: AT,
      lastActivityAt: AT,
    });
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { SearchMatterPreview } =
  await import("@/components/search-matter-preview");
const { useReferenceAvailability } =
  await import("@/components/references/reference-chip");
const { useForgetEndedMatters, useMatterPage } =
  await import("@/lib/workspaces/use-matter-access");
const { workspaceOptions, workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");
const { removeMatterQueries } =
  await import("@/lib/workspaces/delete-matter-queries");

afterEach(async () => {
  await act(async () => cleanup());
  open = true;
  asked = [];
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const caller = { organizationId: "organization", userId: "user" };

const Watch = ({ children }: { children: ReactNode }) => {
  useForgetEndedMatters(caller);
  return children;
};
const Preview = () => <SearchMatterPreview workspaceId={LEFT} />;
const Link = () => (
  <output>
    {useReferenceAvailability({
      type: "entity",
      entityId: DOCUMENT,
      entityKind: "document",
      label: "Draft lease",
      matterId: LEFT,
      mimeType: null,
    })}
  </output>
);
const PageBody = () => {
  useQuery(propertiesOptions(LEFT));
  return <p>{useQuery(workspaceOptions(LEFT)).data?.name}</p>;
};
const Page = () => {
  useMatterPage(LEFT);
  return <PageBody />;
};

const mount = async (view: () => ReactNode) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const readList = async () => {
    await client.query({
      ...workspacesNavigationOptions(caller),
      staleTime: 0,
    });
  };
  await readList();
  const treeOf = (children: ReactNode) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <Watch>{children}</Watch>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const { container, rerender } = render(treeOf(view()));
  return {
    client,
    readList,
    show: (next: () => ReactNode) => rerender(treeOf(next())),
    text: () => container.textContent,
  };
};

/** Lets every read that was started answer, and its view show that. */
const settle = async (client: InstanceType<typeof QueryClient>) => {
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await act(async () => await Promise.resolve());
  expect(client.isFetching()).toBe(0);
};

test.each([
  { view: "preview", learnedFrom: "the list" },
  { view: "preview", learnedFrom: "its event" },
  { view: "link", learnedFrom: "the list" },
  { view: "link", learnedFrom: "its event" },
] as const)(
  "a $view of a matter that ended shows that, after $learnedFrom",
  async ({ view, learnedFrom }) => {
    const { shows, before, after } = {
      preview: {
        shows: () => <Preview />,
        before: "Draft lease",
        after: "Retry",
      },
      link: { shows: () => <Link />, before: "resolved", after: "missing" },
    }[view];
    const { client, readList, text } = await mount(shows);
    await waitFor(() => expect(text()).toContain(before));

    open = false;
    await act(async () => {
      if (learnedFrom === "its event") {
        await removeMatterQueries(client, LEFT);
      }
      await readList();
    });
    await waitFor(() => expect(text()).toContain(after));
    await settle(client);

    expect(text()).toContain(after);
    expect(text()).not.toContain(before);
    expect(text()).not.toContain("Kestrel v Heron");
    // The matter that left the list is asked for once; the view asks nothing.
    expect(asked).toEqual([`/v1/workspaces/${LEFT}`]);
  },
);

test.each([
  { how: "the page leaves first", leavesFirst: true },
  { how: "the page is still on screen", leavesFirst: false },
])(
  "the matter's own page asks nothing as it closes: $how",
  async ({ leavesFirst }) => {
    const { client, show, text } = await mount(() => (
      <>
        <Page />
        <Link />
      </>
    ));
    await waitFor(() => expect(text()).toBe("Kestrel v Heronresolved"));

    open = false;
    if (leavesFirst) {
      show(() => <Link />);
    }
    await act(async () => await removeMatterQueries(client, LEFT));
    if (!leavesFirst) {
      // The page renders again before it leaves, and shows what it had.
      show(() => (
        <>
          <Page />
          <Link />
        </>
      ));
      expect(text()).toBe("Kestrel v Heronresolved");
      show(() => <Link />);
    }
    await waitFor(() => expect(text()).toBe("missing"));
    await settle(client);

    expect(asked).toEqual([]);
    expect(
      client
        .getQueryCache()
        .findAll({ queryKey: propertiesOptions(LEFT).queryKey }),
    ).toEqual([]);
  },
);
