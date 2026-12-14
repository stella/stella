import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { PlusIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { SELECT_COLUMN_SIZE } from "@/components/workspaces/table/workspace-grid";
import { guideAnchor } from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { AddEntityMenu } from "@/routes/_protected.workspaces/$workspaceId/-components/add-entity-menu";

type TableWithUploadFooterProps = {
  children: ReactNode;
  workspaceId: string;
  onFolderCreated?: ((entityId: string) => void) | undefined;
};

/** The native scrollbars belong to the body, above the fixed-height footer. */
export const TableWithUploadFooter = ({
  children,
  workspaceId,
  onFolderCreated,
}: TableWithUploadFooterProps) => {
  const t = useTranslations();
  const uploadLabel = t("workspaces.uploadDocuments");

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">{children}</div>
      <div
        className={cn(
          "bg-background text-muted-foreground hover:text-foreground shrink-0 border-t",
          TOOLBAR_ROW_HEIGHT,
        )}
        {...guideAnchor(GUIDE_ANCHORS.documentsUpload)}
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
                aria-hidden="true"
                className="flex shrink-0 items-center justify-center border-e"
                style={{ width: SELECT_COLUMN_SIZE }}
              >
                <PlusIcon className="size-3.5" />
              </span>
              <TruncatedText
                className="self-center px-2"
                hint={false}
                title={uploadLabel}
              >
                {uploadLabel}
              </TruncatedText>
            </Button>
          }
          uploadOnly
          workspaceId={workspaceId}
        />
      </div>
    </div>
  );
};
