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
      {/* The row stays a grid row with one cell across every column, and
          that cell's one control is this button: the whole row is the
          target, and the label names it. Its content stays pinned to the
          select column while the grid scrolls sideways. */}
      <WorkspaceGridCell
        className="overflow-visible border-e-0 border-t p-0 text-sm"
        style={{ gridColumn: "1 / -1" }}
      >
        <AddEntityMenu
          onFolderCreated={onFolderCreated}
          render={
            <Button
              className="flex size-full min-w-0 items-stretch justify-start"
              focusRing="inside"
              variant="plain"
            >
              <span
                className="sticky flex items-stretch"
                style={{
                  insetInlineStart: table
                    .getColumn(selectColId)
                    ?.getStart("start"),
                }}
              >
                <span
                  aria-hidden="true"
                  className="flex shrink-0 items-center justify-center border-e"
                  style={{ width: table.getColumn(selectColId)?.getSize() }}
                >
                  <PlusIcon className="size-3.5" />
                </span>
                <span className="flex items-center px-2">
                  {t("workspaces.uploadDocuments")}
                </span>
              </span>
            </Button>
          }
          uploadOnly
          workspaceId={workspaceId}
        />
      </WorkspaceGridCell>
    </WorkspaceGridRow>
  );
};
