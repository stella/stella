import type { ComponentType, SVGProps } from "react";

import { panic } from "better-result";

import {
  KNOWLEDGE_LIBRARY_KINDS,
  KNOWLEDGE_LIBRARY_SORT_KEYS,
} from "@stll/api-contract/domain-schemas";
import type { PermissionInput } from "@stll/permissions";
import { SkillIcon } from "@stll/ui/icons";

import { knowledgeSections } from "@/lib/knowledge/navigation";
import type { KnowledgeSection } from "@/lib/knowledge/navigation";

/*
 * The Intelligence library: every kind of item the organization keeps
 * (skills, templates, style sets, clauses, playbooks) as one list grouped by
 * kind. This module holds the model only, so the loaded page and its
 * pending view read one definition of which groups there are and in what
 * order. The pending view paints before any page chunk loads, so what only
 * the loaded page runs (./intelligence-library-view.logic.ts) stays out of
 * it.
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

/** Each kind's tile: a skill keeps its one icon everywhere it appears;
 *  the others keep the icon their section carries in Knowledge navigation. */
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

/** Each order's natural direction: most used first, newest change first,
 *  names A to Z. */
export const LIBRARY_SORT_DEFAULT_DESC = {
  used: true,
  updated: true,
  name: false,
} as const satisfies Record<LibrarySortKey, boolean>;

/** The library's order when the address names none. */
export const DEFAULT_LIBRARY_SORT: LibrarySort = {
  key: "used",
  desc: LIBRARY_SORT_DEFAULT_DESC.used,
};

/** The order a kind falls back to where its uses are not counted. */
/** The kinds whose uses are counted; a clause has no use to count. */
export const LIBRARY_USAGE_COUNTED = {
  skills: true,
  templates: true,
  styles: true,
  clauses: false,
  playbooks: true,
} as const satisfies Record<LibraryKind, boolean>;

/** The order a kind's group draws under the library's order: a kind whose
 *  uses are not counted orders `used` by last change instead, most used
 *  standing for newest and least used for oldest. */
export const librarySortForKind = (
  sort: LibrarySort,
  kind: LibraryKind,
): LibrarySort =>
  sort.key === "used" && !LIBRARY_USAGE_COUNTED[kind]
    ? { key: "updated", desc: sort.desc }
    : sort;

/** The orders a tab offers: a kind's own tab offers no order its items
 *  cannot be told apart by. */
export const librarySortKeysForTab = (
  tab: LibraryTab,
): readonly LibrarySortKey[] =>
  tab === "all" || LIBRARY_USAGE_COUNTED[tab]
    ? LIBRARY_SORT_KEYS
    : LIBRARY_SORT_KEYS.filter((key) => key !== "used");

/** The sort an address names, as a tab shows it: its direction defaulting
 *  to the natural one, and an order the tab does not offer shown as last
 *  change in the same direction. Without a tab, the order the address keeps
 *  for every tab. */
export const librarySortFromSearch = (search: {
  type?: LibraryKind | undefined;
  by?: LibrarySortKey | undefined;
  desc?: boolean | undefined;
}): LibrarySort => {
  const key = search.by ?? DEFAULT_LIBRARY_SORT.key;
  const sort = { key, desc: search.desc ?? LIBRARY_SORT_DEFAULT_DESC[key] };
  return search.type === undefined
    ? sort
    : librarySortForKind(sort, search.type);
};

/** An item's use over the last 90 days: how often, by how many people, and
 *  per week, oldest week first; and its use whatever the age: how often, and
 *  when last. */
export type LibraryUsage = {
  uses: number;
  people: number;
  weekly: readonly number[];
  allTime: { uses: number; lastUsedAt: string | null };
};

/** The member who last changed an item, as the list endpoints summarize
 *  them. */
export type LibraryEditor = {
  id: string;
  name: string;
  image: string | null;
};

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
  /** Who made that change; `null` when no member is known for it (a
   *  built-in item, a starter skill, a former member). */
  updatedBy: LibraryEditor | null;
  /** Its use over the last 90 days; `null` for a kind whose uses are not
   *  counted (a clause). */
  usage: LibraryUsage | null;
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
