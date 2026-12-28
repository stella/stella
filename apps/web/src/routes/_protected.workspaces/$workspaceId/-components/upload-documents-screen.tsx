import { useTranslations } from "use-intl";

import { openFilePicker } from "@stll/ui/file-picker";
import { UploadIcon } from "@stll/ui/icons";

import { EmptyScreen } from "@/components/empty-screen";
import { DocumentsPreview } from "@/components/empty-screen-scenes";
import { guideAnchor } from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import { SharepointFirstUseImportAction } from "@/features/sharepoint/sharepoint-first-use-import";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";

/**
 * A matter view's first-use screen: no documents yet, and the upload that
 * adds the first. Rendered only as a `CollectionEmpty` `noRecords`, so a find
 * or filter that hides every row never reaches it.
 */
export const UploadDocumentsFirstUseScreen = ({
  workspaceId,
}: {
  workspaceId: string;
}) => {
  const t = useTranslations("workspaces");
  const [isPending, createFileEntities] = useCreateFileEntities(workspaceId);

  return (
    <EmptyScreen
      description={t("emptyDocuments.description")}
      secondaryAction={
        <SharepointFirstUseImportAction workspaceId={workspaceId} />
      }
      label={t("emptyDocuments.title")}
      icon={UploadIcon}
      preview={<DocumentsPreview />}
      disabledReason={isPending ? t("files.uploading") : undefined}
      onClick={() =>
        openFilePicker({
          multiple: true,
          onPick: (files) => {
            createFileEntities({ files, parentId: null });
          },
        })
      }
      {...guideAnchor(GUIDE_ANCHORS.documentsUpload)}
    />
  );
};
