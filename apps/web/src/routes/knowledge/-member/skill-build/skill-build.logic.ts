import { panic } from "better-result";

import { SKILL_RESOURCE_PATH_PATTERN } from "@stll/api-contract/agent-skills";
import { publicCountriesFor } from "@stll/api-contract/public-country-capability";
import type {
  SkillBuildChanges,
  SkillBuildCheck,
  SkillBuildFolderEntry,
  SkillBuildSource,
} from "@stll/api-contract/skill-build";
import { skillBuildSourceKey } from "@stll/api-contract/skill-build";
import { compareByLocale } from "@stll/collation";
import {
  COUNTRY_ALPHA3_BY_CODE,
  type CountryCode,
  countryCodeFromAlpha3,
} from "@stll/country-codes";

import type { FileTreeNode } from "@/components/file-tree/file-tree";

/** The entry file every skill has. A file name, not copy. */
export const SKILL_ENTRY_FILE = "SKILL.md";

/** The EU as public law names it, beside its member countries. */
const EUROPEAN_UNION = "EU";

export type SkillCountryOption = { code: string; label: string };

type SkillCountryOptionsArgs = {
  /** A country's name in the interface language. */
  countryLabel: (code: CountryCode) => string;
  euLabel: string;
  isEuMember: (code: CountryCode) => boolean;
  /** A stored country outside the offered ones stays selectable. */
  keep: string | null;
  locale: string;
  practiceJurisdictions: readonly CountryCode[];
  /** Joins a member country's name with the EU's. */
  withEuLaw: (country: string) => string;
};

/**
 * The countries a skill can be built for: where the organization practises,
 * first, then every other country whose law stella can search.
 */
export const skillCountryOptions = ({
  countryLabel,
  euLabel,
  isEuMember,
  keep,
  locale,
  practiceJurisdictions,
  withEuLaw,
}: SkillCountryOptionsArgs): SkillCountryOption[] => {
  const option = (code: string): SkillCountryOption => {
    if (code === EUROPEAN_UNION) {
      return { code, label: euLabel };
    }
    const alpha2 = countryCodeFromAlpha3(code);
    if (alpha2 === null) {
      return { code, label: code };
    }
    const label = countryLabel(alpha2);
    return { code, label: isEuMember(alpha2) ? withEuLaw(label) : label };
  };
  const compareLabel = compareByLocale(locale);
  const practised = [
    ...new Set(
      practiceJurisdictions.map((code) => COUNTRY_ALPHA3_BY_CODE[code]),
    ),
  ];
  const practisedCodes = new Set<string>(practised);
  const searchable = new Set<string>([
    ...publicCountriesFor("legislation", "search"),
    ...publicCountriesFor("caseLaw", "search"),
  ]);
  if (keep !== null) {
    searchable.add(keep);
  }
  return [
    ...practised.map(option),
    ...[...searchable]
      .filter((code) => !practisedCodes.has(code))
      .map(option)
      .toSorted((a, b) => compareLabel(a.label, b.label)),
  ];
};

const parentPath = (path: string) => path.split("/").slice(0, -1).join("/");
const lastSegment = (path: string) => path.split("/").at(-1) ?? path;

/**
 * The tree of a skill's files. A node's id is its path, and the entry file is
 * left out: the page always draws it first.
 */
export const skillFileNodes = (
  entries: readonly { path: string; type: "file" | "folder" }[],
  locale: string,
): FileTreeNode[] => {
  const root: FileTreeNode[] = [];
  const childrenByFolder = new Map<string, FileTreeNode[]>([["", root]]);
  const ensureFolder = (path: string): FileTreeNode[] => {
    const existing = childrenByFolder.get(path);
    if (existing !== undefined) {
      return existing;
    }
    const children: FileTreeNode[] = [];
    childrenByFolder.set(path, children);
    ensureFolder(parentPath(path)).push({
      id: path,
      name: lastSegment(path),
      kind: "folder",
      children,
    });
    return children;
  };
  for (const { path, type } of entries) {
    if (type === "folder") {
      ensureFolder(path);
    } else if (path !== SKILL_ENTRY_FILE) {
      ensureFolder(parentPath(path)).push({
        id: path,
        name: lastSegment(path),
        kind: "file",
      });
    }
  }
  const compareName = compareByLocale(locale);
  const sort = (siblings: FileTreeNode[]) => {
    siblings.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === "folder" ? -1 : 1;
      }
      return compareName(a.name, b.name);
    });
    for (const { children } of siblings) {
      if (children !== undefined) {
        sort(children);
      }
    }
  };
  sort(root);
  return root;
};

export const countFiles = (node: FileTreeNode): number =>
  node.kind === "file"
    ? 1
    : (node.children ?? []).reduce((sum, child) => sum + countFiles(child), 0);

type RelocateArgs = {
  entries: readonly SkillBuildFolderEntry[];
  from: string;
  to: string;
};

/**
 * The proposal with one file or folder at another path, and everything in a
 * folder with it. Null when the new path is not a valid one, is taken, or
 * lies inside the folder being moved.
 */
export const relocateEntry = ({
  entries,
  from,
  to,
}: RelocateArgs): SkillBuildFolderEntry[] | null => {
  if (!SKILL_RESOURCE_PATH_PATTERN.test(to) || to.startsWith(`${from}/`)) {
    return null;
  }
  const isTaken = entries.some(
    ({ path }) => path === to || path.startsWith(`${to}/`),
  );
  if (isTaken) {
    return null;
  }
  return entries.map((entry) => {
    if (entry.path === from) {
      return { ...entry, path: to };
    }
    return entry.path.startsWith(`${from}/`)
      ? { ...entry, path: `${to}${entry.path.slice(from.length)}` }
      : entry;
  });
};

export const renamedPath = (path: string, name: string): string => {
  const parent = parentPath(path);
  return parent === "" ? name : `${parent}/${name}`;
};

export const movedPath = (path: string, folder: string): string =>
  folder === "" ? lastSegment(path) : `${folder}/${lastSegment(path)}`;

const SOURCE_GROUP_BY_KIND = {
  statute: "law",
  case_law: "law",
  book: "books",
  extra: "extras",
} as const satisfies Record<SkillBuildSource["kind"], string>;

/** A group on the Sources tab. */
export type SkillSourceGroup =
  (typeof SOURCE_GROUP_BY_KIND)[SkillBuildSource["kind"]];

/** The groups in the order the tab shows them. */
export const SKILL_SOURCE_GROUPS: readonly SkillSourceGroup[] = [
  ...new Set(Object.values(SOURCE_GROUP_BY_KIND)),
];

export const sourcesInGroup = (
  sources: readonly SkillBuildSource[],
  group: SkillSourceGroup,
) => sources.filter(({ kind }) => SOURCE_GROUP_BY_KIND[kind] === group);

/** Sources the skill has; a book still to be added is not one. */
export const countSources = (sources: readonly SkillBuildSource[]): number =>
  sources.filter(({ reference }) => reference.type !== "wanted").length;

/** Folder a skill keeps its files in; naming it on every row says nothing. */
const REFERENCES_PREFIX = "references/";

/** The folder a check belongs to, or the file itself at the skill's root. */
const checkFolder = (path: string): string => {
  const isFile = /\.[^./]+$/u.test(path);
  const folder = isFile ? parentPath(path) : path;
  const named = folder === "" ? path : folder;
  return named.startsWith(REFERENCES_PREFIX)
    ? named.slice(REFERENCES_PREFIX.length)
    : named;
};

export type SkillCheckFolder = {
  folder: string;
  /** Citations that match their source, corrected ones included. */
  checked: number;
  corrected: number;
  unverified: number;
};

/** A corrected citation; `id` tells apart two alike in one file. */
export type SkillCorrection = Extract<
  SkillBuildCheck,
  { state: "corrected" }
> & { id: string };

export type SkillChecksSummary = {
  checked: number;
  corrected: SkillCorrection[];
  folders: SkillCheckFolder[];
  total: number;
  unverified: number;
};

export const summarizeChecks = (
  checks: readonly SkillBuildCheck[],
  locale: string,
): SkillChecksSummary => {
  const folders = new Map<string, SkillCheckFolder>();
  const corrected: SkillChecksSummary["corrected"] = [];
  let unverified = 0;
  for (const check of checks) {
    const name = checkFolder(check.path);
    const folder = folders.get(name) ?? {
      folder: name,
      checked: 0,
      corrected: 0,
      unverified: 0,
    };
    folders.set(name, folder);
    switch (check.state) {
      case "checked":
        folder.checked += 1;
        break;
      case "corrected":
        folder.checked += 1;
        folder.corrected += 1;
        corrected.push({
          ...check,
          id: `${check.path}#${String(corrected.length)}`,
        });
        break;
      case "unverified":
        folder.unverified += 1;
        unverified += 1;
        break;
      default:
        check satisfies never;
        panic("Unknown citation check state");
    }
  }
  const compareFolder = compareByLocale(locale);
  return {
    checked: checks.length - unverified,
    corrected,
    folders: [...folders.values()].toSorted((a, b) =>
      compareFolder(a.folder, b.folder),
    ),
    total: checks.length,
    unverified,
  };
};

/** What the author changes on the page. */
export type SkillBuildEdit =
  | { type: "country"; country: string | null }
  | { type: "language"; language: string | null }
  | { type: "remove_source"; key: string }
  | { type: "relocate"; from: string; to: string };

/** What the page may write; the checks are the chat's. */
export type SkillBuildPageChanges = Omit<SkillBuildChanges, "checks">;

type EditableBuild = {
  folders: readonly SkillBuildFolderEntry[];
  sources: readonly SkillBuildSource[];
};

/**
 * What an edit writes over the build as it stands now, so that repeating it
 * after someone else's change keeps that change. Null when it no longer
 * applies.
 */
export const changesOfEdit = (
  build: EditableBuild | null,
  edit: SkillBuildEdit,
): SkillBuildPageChanges | null => {
  switch (edit.type) {
    case "country":
      return { country: edit.country };
    case "language":
      return { language: edit.language };
    case "remove_source": {
      const sources = build?.sources ?? [];
      const kept = sources.filter(
        (source) => skillBuildSourceKey(source) !== edit.key,
      );
      return kept.length === sources.length ? null : { sources: kept };
    }
    case "relocate": {
      const entries = build?.folders ?? [];
      if (!entries.some(({ path }) => isAtOrUnder(path, edit.from))) {
        return null;
      }
      const folders = relocateEntry({ entries, ...edit });
      return folders === null ? null : { folders };
    }
    default:
      edit satisfies never;
      return panic("Unknown skill build edit");
  }
};

const isAtOrUnder = (path: string, ancestor: string) =>
  path === ancestor || path.startsWith(`${ancestor}/`);
