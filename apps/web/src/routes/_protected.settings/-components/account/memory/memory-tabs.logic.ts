/** The kinds of memory, each a tab of the page; "Mine" opens first. */
export const MEMORY_TABS = [
  { key: "mine", labelKey: "common.you" },
  { key: "firm", labelKey: "settings.menu.yourFirm" },
  { key: "matter", labelKey: "common.matter" },
] as const;
