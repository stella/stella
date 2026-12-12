import type { TranslationKey } from "@/i18n/types";
import type { ToolFilterEntry, ToolFilters } from "@/lib/tools-catalogue";

export const PUBLIC_TOOL_TASKS = [
  "review-agreements",
  "research-precedents",
  "verify-organizations",
  "protect-client-data",
  "prepare-documents",
] as const;

export type PublicToolTask = (typeof PUBLIC_TOOL_TASKS)[number];

export const PUBLIC_TOOL_TASK_LABEL_KEY = {
  "prepare-documents": "publicTools.discovery.tasks.prepareDocuments",
  "protect-client-data": "publicTools.discovery.tasks.protectClientData",
  "research-precedents": "publicTools.discovery.tasks.researchPrecedents",
  "review-agreements": "publicTools.discovery.tasks.reviewAgreements",
  "verify-organizations": "publicTools.discovery.tasks.verifyOrganizations",
} as const satisfies Record<PublicToolTask, TranslationKey>;

export type PublicToolBrowseEntry = ToolFilterEntry & {
  /** The manifest's own wording, searched beside the reader's language. */
  sourceCopy?: string | undefined;
  author?: string | undefined;
  description: string;
  pinned?: boolean | undefined;
};

export type PublicToolBrowseFilters = ToolFilters & {
  query: string;
  task: PublicToolTask | null;
};

export const PUBLIC_TOOL_GROUPS = [
  "skills",
  "data-sources",
  "included",
] as const;

export type PublicToolGroup = (typeof PUBLIC_TOOL_GROUPS)[number];

const publicToolGroup = (entry: PublicToolBrowseEntry): PublicToolGroup => {
  if (entry.kind === "skill") {
    return "skills";
  }
  if (entry.kind === "native-tool" && entry.pinned) {
    return "included";
  }
  return "data-sources";
};

export const groupPublicToolEntries = <T extends PublicToolBrowseEntry>(
  entries: readonly T[],
): Readonly<Record<PublicToolGroup, readonly T[]>> => {
  const groups: Record<PublicToolGroup, T[]> = {
    skills: [],
    "data-sources": [],
    included: [],
  };
  for (const entry of entries) {
    groups[publicToolGroup(entry)].push(entry);
  }
  return groups;
};
