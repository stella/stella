import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";
import type { ToolFilterEntry, ToolFilters } from "@/lib/tools-catalogue";

export const PUBLIC_TOOL_TASK_LABEL_KEY = {
  "review-agreements": "publicTools.discovery.tasks.reviewAgreements",
  "research-precedents": "publicTools.discovery.tasks.researchPrecedents",
  "verify-organizations": "publicTools.discovery.tasks.verifyOrganizations",
  "protect-client-data": "publicTools.discovery.tasks.protectClientData",
  "prepare-documents": "publicTools.discovery.tasks.prepareDocuments",
} as const satisfies Record<string, TranslationKey>;
export type PublicToolTask = keyof typeof PUBLIC_TOOL_TASK_LABEL_KEY;
export const PUBLIC_TOOL_TASKS = keysOf(PUBLIC_TOOL_TASK_LABEL_KEY);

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

export const PUBLIC_TOOL_GROUP_LABEL_KEY = {
  skills: "catalogue.filter.skills",
  "data-sources": "publicTools.discovery.groups.dataSources",
  included: "publicTools.discovery.groups.included",
} as const satisfies Record<string, TranslationKey>;
export type PublicToolGroup = keyof typeof PUBLIC_TOOL_GROUP_LABEL_KEY;
export const PUBLIC_TOOL_GROUPS = keysOf(PUBLIC_TOOL_GROUP_LABEL_KEY);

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
