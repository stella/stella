import { useTranslations } from "use-intl";

import { openFilePicker } from "@stll/ui/file-picker";
import { UploadIcon } from "@stll/ui/icons";
import { ToolbarIconAction } from "@stll/ui/toolbar-icon-action";

import { useTrailEndsAtMatter } from "@/components/breadcrumbs/use-trail-ends-at-matter";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { MatterTarget } from "@/components/workspaces/matter-context-menu";
import { MatterHeaderMenu } from "@/components/workspaces/matter-header-menu";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";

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
  const showMatterActions = useTrailEndsAtMatter();

  if (!showMatterActions) {
    return null;
  }

  return (
    <ChromeHeaderActions>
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
