import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { PlusIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { getInternalColId } from "@/components/workspaces/entity-utils";
import type { WorkspaceTable } from "@/components/workspaces/table/types";
import {
  WorkspaceGridCell,
  WorkspaceGridRow,
} from "@/components/workspaces/table/workspace-grid";
import { guideAnchor } from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { AddEntityMenu } from "@/routes/_protected.workspaces/$workspaceId/-components/add-entity-menu";

const selectColId = getInternalColId("select");
// Add-row is chrome, not data: it recedes (muted, single hairline border) and
// surfaces on hover so it doesn't compete with the rows above it.
const bottomRowClassName = `sticky bottom-0 z-20 text-muted-foreground hover:text-foreground ${TOOLBAR_ROW_HEIGHT}`;

type BottomRowProps = {
  workspaceId: string;
  table: WorkspaceTable;
  onFolderCreated?: ((entityId: string) => void) | undefined;
};

export const BottomRow = ({
  workspaceId,
  table,
  onFolderCreated,
}: BottomRowProps) => {
  const t = useTranslations();

  return (
    <WorkspaceGridRow
      className={cn(bottomRowClassName)}
      {...guideAnchor(GUIDE_ANCHORS.documentsUpload)}
    >
      <WorkspaceGridCell
        aria-hidden="true"
        className="z-10 flex items-center justify-center border-t"
        role="presentation"
        style={{
          insetInlineStart: table.getColumn(selectColId)?.getStart("start"),
          position: "sticky",
        }}
      >
        <PlusIcon className="size-3.5" />
      </WorkspaceGridCell>
      <WorkspaceGridCell
        className="z-10 flex items-stretch border-e-0 border-t p-0 text-sm"
        style={{
          insetInlineStart: table.getColumn(selectColId)?.getSize(),
          position: "sticky",
        }}
      >
        {/* The row stays a grid row; its one control is this button, so the
            label names it and the grid keeps its row semantics. */}
        <AddEntityMenu
          onFolderCreated={onFolderCreated}
          render={
            <Button
              className="flex w-full min-w-0 items-center"
              focusRing="inside"
              variant="plain"
            >
              <span className="px-2">{t("workspaces.uploadDocuments")}</span>
            </Button>
          }
          uploadOnly
          workspaceId={workspaceId}
        />
      </WorkspaceGridCell>
      <WorkspaceGridCell
        aria-hidden="true"
        className="border-t"
        role="presentation"
        style={{ gridColumn: "3 / -1" }}
      />
    </WorkspaceGridRow>
  );
};
