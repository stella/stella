import { useTranslations } from "use-intl";

import { PROPERTY_SORT_KINDS, VIEW_SORTS_MAX } from "@stll/api-contract";
import { SortChips as WorkspaceSortChips } from "@stll/workspace-ui/sorts";
import type { SortableProperty } from "@stll/workspace-ui/sorts";

import { sortDirectionLabels } from "@/components/workspaces/properties/sort-property.logic";
import type { ViewLayout, WorkspaceProperty } from "@/lib/types";
import { usePropertyDisplayName } from "@/lib/workspaces/property-display-name";

type SortChipsProps = {
  sorts: ViewLayout["sorts"];
  properties: WorkspaceProperty[];
  onUpdate: (sorts: ViewLayout["sorts"]) => void;
};

/** The properties a view can be sorted by, named for the reader. */
export const useSortableProperties = (
  properties: WorkspaceProperty[],
): SortableProperty[] => {
  const displayName = usePropertyDisplayName();
  return properties.flatMap((property) => {
    const sortKind = PROPERTY_SORT_KINDS[property.content.type];
    return sortKind === null
      ? []
      : [
          {
            id: property.id,
            name: displayName(property),
            type: property.content.type,
            sortKind,
          },
        ];
  });
};

/**
 * The view's sorts as chips, with this app's wording and property list; the
 * View menu adds one.
 */
export const SortChips = ({ sorts, properties, onUpdate }: SortChipsProps) => {
  const t = useTranslations();
  const sortable = useSortableProperties(properties);

  return (
    <WorkspaceSortChips
      addSort="elsewhere"
      labels={{
        addSort: t("common.sort"),
        remove: t("common.remove"),
        directions: sortDirectionLabels((key) => t(key)),
      }}
      maxSorts={VIEW_SORTS_MAX}
      onUpdate={onUpdate}
      properties={sortable}
      sorts={sorts}
    />
  );
};
