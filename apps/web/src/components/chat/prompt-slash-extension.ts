import { Extension } from "@tiptap/core";
import type { Editor } from "@tiptap/core";
import { ReactRenderer } from "@tiptap/react";
import { Suggestion } from "@tiptap/suggestion";
import type { SuggestionOptions, SuggestionProps } from "@tiptap/suggestion";

import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import type { SkillIconName } from "@stll/ui/skill-icon";

import { insertPastedTextChip } from "@/components/chat-pasted-text-extension";
import type { PastedTextAttrs } from "@/components/chat-pasted-text-extension";
import { PromptSlashList } from "@/components/chat/prompt-slash-list";
import type { InstalledSkillListRow } from "@/lib/knowledge/queries";
import type { ReservedChatCommand } from "@/lib/reserved-chat-commands";

export type SlashSkillScope = InstalledSkillListRow["scope"] | "built-in";

type SlashSkill = {
  id: string;
  name: string;
  /** Slug used by the AI's `load-skill` tool. */
  slug: string;
  description: string;
  icon: SkillIconName;
  scope: SlashSkillScope;
  command?: string | null;
};

export type SlashItem =
  | { kind: "skill"; skill: SlashSkill }
  | { kind: "command"; command: ReservedChatCommand };

/**
 * Build the pasted-text chip attrs a slash item inserts. Shared by the
 * `/`-triggered suggestion (which replaces the typed trigger range) and the
 * composer (+) menu's Skills submenu (which inserts at the cursor with no
 * range to replace) so both surfaces produce the identical chip.
 */
export const slashItemChipAttrs = (item: SlashItem): PastedTextAttrs => {
  if (item.kind === "command") {
    return {
      label: item.command.name,
      source: "command",
      text: item.command.command,
    };
  }

  return {
    label: item.skill.name,
    source: "skill",
    text: item.skill.slug,
  };
};

const insertSlashItem = (
  editor: Editor,
  range: { from: number; to: number },
  item: SlashItem,
) => {
  insertPastedTextChip(editor, slashItemChipAttrs(item), {
    replaceRange: range,
  });
};

const PLUGIN_NAME = "promptSlash";

type PromptSlashOptions = {
  suggestion: Omit<SuggestionOptions<SlashItem, SlashItem>, "editor">;
};

/** A slash after whitespace or at paragraph start opens the skill and command menu. */
export const PromptSlash = Extension.create<PromptSlashOptions>({
  name: PLUGIN_NAME,

  addOptions() {
    return {
      suggestion: {
        char: "/",
        allowSpaces: false,
        items: () => [],
        command: ({ editor, range, props }) => {
          insertSlashItem(editor, range, props);
        },
      },
    };
  },

  addProseMirrorPlugins() {
    return [
      Suggestion({
        editor: this.editor,
        ...this.options.suggestion,
      }),
    ];
  },
});

export const slashItemSearchFields = (item: SlashItem) => {
  if (item.kind === "command") {
    const { name, command } = item.command;
    return [name, command];
  }
  const { name, slug, command, description } = item.skill;
  return [name, slug, command, description];
};

const filterItems = (items: SlashItem[], query: string): SlashItem[] =>
  filterBySearchQuery({ items, query, fields: slashItemSearchFields });

/**
 * Build the Suggestion config used by `PromptSlash`. `getItems`
 * is read on every keystroke so the host can refresh skills and commands
 * (and any future kinds) without re-creating the extension.
 */
export const createPromptSlashSuggestion = (
  getItems: () => SlashItem[],
): Omit<SuggestionOptions<SlashItem, SlashItem>, "editor"> => ({
  char: "/",
  allowSpaces: false,
  items: ({ query }) => filterItems(getItems(), query),

  command: ({ editor, range, props }) => {
    insertSlashItem(editor, range, props);
  },

  render: () => {
    let component: ReactRenderer<
      ReturnType<NonNullable<SuggestionOptions["render"]>>,
      SuggestionProps<SlashItem>
    > | null = null;

    return {
      onStart: (props: SuggestionProps<SlashItem>) => {
        if (!props.clientRect) {
          return;
        }
        component = new ReactRenderer(PromptSlashList, {
          props,
          editor: props.editor,
        });
      },
      onUpdate: (props: SuggestionProps<SlashItem>) => {
        component?.updateProps(props);
      },
      onKeyDown: (props) => Boolean(component?.ref?.onKeyDown?.(props)),
      onExit: () => {
        component?.destroy();
        component = null;
      },
    };
  },
});
