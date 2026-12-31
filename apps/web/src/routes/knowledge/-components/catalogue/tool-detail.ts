import type { CatalogueDisplayEntry } from "@/lib/knowledge/catalogue-types";

import type { ToolDetailKind, ToolDetailPayload } from "./tool-detail-view";

/**
 * Build the inspector tab id for a given catalogue entry. The kind
 * is part of the id because (kind, slug) is the catalogue's actual
 * uniqueness key; using slug alone would collapse an MCP and a skill
 * sharing the same slug onto the same tab.
 */
export const toolDetailTabId = (kind: ToolDetailKind, slug: string): string =>
  `tool-detail:${kind}:${slug}`;

/** The skill a chat starts with, for an entry chat can run as one. */
export const catalogueEntryChatSkill = (
  entry: CatalogueDisplayEntry,
): ToolDetailPayload["activeSkill"] =>
  entry.kind === "skill" && entry.chatSkillId !== null
    ? {
        skillDisplayName: entry.displayName,
        skillId: entry.chatSkillId,
        skillName: entry.slug,
      }
    : undefined;

export const getToolDetailPayload = (
  entry: CatalogueDisplayEntry,
  organizationId: string,
): ToolDetailPayload => {
  const activeSkill = catalogueEntryChatSkill(entry);

  return {
    kind: entry.kind,
    slug: entry.slug,
    organizationId,
    ...(activeSkill === undefined ? {} : { activeSkill }),
    iconHint: {
      icon: entry.icon,
      skillIcon: entry.skillIcon,
      iconUrl: entry.iconUrl ?? null,
    },
  };
};
