import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { compareByLocale } from "@stll/collation";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { creatableLibraryKinds } from "@/lib/knowledge/intelligence-library.logic";
import type {
  LibraryEditor,
  LibraryEntry,
  LibraryKind,
  LibraryKindRead,
  LibraryTab,
  LibraryUsage,
} from "@/lib/knowledge/intelligence-library.logic";

import type { LibraryKindStatus } from "./intelligence-library-view";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { act } = await import("react");
const { cleanup, render, waitFor } = await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { DEFAULT_LIBRARY_SORT, LIBRARY_KINDS } =
  await import("@/lib/knowledge/intelligence-library.logic");
const { buildLibraryView } =
  await import("@/lib/knowledge/intelligence-library-view.logic");
const { IntelligenceLibraryView } = await import("./intelligence-library-view");
const { IntelligenceLibraryPendingView } =
  await import("./intelligence-library.pending");

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Thirteen weekly counts, oldest first, summing to 54. */
const BUSY_WEEKS = [0, 1, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 8] as const;
const UNUSED_WEEKS = Array.from({ length: 13 }, () => 0);

const entry = (
  kind: LibraryKind,
  index: number,
  title: string,
  usage: LibraryUsage | null = kind === "clauses"
    ? null
    : {
        uses: 0,
        people: 0,
        weekly: UNUSED_WEEKS,
        allTime: { uses: 0, lastUsedAt: null },
      },
): LibraryEntry => ({
  kind,
  id: `${kind}-${String(index)}`,
  title,
  description: `${title}, as the organization keeps it`,
  detail: null,
  updatedAt: `2026-11-${String(10 + index)}T09:00:00.000Z`,
  updatedBy: null,
  usage,
  meta: null,
});

const EDITOR = {
  id: "user-holubova",
  name: "Markéta Holubová",
  image: null,
} as const satisfies LibraryEditor;

const ENTRIES = {
  skills: [entry("skills", 1, "Summarize a lease")],
  templates: [
    {
      ...entry("templates", 1, "Engagement letter", {
        uses: 54,
        people: 8,
        weekly: BUSY_WEEKS,
        allTime: { uses: 312, lastUsedAt: "2026-11-30T10:00:00.000Z" },
      }),
      updatedBy: EDITOR,
    },
    entry("templates", 2, "Non-disclosure agreement"),
  ],
  styles: [entry("styles", 1, "Firm letterhead")],
  clauses: [entry("clauses", 1, "Limitation of liability")],
  playbooks: [entry("playbooks", 1, "Supplier agreement review")],
} as const satisfies Record<LibraryKind, readonly LibraryEntry[]>;

const loadedRead = (entries: readonly LibraryEntry[]): LibraryKindRead => ({
  entries,
  complete: true,
  failed: false,
});

const FAILED: LibraryKindRead = { entries: [], complete: false, failed: true };

const READS = {
  skills: loadedRead(ENTRIES.skills),
  templates: loadedRead(ENTRIES.templates),
  styles: loadedRead(ENTRIES.styles),
  clauses: loadedRead(ENTRIES.clauses),
  playbooks: loadedRead(ENTRIES.playbooks),
} satisfies Record<LibraryKind, LibraryKindRead>;

const settled: LibraryKindStatus = {
  failure: null,
  loadingMore: false,
  onLoadMore: () => undefined,
};

const STATUSES: Record<LibraryKind, LibraryKindStatus> = {
  skills: settled,
  templates: settled,
  styles: settled,
  clauses: settled,
  playbooks: settled,
};

const ALL_GRANTED = {
  skills: true,
  templates: true,
  styles: true,
  clauses: true,
  playbooks: true,
} satisfies Record<LibraryKind, boolean>;

const NONE_GRANTED = {
  skills: false,
  templates: false,
  styles: false,
  clauses: false,
  playbooks: false,
} satisfies Record<LibraryKind, boolean>;

/** The library without the style sets section, as a member without it sees. */
const SHOWN: readonly LibraryKind[] = LIBRARY_KINDS.filter(
  (kind) => kind !== "styles",
);

const withProviders = async (page: () => React.ReactNode) => {
  const root = createRootRoute();
  const route = createRoute({
    getParentRoute: () => root,
    path: "/knowledge",
    component: () => (
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          {page()}
        </FormattingProvider>
      </IntlProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ["/knowledge"] }),
  });
  let container: HTMLElement | undefined;
  await act(async () => {
    await router.load();
    container = render(<RouterProvider router={router} />).container;
  });
  if (container === undefined) {
    throw new Error("The page did not render");
  }
  return container;
};

const loadedPage = async (
  tab: LibraryTab,
  {
    creatable = SHOWN,
    query = "",
    reads = READS,
    statuses = STATUSES,
  }: {
    creatable?: readonly LibraryKind[];
    query?: string;
    reads?: Record<LibraryKind, LibraryKindRead>;
    statuses?: Record<LibraryKind, LibraryKindStatus>;
  } = {},
) =>
  await withProviders(() => (
    <IntelligenceLibraryView
      creatableKinds={creatable}
      integrations={null}
      kinds={SHOWN}
      onQueryChange={() => undefined}
      onSortChange={() => undefined}
      onTabChange={() => undefined}
      query={query}
      sort={DEFAULT_LIBRARY_SORT}
      statuses={statuses}
      tab={tab}
      view={buildLibraryView({
        compareText: compareByLocale("en-GB"),
        kinds: SHOWN,
        query,
        reads,
        sort: DEFAULT_LIBRARY_SORT,
        tab,
      })}
    />
  ));

const loadingView = async (
  tab: LibraryTab,
  createGranted: Record<LibraryKind, boolean> = ALL_GRANTED,
  kinds: readonly LibraryKind[] = SHOWN,
) =>
  await withProviders(() => (
    <IntelligenceLibraryPendingView
      canCreate={creatableLibraryKinds(SHOWN, createGranted).length > 0}
      kinds={kinds}
      sort={DEFAULT_LIBRARY_SORT}
      tab={tab}
    />
  ));

/** A kind's group while loading: All draws only its first one. */
const loadingGroup = async (kind: LibraryKind) =>
  await loadingView("all", ALL_GRANTED, [kind]);

const toolbarRow = (root: ParentNode): Element => {
  const row = root.querySelector('[data-slot="intelligence-library-toolbar"]');
  if (row === null) {
    throw new Error("No toolbar row");
  }
  return row;
};

/** What each place in the row holds: the type switch's two forms (which
 *  one shows is the row's measure, not the markup), then the controls. The
 *  tabs' inert measuring copy is no place. */
const rowShape = (root: ParentNode) =>
  [...toolbarRow(root).children].flatMap((place) => {
    if (!(place instanceof HTMLElement)) {
      return [];
    }
    const form = place.dataset["viewSwitch"];
    if (form !== undefined) {
      return [`switch:${form}`];
    }
    if (place.getAttribute("aria-hidden") === "true" && place.inert) {
      return [];
    }
    const classes = place.className.split(/\s+/u);
    if (classes.includes("w-px")) {
      return ["rule"];
    }
    if (place.matches('[data-slot="input-group"], [data-slot="input-face"]')) {
      return ["search"];
    }
    return ["control"];
  });

/** Which form of the type switch the row shows, as its measure chose. */
const shownSwitch = (root: ParentNode) =>
  [...toolbarRow(root).querySelectorAll("[data-view-switch]")]
    .filter((place) => !place.className.split(/\s+/u).includes("hidden"))
    .map((place) =>
      place instanceof HTMLElement ? place.dataset["viewSwitch"] : null,
    );

/** Whether the row's end holds the New action. */
const hasCreate = (root: ParentNode) => {
  const end = [...toolbarRow(root).children].at(-1);
  return (end?.children.length ?? 0) > 0;
};

/** The tab strip's tabs: how many, which one is open, their size classes. */
const tabStrip = (root: ParentNode) => {
  const live = [...root.querySelectorAll('[data-slot="tabs-tab"]')];
  // The measure's inert copy is not the strip.
  const tabs =
    live.length > 0
      ? live
      : [...root.querySelectorAll('[data-slot="tabs-face"] > span')].filter(
          (tab) => tab.closest("[data-view-switch-measure]") === null,
        );
  return {
    count: tabs.length,
    open: tabs.findIndex(
      (tab) =>
        tab.getAttribute("aria-selected") === "true" ||
        tab.querySelector(":scope > span.absolute") !== null,
    ),
    small: tabs.every((tab) => tab.className.split(/\s+/u).includes("h-6")),
  };
};

/** The type menu: its place holds one control ending in a chevron. */
const phoneMenu = (root: ParentNode) => {
  const place = toolbarRow(root).querySelector('[data-view-switch="menu"]');
  const control = place?.firstElementChild;
  return {
    controls: place?.children.length ?? 0,
    endsWithChevron: control?.lastElementChild?.tagName.toLowerCase() === "svg",
  };
};

/** The groups the body draws, by kind, and whether each has a header. */
const groups = (root: ParentNode) =>
  [...root.querySelectorAll('[data-slot="list-group"]')].map((group) => ({
    kind: group instanceof HTMLElement ? group.dataset["kind"] : undefined,
    header: group.querySelector('[data-slot="list-group-header"]') !== null,
  }));

/** The bare row lists straight in the body, outside any group. */
const lists = (root: ParentNode) =>
  root.querySelectorAll(
    '[data-slot="intelligence-library"] > [data-slot="list"]',
  ).length;

describe("the library's loading view and loaded page share one layout", () => {
  test("the toolbar row holds the same places in the same order", async () => {
    const loadedRoot = await loadedPage("all");
    const loaded = rowShape(loadedRoot);
    const loadedSwitch = shownSwitch(loadedRoot);
    await act(async () => cleanup());
    const loadingRoot = await loadingView("all");
    const loading = rowShape(loadingRoot);
    // Both rows measure their own tabs the same way: one switch, the same.
    expect(loadedSwitch).toHaveLength(1);
    expect(shownSwitch(loadingRoot)).toEqual(loadedSwitch);
    expect(loaded).toEqual([
      "switch:tabs",
      "switch:menu",
      "search",
      "rule",
      "control",
      "control",
    ]);
    expect(loading).toEqual(loaded);
  });

  test("the tabs and the chevron menu name the same open type", async () => {
    const loadedRoot = await loadedPage("templates");
    const loaded = { tabs: tabStrip(loadedRoot), menu: phoneMenu(loadedRoot) };
    await act(async () => cleanup());
    const loadingRoot = await loadingView("templates");
    const loading = {
      tabs: tabStrip(loadingRoot),
      menu: phoneMenu(loadingRoot),
    };
    // All, each shown kind, and the Books tab link; templates is the second kind.
    expect(loaded.tabs).toEqual({
      count: SHOWN.length + 2,
      open: SHOWN.indexOf("templates") + 1,
      small: true,
    });
    expect(loaded.menu).toEqual({ controls: 1, endsWithChevron: true });
    expect(loading).toEqual(loaded);
  });

  test("All draws a headed group per shown kind, and the first one while loading", async () => {
    const loaded = groups(await loadedPage("all"));
    await act(async () => cleanup());
    const loading = groups(await loadingView("all"));
    expect(loaded).toEqual(SHOWN.map((kind) => ({ kind, header: true })));
    // How long the first group is only the data says: the rest arrive with it.
    expect(loading).toEqual(loaded.slice(0, 1));
  });

  test("only the loading view marks the groups' stack busy", async () => {
    const busy = (root: ParentNode) =>
      root
        .querySelector("[data-slot=intelligence-library]")
        ?.getAttribute("aria-busy") ?? null;
    const loaded = busy(await loadedPage("all"));
    await act(async () => cleanup());
    const loading = busy(await loadingView("all"));
    expect({ loaded, loading }).toEqual({ loaded: null, loading: "true" });
  });

  test("a kind's own tab draws its rows without a group header", async () => {
    const loadedRoot = await loadedPage("clauses");
    const loaded = { groups: groups(loadedRoot), lists: lists(loadedRoot) };
    await act(async () => cleanup());
    const loadingRoot = await loadingView("clauses");
    const loading = { groups: groups(loadingRoot), lists: lists(loadingRoot) };
    expect(loaded).toEqual({ groups: [], lists: 1 });
    expect(loading).toEqual(loaded);
  });

  test("New shows only for a member who may create a shown kind", async () => {
    const granted = hasCreate(await loadedPage("all"));
    await act(async () => cleanup());
    const grantedLoading = hasCreate(await loadingView("all"));
    await act(async () => cleanup());
    const readOnly = hasCreate(await loadedPage("all", { creatable: [] }));
    await act(async () => cleanup());
    const readOnlyLoading = hasCreate(await loadingView("all", NONE_GRANTED));
    expect({ granted, grantedLoading, readOnly, readOnlyLoading }).toEqual({
      granted: true,
      grantedLoading: true,
      readOnly: false,
      readOnlyLoading: false,
    });
  });
});

describe("the library's reads", () => {
  test("each failed kind says so in its own group, never as an empty one", async () => {
    const root = await loadedPage("all", {
      reads: {
        ...READS,
        templates: FAILED,
        clauses: FAILED,
      },
      statuses: {
        ...STATUSES,
        templates: {
          ...settled,
          failure: <p data-testid="failed-templates" />,
        },
        clauses: { ...settled, failure: <p data-testid="failed-clauses" /> },
      },
    });
    for (const kind of ["templates", "clauses"]) {
      const group = root.querySelector(
        `[data-slot="list-group"][data-kind="${kind}"]`,
      );
      expect(
        group?.querySelector(`[data-testid="failed-${kind}"]`),
      ).not.toBeNull();
      // No count claimed, no create prompt.
      expect(group?.querySelector('[data-slot="list-group-count"]')).toBeNull();
      expect(group?.querySelector("a")).toBeNull();
    }
    const fine = root.querySelector(
      '[data-slot="list-group"][data-kind="skills"]',
    );
    expect(
      fine?.querySelector('[data-slot="list-group-count"]'),
    ).not.toBeNull();
  });

  test("a kind read only in part offers the rest and claims no count", async () => {
    const root = await loadedPage("templates", {
      reads: {
        ...READS,
        templates: {
          entries: ENTRIES.templates,
          complete: false,
          failed: false,
        },
      },
    });
    const load = [...root.querySelectorAll("button")].find(
      (button) => button.textContent === messages.common.loadMore,
    );
    expect(load).toBeDefined();
  });

  test("a search hides the groups' explanatory lines", async () => {
    const browsing = await loadedPage("all");
    const lines = browsing.querySelectorAll(
      '[data-slot="list-group-description"]',
    ).length;
    await act(async () => cleanup());
    const searching = await loadedPage("all", { query: "a" });
    expect(lines).toBeGreaterThan(0);
    expect(
      searching.querySelectorAll('[data-slot="list-group-description"]').length,
    ).toBe(0);
  });

  test("a refresh that failed keeps its rows and adds its error, never a create prompt", async () => {
    const root = await loadedPage("all", {
      reads: {
        ...READS,
        templates: { entries: ENTRIES.templates, complete: true, failed: true },
        clauses: { entries: [], complete: true, failed: true },
      },
      statuses: {
        ...STATUSES,
        templates: {
          ...settled,
          failure: <p data-testid="failed-templates" />,
        },
        clauses: { ...settled, failure: <p data-testid="failed-clauses" /> },
      },
    });
    const templates = root.querySelector('[data-kind="templates"]');
    // Every row it held, then one row with the error.
    const templateRows = [
      ...(templates?.querySelectorAll('[data-slot="list-item"]') ?? []),
    ];
    expect(templateRows.length).toBe(ENTRIES.templates.length + 1);
    expect(
      templateRows.at(-1)?.querySelector('[data-testid="failed-templates"]'),
    ).not.toBeNull();
    const clauses = root.querySelector('[data-kind="clauses"]');
    expect(
      clauses?.querySelector('[data-testid="failed-clauses"]'),
    ).not.toBeNull();
    expect(clauses?.querySelector("a")).toBeNull();
    expect(clauses?.querySelector('[data-slot="list-group-count"]')).toBeNull();
  });
});

/** What each row of a kind's group draws at its end: the use mark's
 *  sparkline name and count, where it has one. */
const usageMarks = (root: ParentNode, kind: LibraryKind) =>
  [
    ...root.querySelectorAll(`[data-kind="${kind}"] [data-slot="list-item"]`),
  ].map((row) => {
    const mark = row.querySelector('[data-slot="library-usage"]');
    if (mark === null) {
      return null;
    }
    const line = mark.querySelector('[data-slot="sparkline"]');
    if (line === null) {
      return { drawn: false, name: mark.textContent };
    }
    return {
      count: mark.querySelector('[aria-hidden="true"]')?.textContent,
      drawn: true,
      name: line.getAttribute("aria-label"),
    };
  });

/** The kinds whose rows end with a use mark. */
const kindsWithUsage = (root: ParentNode) =>
  [...root.querySelectorAll('[data-slot="list-group"]')]
    .filter(
      (group) => group.querySelector('[data-slot="library-usage"]') !== null,
    )
    .map((group) =>
      group instanceof HTMLElement ? group.dataset["kind"] : undefined,
    );

describe("a row's use over the last 90 days", () => {
  test("draws the weekly line and the count, named by the tooltip's sentence", async () => {
    const root = await loadedPage("all");
    expect(usageMarks(root, "templates")).toEqual([
      {
        name: "54 uses by 8 people in the last 90 days; 312 uses in all, last on 30 Nov 2026",
        count: "54",
        drawn: true,
      },
      // An unused item says so without a flat line and a zero.
      { drawn: false, name: "Not used in the last 90 days" },
    ]);
  });

  test("a clause row has none, as clause uses are not counted", async () => {
    const root = await loadedPage("all");
    expect(usageMarks(root, "clauses")).toEqual([null]);
  });

  test("the loading rows hold its place in the same kinds' rows", async () => {
    const loaded = kindsWithUsage(await loadedPage("all"));
    await act(async () => cleanup());
    const loading: ReturnType<typeof kindsWithUsage> = [];
    for (const kind of SHOWN) {
      loading.push(...kindsWithUsage(await loadingGroup(kind)));
      await act(async () => cleanup());
    }
    expect(loaded).toEqual(SHOWN.filter((kind) => kind !== "clauses"));
    expect(loading).toEqual(loaded);
  });

  test("a row in keyboard focus shows its use sentence, and hides it when focus moves on", async () => {
    const root = await loadedPage("all");
    const openTooltips = () =>
      [...document.querySelectorAll('[data-slot="tooltip-popup"]')].map(
        (popup) => popup.textContent,
      );
    const row = root.querySelector<HTMLElement>(
      '[data-kind="templates"] [data-slot="list-item"]',
    );
    if (row === null) {
      throw new Error("The templates group draws its rows");
    }
    // The row is the only stop: the mark adds none of its own.
    expect(row.querySelector("[tabindex]")).toBeNull();
    expect(openTooltips()).toEqual([]);

    await act(async () => row.focus());
    expect(openTooltips()).toEqual([
      "54 uses by 8 people in the last 90 days; 312 uses in all, last on 30 Nov 2026",
    ]);

    // It closes as focus leaves, once its exit has run.
    await act(async () => row.blur());
    await waitFor(() => {
      expect(openTooltips()).toEqual([]);
    });
  });
});

/** The places a row ends with, in document order, as each phase draws them;
 *  the direction mirrors them, never the order. */
const ROW_END_PLACES = new Set([
  "library-usage",
  "library-updated",
  "library-editor",
]);

/** Each row of a kind's group: its end's places, each with the classes
 *  that size it. */
const rowEnds = (root: ParentNode, kind: LibraryKind) =>
  [
    ...root.querySelectorAll(
      `[data-kind="${kind}"] [data-slot="library-editor"]`,
    ),
  ].map((editorPlace) =>
    [...(editorPlace.parentElement?.children ?? [])].flatMap((place) => {
      const slot = place instanceof HTMLElement ? place.dataset["slot"] : "";
      if (slot === undefined || !ROW_END_PLACES.has(slot)) {
        return [];
      }
      const sizes = place.className
        .split(/\s+/u)
        .filter((name) => /^(?:w-|size-|max-sm:hidden$)/u.test(name));
      return [{ slot, sizes }];
    }),
  );

/** What each row of a kind's group says about who last changed its item:
 *  the description its one keyboard stop carries, `null` where it has none,
 *  and whether the avatar stays out of the row's name. */
const editorDescriptions = (root: ParentNode, kind: LibraryKind) =>
  [
    ...root.querySelectorAll(`[data-kind="${kind}"] [data-slot="list-item"]`),
  ].map((row) => {
    const id = row.getAttribute("aria-describedby");
    const description =
      id === null ? null : document.querySelector<HTMLElement>(`[id="${id}"]`);
    return {
      description: description?.textContent ?? null,
      // A `hidden` description is read only through the reference, and the
      // avatar has no name: the sentence is announced once.
      outOfName:
        (description === null || description.hidden) &&
        row.querySelector('[data-slot="avatar"]:not([aria-hidden="true"])') ===
          null,
    };
  });

/** A phone's row leaves out the date and the avatar together. */
const LOADED_TEMPLATE_ENDS = [
  { slot: "library-usage", sizes: [] },
  { slot: "library-updated", sizes: ["w-24", "max-sm:hidden"] },
  { slot: "library-editor", sizes: ["size-6", "max-sm:hidden"] },
];

describe("who last changed a row's item", () => {
  test("describes the row's one stop, once, with no stop of its own", async () => {
    const root = await loadedPage("all");
    expect(editorDescriptions(root, "templates")).toEqual([
      { description: "Last changed by Markéta Holubová", outOfName: true },
      { description: null, outOfName: true },
    ]);
    expect(
      root.querySelector('[data-kind="templates"] [data-slot="avatar"]'),
    ).not.toBeNull();
    expect(root.querySelector('[data-kind="templates"] [tabindex]')).toBeNull();
  });

  test("an unknown editor leaves the place empty, so the rows still line up", async () => {
    const root = await loadedPage("all");
    const [known, unknown] = rowEnds(root, "templates");
    const places = root.querySelectorAll(
      '[data-kind="templates"] [data-slot="library-editor"]',
    );
    expect(places[1]?.childElementCount).toBe(0);
    expect(known).toEqual(LOADED_TEMPLATE_ENDS);
    expect(unknown).toEqual(known);
  });

  test("the loading rows end with the same places, sized alike", async () => {
    const shape = (root: ParentNode, kind: LibraryKind) => ({
      kind,
      ends: [
        ...new Set(rowEnds(root, kind).map((ends) => JSON.stringify(ends))),
      ],
    });
    const loadedRoot = await loadedPage("all");
    const loaded = SHOWN.map((kind) => shape(loadedRoot, kind));
    await act(async () => cleanup());
    const loading: typeof loaded = [];
    for (const kind of SHOWN) {
      loading.push(shape(await loadingGroup(kind), kind));
      await act(async () => cleanup());
    }
    // Every row of a kind ends alike, in both phases.
    expect(loaded.map(({ ends }) => ends.length)).toEqual(SHOWN.map(() => 1));
    expect(loading).toEqual(loaded);
  });
});
