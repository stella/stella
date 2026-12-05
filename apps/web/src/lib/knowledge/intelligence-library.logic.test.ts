import { describe, expect, test } from "bun:test";

import { compareByLocale } from "@stll/collation";
import { memberHasPermissions } from "@stll/permissions";

import { buildLibraryView } from "./intelligence-library-view.logic";
import {
  creatableLibraryKinds,
  DEFAULT_LIBRARY_SORT,
  LIBRARY_KIND_CREATE_PERMISSION,
  LIBRARY_KINDS,
  libraryCreateGrants,
} from "./intelligence-library.logic";
import type {
  LibraryEntry,
  LibraryKind,
  LibraryKindRead,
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

const titled = (kind: LibraryKind, count: number): LibraryEntry[] =>
  Array.from({ length: count }, (_, index) => ({
    kind,
    id: `${kind}-${String(index)}`,
    title: `${kind} ${String(index).padStart(3, "0")}`,
    description: null,
    detail: null,
    updatedAt: null,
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
