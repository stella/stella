import { describe, expect, test } from "bun:test";

import { compareByLocale } from "@stll/collation";
import { memberHasPermissions } from "@stll/permissions";

import {
  buildLibraryView,
  nextLibrarySortOnTab,
} from "./intelligence-library-view.logic";
import {
  creatableLibraryKinds,
  DEFAULT_LIBRARY_SORT,
  LIBRARY_KIND_CREATE_PERMISSION,
  LIBRARY_KINDS,
  LIBRARY_SORT_KEYS,
  libraryCreateGrants,
  librarySortFromSearch,
  librarySortKeysForTab,
} from "./intelligence-library.logic";
import type {
  LibraryEntry,
  LibraryKind,
  LibraryKindRead,
  LibrarySort,
  LibraryUsage,
} from "./intelligence-library.logic";

type RoleName = Parameters<typeof memberHasPermissions>[0]["role"];

/** What `usePermissions` answers for each kind's create grant under a role. */
const createGrantsFor = (role: RoleName): Record<LibraryKind, boolean> => {
  const granted = (kind: LibraryKind) =>
    memberHasPermissions({
      billingAccess: false,
      permissions: LIBRARY_KIND_CREATE_PERMISSION[kind],
      role,
    });
  return {
    skills: granted("skills"),
    templates: granted("templates"),
    styles: granted("styles"),
    clauses: granted("clauses"),
    playbooks: granted("playbooks"),
  };
};

describe("creatableLibraryKinds", () => {
  test("a member may create every kind, in the library's order", () => {
    expect(
      creatableLibraryKinds(LIBRARY_KINDS, createGrantsFor("member")),
    ).toEqual(LIBRARY_KINDS);
  });

  test("an intern and an external member may create none", () => {
    expect(
      creatableLibraryKinds(LIBRARY_KINDS, createGrantsFor("intern")),
    ).toEqual([]);
    expect(
      creatableLibraryKinds(LIBRARY_KINDS, createGrantsFor("external")),
    ).toEqual([]);
  });

  test("offers only kinds the library shows", () => {
    const shown: readonly LibraryKind[] = ["templates", "clauses"];
    expect(creatableLibraryKinds(shown, createGrantsFor("owner"))).toEqual(
      shown,
    );
  });

  test("drops a kind whose grant is missing and keeps the rest in order", () => {
    expect(
      creatableLibraryKinds(LIBRARY_KINDS, {
        ...createGrantsFor("member"),
        styles: false,
      }),
    ).toEqual(LIBRARY_KINDS.filter((kind) => kind !== "styles"));
  });
});

/** Uses spread over the window's last weeks; no one is named. */
const usedTimes = (uses: number): LibraryUsage => ({
  uses,
  people: Math.min(uses, 3),
  weekly: [...Array.from({ length: 12 }, () => 0), uses],
});

const titled = (kind: LibraryKind, count: number): LibraryEntry[] =>
  Array.from({ length: count }, (_, index) => ({
    kind,
    id: `${kind}-${String(index)}`,
    title: `${kind} ${String(index).padStart(3, "0")}`,
    description: null,
    detail: null,
    updatedAt: null,
    updatedBy: null,
    usage: kind === "clauses" ? null : usedTimes(0),
    meta: null,
  }));

const complete = (entries: LibraryEntry[]): LibraryKindRead => ({
  entries,
  complete: true,
  failed: false,
});

const FAILED: LibraryKindRead = { entries: [], complete: false, failed: true };

const READS: Record<LibraryKind, LibraryKindRead> = {
  skills: complete(titled("skills", 120)),
  templates: complete(titled("templates", 70)),
  styles: complete(titled("styles", 1)),
  clauses: complete(titled("clauses", 260)),
  playbooks: complete(titled("playbooks", 60)),
};

const view = (
  overrides: Partial<Record<LibraryKind, LibraryKindRead>>,
  options: { query?: string; tab?: "all" | LibraryKind } = {},
) =>
  buildLibraryView({
    compareText: compareByLocale("en"),
    kinds: LIBRARY_KINDS,
    query: options.query ?? "",
    reads: { ...READS, ...overrides },
    sort: DEFAULT_LIBRARY_SORT,
    tab: options.tab ?? "all",
  });

describe("buildLibraryView", () => {
  test("counts every item a complete read holds, past any first page", () => {
    const library = view({});
    expect(library.tabCounts).toEqual({
      all: 511,
      skills: 120,
      templates: 70,
      styles: 1,
      clauses: 260,
      playbooks: 60,
    });
    expect(view({}, { tab: "clauses" }).groups[0]?.shown).toHaveLength(260);
  });

  test("a search reaches every item, not a first page", () => {
    // The 260th clause: past the endpoint's first page of 50 and of 200.
    const library = view({}, { query: "259" });
    expect(library.tabCounts.clauses).toBe(1);
    expect(library.groups.map((group) => group.kind)).toEqual(["clauses"]);
  });

  test("a failed kind keeps a failed group and claims no count", () => {
    const library = view({ templates: FAILED });
    const templates = library.groups.find(
      (group) => group.kind === "templates",
    );
    expect(templates).toMatchObject({ failed: true, total: null, shown: [] });
    expect(library.tabCounts.templates).toBeNull();
    expect(library.tabCounts.all).toBeNull();
    expect(library.tabCounts.clauses).toBe(260);
  });

  test("a failed kind stays through a search, saying so", () => {
    const library = view({ playbooks: FAILED }, { query: "zzz" });
    expect(library.groups.map((group) => group.kind)).toEqual(["playbooks"]);
    expect(library.nothingMatches).toBe(false);
  });

  test("a kind read only in part claims no count and stays through a search", () => {
    const library = view(
      {
        clauses: {
          entries: titled("clauses", 200),
          complete: false,
          failed: false,
        },
      },
      { query: "zzz" },
    );
    expect(library.tabCounts.clauses).toBeNull();
    expect(library.groups).toEqual([
      {
        kind: "clauses",
        failed: false,
        complete: false,
        total: null,
        matches: null,
        shown: [],
      },
    ]);
  });
});

describe("buildLibraryView after a failed refresh", () => {
  test("keeps the last rows, claims no count and stays through a search", () => {
    const stale = {
      entries: titled("templates", 70),
      complete: true,
      failed: true,
    };
    const library = view({ templates: stale }, { tab: "templates" });
    expect(library.groups[0]).toMatchObject({
      failed: true,
      total: null,
      matches: null,
    });
    expect(library.groups[0]?.shown).toHaveLength(70);
    expect(library.tabCounts.templates).toBeNull();
    expect(
      view({ templates: stale }, { query: "zzz" }).groups.map((g) => g.kind),
    ).toEqual(["templates"]);
  });
});

describe("libraryCreateGrants", () => {
  test("asks one check for each kind's own create permission", () => {
    const asked: unknown[] = [];
    const grants = libraryCreateGrants((permissions) => {
      asked.push(permissions);
      return permissions === LIBRARY_KIND_CREATE_PERMISSION.clauses;
    });
    expect(asked).toHaveLength(LIBRARY_KINDS.length);
    expect(creatableLibraryKinds(LIBRARY_KINDS, grants)).toEqual(["clauses"]);
  });
});

/** One item of `kind`, last changed on `day` of November 2026. */
const item = (
  kind: LibraryKind,
  title: string,
  {
    day,
    uses,
    builtIn = false,
  }: { day: number; uses: number | null; builtIn?: boolean },
): LibraryEntry => ({
  kind,
  id: `${kind}-${title}`,
  title,
  description: null,
  detail: null,
  updatedAt: builtIn
    ? null
    : `2026-11-${String(day).padStart(2, "0")}T09:00:00.000Z`,
  updatedBy: null,
  usage: uses === null ? null : usedTimes(uses),
  meta: null,
  builtIn,
});

const orderOf = (
  kind: LibraryKind,
  entries: LibraryEntry[],
  sort: LibrarySort = DEFAULT_LIBRARY_SORT,
) =>
  buildLibraryView({
    compareText: compareByLocale("en"),
    kinds: [kind],
    query: "",
    reads: { ...READS, [kind]: complete(entries) },
    sort,
    tab: kind,
  }).groups[0]?.shown.map((entry) => entry.title);

/** The address fields a kept order writes. */
const toSearch = ({ key, desc }: LibrarySort) => ({ by: key, desc });

describe("the most used order", () => {
  test("is the library's order when the address names none, on All and on a counted kind's tab", () => {
    const mostUsedFirst: LibrarySort = { key: "used", desc: true };
    expect(DEFAULT_LIBRARY_SORT).toEqual(mostUsedFirst);
    expect(librarySortFromSearch({})).toEqual(mostUsedFirst);
    expect(librarySortFromSearch({ type: "templates" })).toEqual(mostUsedFirst);
  });

  test("puts the most used first; equally used items follow the newest change", () => {
    const entries = [
      item("templates", "Lease", { day: 3, uses: 3 }),
      item("templates", "Engagement letter", { day: 1, uses: 54 }),
      item("templates", "Power of attorney", { day: 9, uses: 3 }),
      item("templates", "Share transfer", { day: 20, uses: 0 }),
    ];
    expect(orderOf("templates", entries)).toEqual([
      "Engagement letter",
      "Power of attorney",
      "Lease",
      "Share transfer",
    ]);
    // Reversed, the least used lead; a tie still shows the newest change first.
    expect(orderOf("templates", entries, { key: "used", desc: false })).toEqual(
      ["Share transfer", "Power of attorney", "Lease", "Engagement letter"],
    );
  });

  test("keeps the built-in stella style leading its group, however little it is used", () => {
    expect(
      orderOf("styles", [
        item("styles", "Firm letterhead", { day: 4, uses: 30 }),
        item("styles", "stella", { day: 1, uses: 0, builtIn: true }),
        item("styles", "Court filings", { day: 8, uses: 2 }),
      ]),
    ).toEqual(["stella", "Firm letterhead", "Court filings"]);
  });

  test("orders clauses, whose uses are not counted, by last change in the same direction", () => {
    const clauses = [
      item("clauses", "Governing law", { day: 2, uses: null }),
      item("clauses", "Limitation of liability", { day: 12, uses: null }),
      item("clauses", "Confidentiality", { day: 7, uses: null }),
    ];
    const newestFirst = [
      "Limitation of liability",
      "Confidentiality",
      "Governing law",
    ];
    // On All, the clauses group follows last change under the used order.
    const all = buildLibraryView({
      compareText: compareByLocale("en"),
      kinds: LIBRARY_KINDS,
      query: "",
      reads: { ...READS, clauses: complete(clauses) },
      sort: DEFAULT_LIBRARY_SORT,
      tab: "all",
    });
    expect(
      all.groups
        .find((group) => group.kind === "clauses")
        ?.shown.map((entry) => entry.title),
    ).toEqual(newestFirst);
    // Least used first stands for the oldest change first.
    expect(orderOf("clauses", clauses, { key: "used", desc: false })).toEqual(
      newestFirst.toReversed(),
    );
  });

  test("is not offered on the clauses tab, and an address naming it there falls back to last change", () => {
    expect(librarySortKeysForTab("clauses")).not.toContain("used");
    expect(librarySortKeysForTab("all")).toEqual(LIBRARY_SORT_KEYS);
    for (const tab of LIBRARY_KINDS.filter((kind) => kind !== "clauses")) {
      expect(librarySortKeysForTab(tab)).toContain("used");
    }
    const newestFirst: LibrarySort = { key: "updated", desc: true };
    expect(librarySortFromSearch({ type: "clauses" })).toEqual(newestFirst);
    expect(
      librarySortFromSearch({ type: "clauses", by: "used", desc: false }),
    ).toEqual({ key: "updated", desc: false });
    // Orders the tab offers are kept as named.
    expect(
      librarySortFromSearch({ type: "clauses", by: "name", desc: true }),
    ).toEqual({ key: "name", desc: true });
  });

  test("a choice on the clauses tab keeps the most used order the other tabs show", () => {
    const mostUsed: LibrarySort = { key: "used", desc: true };
    // Last change is what the clauses tab shows for most used: choosing it
    // again turns the direction and keeps most used for the other tabs.
    const turned = nextLibrarySortOnTab(mostUsed, "updated", "clauses");
    expect(turned).toEqual({ key: "used", desc: false });
    expect(
      librarySortFromSearch({ type: "clauses", ...toSearch(turned) }),
    ).toEqual({
      key: "updated",
      desc: false,
    });
    expect(nextLibrarySortOnTab(turned, "updated", "clauses")).toEqual(
      mostUsed,
    );
    // Another order is a choice for every tab.
    expect(nextLibrarySortOnTab(mostUsed, "name", "clauses")).toEqual({
      key: "name",
      desc: false,
    });
    // On a tab that shows the kept order, a choice works as the menu always has.
    expect(nextLibrarySortOnTab(mostUsed, "updated", "templates")).toEqual({
      key: "updated",
      desc: true,
    });
    expect(nextLibrarySortOnTab(mostUsed, "used", "all")).toEqual({
      key: "used",
      desc: false,
    });
  });
});
