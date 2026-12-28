import type { ComponentType } from "react";

import { useTranslations } from "use-intl";

import { ClockIcon, HashIcon, SparklesIcon, UserIcon } from "@stll/ui/icons";
import { PropertyIcon } from "@stll/workspace-ui/property-icon";

import { getInternalPropertyId } from "@/components/workspaces/entity-utils";
import type { ColumnToggleGroup } from "@/components/workspaces/table/column-toggle";
import type { TranslationKey } from "@/i18n/types";
import type { WorkspaceProperty } from "@/lib/types";
import { usePropertyDisplayName } from "@/lib/workspaces/property-display-name";

const METADATA_COLUMNS = [
  {
    id: getInternalPropertyId("created-by"),
    labelKey: "common.author",
    icon: UserIcon,
  },
  {
    id: getInternalPropertyId("updated-at"),
    labelKey: "common.lastUpdated",
    icon: ClockIcon,
  },
  {
    id: getInternalPropertyId("version"),
    labelKey: "common.version",
    icon: HashIcon,
  },
] as const satisfies readonly {
  id: string;
  labelKey: TranslationKey;
  icon: ComponentType<{ className?: string }>;
}[];

/**
 * A matter's toggleable columns: its metadata, the properties someone fills
 * in, and the ones AI answers.
 *
 * In Table, verdict properties render as a badge inside their ASK column rather than a
 * column of their own, so they are omitted: toggling one would target a
 * column that does not exist. Files shows these separately.
 */
export const useMatterColumnToggleGroups = (
  properties: WorkspaceProperty[],
  includeVerdicts = false,
): ColumnToggleGroup[] => {
  const t = useTranslations();
  const displayName = usePropertyDisplayName();
  const propertyColumns = (tool: WorkspaceProperty["tool"]["type"]) =>
    properties
      .filter((property) => property.tool.type === tool)
      .map((property) => ({
        id: property.id,
        name: displayName(property),
        icon: <PropertyIcon type={property.content.type} />,
      }));

  return [
    {
      id: "metadata",
      label: t("common.metadata"),
      columns: METADATA_COLUMNS.map((meta) => ({
        id: meta.id,
        name: t(meta.labelKey),
        icon: <meta.icon className="size-4" />,
      })),
    },
    {
      id: "properties",
      label: t("common.properties"),
      columns: propertyColumns("manual-input"),
    },
    {
      id: "ai",
      label: (
        <>
          <SparklesIcon className="me-1 inline size-3" />
          {t("workspaces.views.aiGenerated")}
        </>
      ),
      columns: [
        ...propertyColumns("ai-model"),
        ...(includeVerdicts ? propertyColumns("playbook-verdict") : []),
      ],
    },
  ];
};
