import { useTranslations } from "use-intl";

import { openFilePicker } from "@stll/ui/file-picker";
import { UploadIcon } from "@stll/ui/icons";
import { ToolbarIconAction } from "@stll/ui/toolbar-icon-action";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { MatterTarget } from "@/components/workspaces/matter-context-menu";
import { usePermissions } from "@/hooks/use-permissions";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";
import { MatterHeaderMenu } from "@/routes/_protected.workspaces/$workspaceId/-components/matter-header-menu";
import { useTrailEndsAtMatter } from "@/routes/_protected.workspaces/$workspaceId/-components/use-trail-ends-at-matter";

type MatterHeaderActionsProps = {
  /** Absent until the matter has been read. */
  matter: MatterTarget | undefined;
  workspaceId: string;
};

/**
 * The matter's actions, published into the app header so they are at hand on
 * every matter tab (overview, table, files, correspondence): the upload, then
 * one menu with everything else. An open document owns the header instead, so
 * they step out there.
 */
export const MatterHeaderActions = ({
  matter,
  workspaceId,
}: MatterHeaderActionsProps) => {
  const t = useTranslations("workspaces");
  const [, createFileEntities] = useCreateFileEntities(workspaceId);
  const label = t("uploadDocuments");
  const canUpload = usePermissions({ entity: ["create"] });
  const showMatterActions = useTrailEndsAtMatter();

  if (!showMatterActions) {
    return null;
  }

  return (
    <ChromeHeaderActions>
      {canUpload && (
        <ToolbarIconAction
          density="header"
          icon={<UploadIcon className="size-4" />}
          label={label}
          onClick={() => {
            openFilePicker({
              multiple: true,
              onPick: (files) => {
                createFileEntities({ files, parentId: null });
              },
            });
          }}
        />
      )}
      {matter !== undefined && (
        <MatterHeaderMenu
          matter={matter}
          onOpenInfo={() =>
            useInspectorTabsStore.getState().openMatter({
              workspaceId,
              label: matter.name,
              color: matter.color,
            })
          }
        />
      )}
    </ChromeHeaderActions>
  );
};
