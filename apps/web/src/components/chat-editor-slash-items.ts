import { panic } from "better-result";

import { AGENT_SKILLS_CHAT_METADATA_MAX } from "@stll/api-contract";
import {
  compareSkillMenuPosition,
  joinSkillMenu,
} from "@stll/api-contract/skill-menu";
import { DEFAULT_SKILL_ICON } from "@stll/ui/skill-icon";
import type { SkillIconName } from "@stll/ui/skill-icon";

import type {
  SlashItem,
  SlashSkillScope,
} from "@/components/chat/prompt-slash-extension";
import type { InstalledSkillListRow } from "@/lib/knowledge/queries";
import { getReservedChatCommands } from "@/lib/reserved-chat-commands";
import type { ReservedChatCommandContext } from "@/lib/reserved-chat-commands";

type SkillChangeFields = Pick<
  InstalledSkillListRow,
  "createdAt" | "origin" | "updatedAt" | "updatedBy"
>;

/**
 * Who last changed an installed skill, read from its `updatedBy`: the member
 * and when, stella for a starter skill no one has changed since it was seeded,
 * or no one known (a system write, a former member).
 */
export type SkillLastChange =
  | {
      type: "member";
      user: NonNullable<InstalledSkillListRow["updatedBy"]>;
      at: InstalledSkillListRow["updatedAt"];
    }
  | { type: "stella" }
  | { type: "unknown" };

export const skillLastChange = ({
  createdAt,
  origin,
  updatedAt,
  updatedBy,
}: SkillChangeFields): SkillLastChange => {
  if (updatedBy !== null) {
    return { type: "member", user: updatedBy, at: updatedAt };
  }
  // A seeded row carries one time in both columns until a change moves
  // `updatedAt`; a system write leaves it alone.
  return origin === "default" && updatedAt === createdAt
    ? { type: "stella" }
    : { type: "unknown" };
};

type SlashSkillRow = {
  description: string;
  enabled: boolean;
  /** Absent for a built-in skill, which carries the common one. */
  icon?: SkillIconName;
  id: string;
  name: string;
  scope: SlashSkillScope;
  slug: string;
  command?: string | null;
};

type SlashSkillPage = {
  builtIn: readonly SlashSkillRow[];
  installed: readonly SlashSkillRow[];
};

type SuggestionRow = SlashSkillRow &
  SkillChangeFields &
  Pick<InstalledSkillListRow, "usage">;

/**
 * Which skills a prompt input offers as chips: everything the caller can use
 * (chat, template fields) or the organization's team skills alone, for a
 * prompt whose output is shared matter data (property prompts) and so must
 * not depend on one member's private skill. Built-in skills ship with
 * Stella for every member, so the team catalog keeps them.
 */
export const SKILL_CHIP_CATALOG = {
  caller: "caller",
  team: "team",
} as const;

export type SkillChipCatalog =
  (typeof SKILL_CHIP_CATALOG)[keyof typeof SKILL_CHIP_CATALOG];

export const skillPagesForChips = (
  pages: readonly SlashSkillPage[],
  catalog: SkillChipCatalog,
): readonly SlashSkillPage[] => {
  switch (catalog) {
    case SKILL_CHIP_CATALOG.caller:
      return pages;
    case SKILL_CHIP_CATALOG.team:
      return pages.map((page) => ({
        ...page,
        installed: page.installed.filter((row) => row.scope === "team"),
      }));
    default: {
      catalog satisfies never;
      return panic(`Unhandled skill chip catalog: ${String(catalog)}`);
    }
  }
};

/**
 * Ids of the skills chat cannot offer, as the server decided them
 * (`chatUnavailableSkillsOptions`): a skill that needs a tool chat lacks is
 * never offered in a menu. `undefined` until the server has answered: no
 * skill is offered before then, so none that chat cannot finish slips in.
 */
export type UnavailableSkillIds = ReadonlySet<string> | undefined;

const isOfferedInChat = (
  skillId: string,
  unavailableSkillIds: UnavailableSkillIds,
): boolean =>
  unavailableSkillIds !== undefined && !unavailableSkillIds.has(skillId);

type BuildChatSlashItemsInput = {
  catalog?: SkillChipCatalog;
  skillPages: readonly SlashSkillPage[] | undefined;
  unavailableSkillIds: UnavailableSkillIds;
  /**
   * Reserved-command availability context. Reserved commands only have
   * submit handling on the chat composers, so `null`/absent keeps them out
   * of other editors (workspace property prompts, template studio) that
   * reuse this builder.
   */
  reservedCommands?: ReservedChatCommandContext | null;
};

/** Never let a partial page claim a slug owned by a later page. */
export const skillPagesInCatalog = <Row extends SlashSkillRow>(
  pages:
    | readonly {
        builtIn: readonly SlashSkillRow[];
        installed: readonly Row[];
      }[]
    | undefined,
  catalogIds: ReadonlySet<string> | undefined,
) =>
  catalogIds === undefined
    ? undefined
    : pages?.map((page) => ({
        builtIn: page.builtIn.filter((row) => catalogIds.has(row.id)),
        installed: page.installed.filter((row) => catalogIds.has(row.id)),
      }));

export const buildChatSlashItems = ({
  catalog = SKILL_CHIP_CATALOG.caller,
  skillPages,
  unavailableSkillIds,
  reservedCommands = null,
}: BuildChatSlashItemsInput): SlashItem[] => {
  const commandItems: SlashItem[] = reservedCommands
    ? getReservedChatCommands(reservedCommands).map((command) => ({
        kind: "command" as const,
        command,
      }))
    : [];

  const {
    visibleRows: installedSkillRows,
    shadowSlugs: enabledInstalledSlugs,
  } = getChatVisibleInstalledSkillRows(
    skillPages && skillPagesForChips(skillPages, catalog),
    unavailableSkillIds,
    catalog,
  );
  const firstSkillPage = skillPages?.at(0);
  const builtInSkillRows = firstSkillPage
    ? firstSkillPage.builtIn.filter(
        (row) =>
          row.enabled &&
          !enabledInstalledSlugs.has(row.slug) &&
          isOfferedInChat(row.id, unavailableSkillIds),
      )
    : [];
  return [
    ...commandItems,
    ...joinSkillMenu({
      builtIn: builtInSkillRows.map(toSkillItem),
      installed: installedSkillRows
        .filter((row) => !row.command)
        .map(toSkillItem),
      withCommand: installedSkillRows
        .filter((row) => row.command)
        .map(toSkillItem),
    }),
  ];
};

const toSkillItem = (row: SlashSkillRow): SlashItem => ({
  kind: "skill",
  skill: {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    icon: row.icon ?? DEFAULT_SKILL_ICON,
    scope: row.scope,
    command: row.command ?? null,
  },
});

export const suggestedSkillsFromPages = (
  skillPages: readonly { installed: readonly SuggestionRow[] }[] | undefined,
  unavailableSkillIds: UnavailableSkillIds,
) => {
  const { visibleRows } = getChatVisibleInstalledSkillRows(
    skillPages,
    unavailableSkillIds,
  );
  return visibleRows.flatMap((row) =>
    row.command && row.scope !== "built-in"
      ? [
          {
            id: row.id,
            scope: row.scope,
            slug: row.slug,
            name: row.name,
            icon: row.icon ?? DEFAULT_SKILL_ICON,
            command: row.command,
            description: row.description,
            lastChange: skillLastChange(row),
            usage: row.usage,
          },
        ]
      : [],
  );
};

const getChatVisibleInstalledSkillRows = <Row extends SlashSkillRow>(
  skillPages: readonly { installed: readonly Row[] }[] | undefined,
  unavailableSkillIds: UnavailableSkillIds,
  catalog: SkillChipCatalog = SKILL_CHIP_CATALOG.caller,
) => {
  const visibleRows: Row[] = [];
  const shadowSlugs = new Set<string>();
  if (skillPages === undefined) {
    return { visibleRows, shadowSlugs };
  }
  // Apply the chat-metadata cap to enabled installed rows before
  // building either set, so the window matches what the backend
  // `load-skill` sees: rows beyond the cap are invisible to the model,
  // so they must not shadow built-ins or appear as skill chips.
  const chatVisibleEnabled = skillPages
    .flatMap((page) => page.installed)
    .filter((row) => row.enabled)
    .toSorted(compareSkillMenuPosition)
    .slice(
      0,
      catalog === SKILL_CHIP_CATALOG.team
        ? undefined
        : AGENT_SKILLS_CHAT_METADATA_MAX,
    );
  // The resolver picks the first slug even if this chat cannot run it.
  for (const row of chatVisibleEnabled) {
    if (shadowSlugs.has(row.slug)) {
      continue;
    }
    shadowSlugs.add(row.slug);
    if (isOfferedInChat(row.id, unavailableSkillIds)) {
      visibleRows.push(row);
    }
  }
  return { visibleRows, shadowSlugs };
};
