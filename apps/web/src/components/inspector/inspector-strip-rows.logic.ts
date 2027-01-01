import { PANE_STRIP_ROWS_CEILING } from "@/lib/account/presentation-prefs/preferences";

type InspectorStripRowsInput = {
  collapsedGroupIds: readonly string[];
  groups: {
    visibleGroups: readonly {
      group: { id: string };
      tabs: readonly unknown[];
    }[];
    ungroupedTabs: readonly unknown[];
  };
};

/**
 * The strip's rows from top to bottom as the presentation cookie keeps them:
 * `g` heads a group, `t` is a tab. Shape only, no name and no id.
 */
export const inspectorStripRows = ({
  collapsedGroupIds,
  groups: { visibleGroups, ungroupedTabs },
}: InspectorStripRowsInput): string => {
  const grouped = visibleGroups.map(({ group, tabs }) =>
    collapsedGroupIds.includes(group.id) ? "g" : `g${"t".repeat(tabs.length)}`,
  );
  return [...grouped, "t".repeat(ungroupedTabs.length)]
    .join("")
    .slice(0, PANE_STRIP_ROWS_CEILING);
};
