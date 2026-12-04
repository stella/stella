import type { ComponentType, SVGProps } from "react";

import { panic } from "better-result";

import {
  KNOWLEDGE_LIBRARY_KINDS,
  KNOWLEDGE_LIBRARY_SORT_KEYS,
} from "@stll/api-contract/domain-schemas";
import type { PermissionInput } from "@stll/permissions";
import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import { SkillIcon } from "@stll/ui/icons";

import { knowledgeSections } from "@/lib/knowledge/navigation";
import type { KnowledgeSection } from "@/lib/knowledge/navigation";

/*
 * The Intelligence library: every kind of item the organization keeps
 * (skills, templates, style sets, clauses, playbooks) as one list grouped by
 * kind. This module holds the model and the filtering only, so the loaded
 * page and its pending view read one definition of which groups there are
 * and in what order.
 */

/** The kinds the library groups by, in the order the groups appear. */
export const LIBRARY_KINDS = KNOWLEDGE_LIBRARY_KINDS;

export type LibraryKind = (typeof LIBRARY_KINDS)[number];

type KindIcon = ComponentType<SVGProps<SVGSVGElement>>;

const sectionIcon = (key: KnowledgeSection["key"]): KindIcon => {
  const section = knowledgeSections.find((entry) => entry.key === key);
  if (section === undefined) {
    return panic(`No Knowledge section ${key}`);
  }
  return section.icon;
};

/** Each kind's tile: a skill is the open book everywhere it appears; the
 *  others keep the icon their section carries in Knowledge navigation. */
export const LIBRARY_KIND_ICONS = {
  skills: SkillIcon,
  templates: sectionIcon("templates"),
  styles: sectionIcon("styles"),
  clauses: sectionIcon("clauses"),
  playbooks: sectionIcon("playbooks"),
} as const satisfies Record<LibraryKind, KindIcon>;

/** The tabs over the library: every kind together, or one. */
export const LIBRARY_TABS = ["all", ...LIBRARY_KINDS] as const;

export type LibraryTab = (typeof LIBRARY_TABS)[number];

/** How many of a group's first items the All tab shows. */
export const ALL_TAB_GROUP_PREVIEW = 3;

/** What the library orders each group by. */
export const LIBRARY_SORT_KEYS = KNOWLEDGE_LIBRARY_SORT_KEYS;

export type LibrarySortKey = (typeof LIBRARY_SORT_KEYS)[number];

export type LibrarySort = { key: LibrarySortKey; desc: boolean };

/** Each order's natural direction: newest change first, names A to Z. */
const LIBRARY_SORT_DEFAULT_DESC = {
  updated: true,
  name: false,
} as const satisfies Record<LibrarySortKey, boolean>;

export const DEFAULT_LIBRARY_SORT: LibrarySort = {
  key: "updated",
  desc: LIBRARY_SORT_DEFAULT_DESC.updated,
};

/** The sort an address names, its direction defaulting to the natural one. */
export const librarySortFromSearch = (search: {
  by?: LibrarySortKey | undefined;
  desc?: boolean | undefined;
}): LibrarySort => {
  const key = search.by ?? DEFAULT_LIBRARY_SORT.key;
  return { key, desc: search.desc ?? LIBRARY_SORT_DEFAULT_DESC[key] };
};

/** The sort a menu choice leads to: the open order again flips its
 *  direction; another order starts in its natural direction. */
export const nextLibrarySort = (
  current: LibrarySort,
  key: LibrarySortKey,
): LibrarySort =>
  current.key === key
    ? { key, desc: !current.desc }
    : { key, desc: LIBRARY_SORT_DEFAULT_DESC[key] };

/** A row's quiet trailing fact, where the item's data carries one. */
export type LibraryEntryMeta =
  { type: "fields"; count: number } | { type: "default" } | { type: "draft" };

/** One item in the library, whatever its kind. */
export type LibraryEntry = {
  kind: LibraryKind;
  id: string;
  title: string;
  /** The item's own description, which search reads. */
  description: string | null;
  /** A line built from the item's data, drawn where it has no description;
   *  search does not read it. */
  detail: string | null;
  /** ISO timestamp of the last change; `null` for a built-in item. */
  updatedAt: string | null;
  meta: LibraryEntryMeta | null;
  /** A built-in item every organization has (the stella style), which
   *  leads its group in every order. */
  builtIn?: boolean | undefined;
};

/** What reading one kind's collection came to. */
export type LibraryKindRead = {
  /** What the read holds: nothing after a first read that failed, the
   *  last good rows after a refresh or a next batch that failed. */
  entries: readonly LibraryEntry[];
  /** Whether every item was read; when not, no count is claimed. */
  complete: boolean;
  /** Whether the last read failed (the first one, a refresh or the next
   *  batch): the group says so, with a retry. */
  failed: boolean;
};

export type LibraryGroup = {
  kind: LibraryKind;
  /** The last read failed: the group says so, with a retry, after any rows
   *  it still holds; never as an empty group. */
  failed: boolean;
  /** Whether the group holds every item of the kind. */
  complete: boolean;
  /** Every item of the kind the organization has; `null` when unknown. */
  total: number | null;
  /** Items that match the query; equal to `total` with no query. */
  matches: number | null;
  /** The rows the group draws. */
  shown: readonly LibraryEntry[];
};

export type LibraryView = {
  groups: readonly LibraryGroup[];
  /** Per tab, how many items it holds (matches while a query is active);
   *  `null` where a kind's read failed or stopped short. */
  tabCounts: Record<LibraryTab, number | null>;
  searching: boolean;
  /** Whether a query is active and nothing matches it anywhere. */
  nothingMatches: boolean;
};

type CompareText = (left: string, right: string) => number;

/** A group's order: built-in items first, then by the sort, then by name. */
const compareEntries =
  (sort: LibrarySort, compareText: CompareText) =>
  (left: LibraryEntry, right: LibraryEntry): number => {
    const leftBuiltIn = left.builtIn === true;
    if (leftBuiltIn !== (right.builtIn === true)) {
      return leftBuiltIn ? -1 : 1;
    }
    const direction = sort.desc ? -1 : 1;
    if (sort.key === "updated") {
      // The API writes every timestamp as UTC ISO text, which orders as
      // written; an item with none (built-in) comes last.
      const leftAt = left.updatedAt ?? "";
      const rightAt = right.updatedAt ?? "";
      if (leftAt !== rightAt) {
        return (leftAt < rightAt ? -1 : 1) * direction;
      }
      return compareText(left.title, right.title);
    }
    return compareText(left.title, right.title) * direction;
  };

/**
 * What the library draws for a tab, a query and a sort: on All, each kind's
 * first few; on a kind's tab, all of that kind. A query filters on title and
 * description (case- and accent-insensitive), shows every match, and drops
 * the complete groups with none. A kind whose read failed keeps its group,
 * which says so; one whose read stopped short claims no count.
 */
export const buildLibraryView = ({
  compareText,
  kinds,
  query,
  reads,
  sort,
  tab,
}: {
  /** Orders two titles in the reader's language. */
  compareText: CompareText;
  reads: Readonly<Record<LibraryKind, LibraryKindRead>>;
  /** The kinds this member's library shows, in order. */
  kinds: readonly LibraryKind[];
  query: string;
  sort: LibrarySort;
  tab: LibraryTab;
}): LibraryView => {
  const searching = query.trim().length > 0;
  const matches = createSearchQueryMatcher(query);
  const matchCounts = new Map<LibraryKind, number | null>();
  const groups: LibraryGroup[] = [];
  const order = compareEntries(sort, compareText);
  for (const kind of kinds) {
    const read = reads[kind];
    const shownOnTab = tab === "all" || tab === kind;
    // A failed read claims no count: what it holds may be out of date.
    const known = read.complete && !read.failed;
    const all = read.entries.toSorted(order);
    const matching = searching
      ? all.filter(
          (entry) => matches(entry.title) || matches(entry.description),
        )
      : all;
    const matchCount = known ? matching.length : null;
    matchCounts.set(kind, matchCount);
    if (!shownOnTab) {
      continue;
    }
    // A known kind with no match leaves the search; one read only in part
    // may hold a match further on, and a failed one says so, so they stay.
    if (searching && matching.length === 0 && known) {
      continue;
    }
    groups.push({
      kind,
      failed: read.failed,
      complete: known,
      total: known ? all.length : null,
      matches: matchCount,
      shown:
        tab === "all" && !searching
          ? matching.slice(0, ALL_TAB_GROUP_PREVIEW)
          : matching,
    });
  }
  const countOf = (kind: LibraryKind) => matchCounts.get(kind) ?? null;
  const knownCounts = kinds
    .map(countOf)
    .filter((count): count is number => count !== null);
  const tabCounts: Record<LibraryTab, number | null> = {
    // All claims a count only when every kind's is known.
    all:
      knownCounts.length === kinds.length
        ? knownCounts.reduce((sum, count) => sum + count, 0)
        : null,
    skills: countOf("skills"),
    templates: countOf("templates"),
    styles: countOf("styles"),
    clauses: countOf("clauses"),
    playbooks: countOf("playbooks"),
  };
  return {
    groups,
    tabCounts,
    searching,
    nothingMatches: searching && groups.length === 0,
  };
};

// The Knowledge section each kind's items live in. Skills live in Tools,
// beside the integrations the library does not list.
const KIND_SECTION = {
  skills: "tools",
  templates: "templates",
  styles: "styles",
  clauses: "clauses",
  playbooks: "playbooks",
} as const satisfies Record<LibraryKind, KnowledgeSection["key"]>;

/** The kinds a member's library shows: those whose section their landing
 *  opens, in the library's order. */
export const libraryKindsForSections = (
  sections: readonly Pick<KnowledgeSection, "key">[],
): readonly LibraryKind[] =>
  LIBRARY_KINDS.filter((kind) =>
    sections.some((section) => section.key === KIND_SECTION[kind]),
  );

/**
 * The grant each kind's create action needs: the one its own section's create
 * button checks. Total over the kinds, so a new kind cannot reach the library's
 * New menu without saying who may create it. (Not `as const`: the permission
 * lists must stay mutable arrays to be a `PermissionInput`.)
 */
export const LIBRARY_KIND_CREATE_PERMISSION = {
  skills: { agentSkill: ["create"] },
  templates: { template: ["create"] },
  styles: { styleSet: ["create"] },
  clauses: { clause: ["create"] },
  playbooks: { playbook: ["create"] },
} satisfies Record<LibraryKind, PermissionInput>;

/** Each kind's create grant, asked of one permission check. */
export const libraryCreateGrants = (
  granted: (permissions: PermissionInput) => boolean,
): Record<LibraryKind, boolean> => ({
  skills: granted(LIBRARY_KIND_CREATE_PERMISSION.skills),
  templates: granted(LIBRARY_KIND_CREATE_PERMISSION.templates),
  styles: granted(LIBRARY_KIND_CREATE_PERMISSION.styles),
  clauses: granted(LIBRARY_KIND_CREATE_PERMISSION.clauses),
  playbooks: granted(LIBRARY_KIND_CREATE_PERMISSION.playbooks),
});

/** The shown kinds the member may create, in the library's order. */
export const creatableLibraryKinds = (
  kinds: readonly LibraryKind[],
  createGranted: Readonly<Record<LibraryKind, boolean>>,
): readonly LibraryKind[] => kinds.filter((kind) => createGranted[kind]);
