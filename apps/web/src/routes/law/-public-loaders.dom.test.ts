import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/law?country=cze" });
Object.assign(import.meta.env, {
  VITE_API_URL: "http://localhost:3001",
  VITE_PUBLIC_APP_URL: "http://localhost:3000",
});
const { QueryClient } = await import("@tanstack/react-query");
const { latestDecisionsOptions, caseLawDecisionKeys } =
  await import("@/features/case-law/queries/decisions");
const { legislationShelfOptions } =
  await import("@/features/statutes/queries/statutes");
const { Route: home } = await import("./index");
const { Route: cases } = await import("./cases/index");

afterAll(async () => await unregisterDomEnvironment());

const decision = {
  caseNumber: "22 Cdo 2653/2012",
  country: "CZE",
  court: "Nejvyšší soud",
  id: "41f8ceaf-30ef-42c6-8478-edc20047c001",
  language: "cs",
  languageAlternates: [],
  slug: "22-cdo-2653-2012",
};
const latest = {
  country: "CZE",
  courts: [
    { court: decision.court, tierLabel: "supreme", decisions: [decision] },
  ],
};
const shelf = { country: "CZE", recentlyInForce: [], enteringIntoForce: [] };
const listing = { items: [decision], nextCursor: null };

const selectedCountry = async (
  validator:
    typeof home.options.validateSearch | typeof cases.options.validateSearch,
) => {
  if (!validator || !("~standard" in validator)) {
    return panic("The public route must validate its search parameters");
  }
  const parsed = await validator["~standard"].validate({ country: "cze" });
  if (parsed.issues) {
    return panic("The route rejected a supported country");
  }
  const search: unknown = parsed.value;
  if (
    typeof search !== "object" ||
    search === null ||
    !("country" in search) ||
    search.country !== "cze"
  ) {
    return panic("The public route did not retain the selected country");
  }
  return search;
};

const isHook = (
  value: unknown,
): value is (args: Record<string, unknown>) => unknown =>
  typeof value === "function";
const invoke = (hook: unknown, args: Record<string, unknown>) => {
  if (!isHook(hook)) {
    return panic("Missing public law route hook");
  }
  return hook(args);
};

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
afterEach(() => client.clear());

const serve = ({
  latestAnswer = latest,
  shelfAnswer = shelf,
}: {
  latestAnswer?: typeof latest;
  shelfAnswer?: typeof shelf & { unavailableReason?: string };
} = {}) =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(new Request(input, init).url);
        if (pathname.endsWith("/decisions/latest")) {
          return Response.json(latestAnswer);
        }
        if (pathname.endsWith("/statutes/shelf")) {
          return Response.json(shelfAnswer);
        }
        if (pathname.endsWith("/decisions")) {
          return Response.json(listing);
        }
        if (pathname.endsWith("/decisions/facets")) {
          return Response.json({});
        }
        return panic(`Unexpected public read ${pathname}`);
      },
      { preconnect: () => undefined },
    ),
  );

test("the public home loads decisions and legislation into the selected country's cache", async () => {
  const reads = serve();
  try {
    const search = await selectedCountry(home.options.validateSearch);
    const loaderData = await invoke(home.options.loader, {
      cause: "enter",
      context: { queryClient: client },
      deps: search,
    });
    expect(loaderData).toEqual({
      decisions: [decision],
      documentAnswer: "complete",
    });
    expect(
      invoke(home.options.head, { loaderData, match: { search } }),
    ).toMatchObject({
      scripts: [
        {
          type: "application/ld+json",
          children: expect.stringContaining(decision.caseNumber),
        },
      ],
    });
    expect(
      client.getQueryData(latestDecisionsOptions("CZE").queryKey),
    ).toMatchObject(latest);
    expect(
      client.getQueryData(legislationShelfOptions("CZE").queryKey),
    ).toEqual(shelf);
  } finally {
    reads.mockRestore();
  }
});

test("a home whose legislation could not be read is stated as degraded, and the next visit reads it", async () => {
  const visit = async () =>
    await invoke(home.options.loader, {
      cause: "enter",
      context: { queryClient: client },
      deps: await selectedCountry(home.options.validateSearch),
    });
  const unread = serve({
    shelfAnswer: { ...shelf, unavailableReason: "read_failed" },
  });
  try {
    expect(await visit()).toMatchObject({ documentAnswer: "degraded" });
  } finally {
    unread.mockRestore();
  }
  // No act opens in the window: an empty shelf that was read is complete.
  const reads = serve();
  try {
    expect(await visit()).toMatchObject({ documentAnswer: "complete" });
  } finally {
    reads.mockRestore();
  }
});

test("a home without its decisions is stated as degraded, and the next visit reads them", async () => {
  const visit = async () =>
    await invoke(home.options.loader, {
      cause: "enter",
      context: { queryClient: client },
      deps: await selectedCountry(home.options.validateSearch),
    });
  const unread = serve({ latestAnswer: { ...latest, courts: [] } });
  try {
    expect(await visit()).toEqual({
      decisions: [],
      documentAnswer: "degraded",
    });
  } finally {
    unread.mockRestore();
  }
  const reads = serve();
  try {
    expect(await visit()).toEqual({
      decisions: [decision],
      documentAnswer: "complete",
    });
  } finally {
    reads.mockRestore();
  }
});

test("the public case list serves the first page from the selected country", async () => {
  const reads = serve();
  try {
    const deps = await selectedCountry(cases.options.validateSearch);
    expect(
      await invoke(cases.options.loader, {
        cause: "enter",
        context: { queryClient: client },
        deps,
      }),
    ).toMatchObject({
      decisions: listing.items,
    });
    expect(
      client
        .getQueriesData({
          queryKey: [
            ...caseLawDecisionKeys.all,
            "page",
            { country: "CZE", page: 1 },
          ],
        })
        .map(([, data]) => data),
    ).toMatchObject([{ decisions: listing.items }]);
    expect(
      client.getQueryState(caseLawDecisionKeys.facets("CZE")),
    ).toBeDefined();
  } finally {
    reads.mockRestore();
  }
});
