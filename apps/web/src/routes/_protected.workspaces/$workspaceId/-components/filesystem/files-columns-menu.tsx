import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Columns3Icon, PlusIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";

import { BulkAddColumns } from "@/components/workspaces/bulk-add-columns";
import { usePropertiesCountLimit } from "@/components/workspaces/hooks/use-limits";
import { ColumnToggleItems } from "@/components/workspaces/table/column-toggle";
import { usePermissions } from "@/hooks/use-permissions";
import type { WorkspaceProperty, WorkspaceView } from "@/lib/types";
import { useUpdateView } from "@/lib/workspaces/mutations/views";

import { useMatterColumnToggleGroups } from "../view/matter-column-toggle-groups";
import { standardFilesHiddenProperties } from "./tree-view-columns.logic";

type Props = {
  workspaceId: string;
  view: WorkspaceView<"filesystem">;
  properties: WorkspaceProperty[];
};

// Keep the undo snapshot in the tree when the menu moves between the
// empty view and the populated header (e.g. after clearing a filter).
export const useFilesColumnsMenu = ({
  workspaceId,
  view,
  properties,
}: Props) => {
  const t = useTranslations();
  const allowed = usePermissions({ property: ["create"] });
  const atLimit = usePropertiesCountLimit(workspaceId);
  const canAdd = allowed && !atLimit;
  const [adding, setAdding] = useState(false);
  const [snapshot, setSnapshot] = useState<{
    viewId: string;
    hidden: string[];
  } | null>(null);
  const previous = snapshot?.viewId === view.id ? snapshot.hidden : null;
  const update = useUpdateView(workspaceId);
  const groups = useMatterColumnToggleGroups(
    properties.filter((property) => property.content.type !== "file"),
    true,
  );
  const hidden = view.layout.hiddenProperties;
  const standard = standardFilesHiddenProperties(properties);
  const isStandard =
    hidden.length === standard.length &&
    standard.every((id) => hidden.includes(id));
  const save = (hiddenProperties: string[], undo: string[] | null = null) => {
    if (update.isPending) {
      return;
    }
    update.mutate(
      { viewId: view.id, layout: { type: "filesystem", hiddenProperties } },
      {
        onSuccess: () =>
          setSnapshot(undo ? { viewId: view.id, hidden: undo } : null),
      },
    );
  };
  return (
    <>
      <Menu key={view.id}>
        <MenuTrigger
          aria-label={t("common.columns")}
          render={<Button size="icon-xs" variant="ghost" />}
        >
          <Columns3Icon />
        </MenuTrigger>
        <MenuPopup align="end">
          <p className="text-muted-foreground px-2 py-1 text-xs">
            {t("workspaces.filesystem.sharedColumns")}
          </p>
          <ColumnToggleItems
            disabled={update.isPending}
            groups={groups}
            hidden={hidden}
            onChange={(next) => save(next)}
          />
          <MenuSeparator />
          {isStandard && previous ? (
            <MenuItem
              disabled={update.isPending}
              closeOnClick={false}
              onClick={() => save(previous)}
            >
              {t("common.undo")}
            </MenuItem>
          ) : (
            <MenuItem
              disabled={update.isPending || isStandard}
              closeOnClick={false}
              onClick={() => save(standard, hidden)}
            >
              {t("workspaces.filesystem.standardColumns")}
            </MenuItem>
          )}
          {canAdd && (
            <MenuItem onClick={() => setAdding(true)}>
              <PlusIcon />
              {t("workspaces.properties.newColumn")}
            </MenuItem>
          )}
        </MenuPopup>
      </Menu>
      {canAdd && (
        <BulkAddColumns
          triggerVariant="none"
          target={{ kind: "workspace", workspaceId }}
          open={adding}
          onOpenChange={setAdding}
        />
      )}
    </>
  );
};
