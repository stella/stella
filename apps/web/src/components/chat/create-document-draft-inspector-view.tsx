import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { cn } from "@stll/ui/utils";

import type { CreateDocumentDraftPayload } from "@/components/chat/create-document-draft.logic";
import { DocumentIcon } from "@/components/document-icon";
import { FramePart } from "@/components/frame-part";
import { InspectorTabHeader } from "@/components/inspector/inspector-tab-header";
import type {
  InspectorRailIconProps,
  InspectorViewRenderProps,
} from "@/components/inspector/view-registry";
import { RecoverableViewerBoundary } from "@/components/viewer/recoverable-viewer-boundary";

const loadDraft = async () => {
  const module =
    await import("@/components/chat/create-document-draft-inspector-editor");
  return { default: module.CreateDocumentDraftInspectorEditor };
};

export const CreateDocumentDraftInspector = ({
  tab,
  onClose,
}: InspectorViewRenderProps<CreateDocumentDraftPayload>) => {
  const t = useTranslations();
  return (
    <div className="bg-background flex min-h-0 flex-1 flex-col overflow-hidden">
      <InspectorTabHeader label={tab.label} onClose={onClose} />
      <RecoverableViewerBoundary key={tab.id} surface="chat-draft-docx">
        <FramePart
          load={loadDraft}
          props={{ payload: tab.payload }}
          place="inline"
          pending={
            <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center p-6 text-sm">
              {t("common.loading")}
            </div>
          }
        />
      </RecoverableViewerBoundary>
    </div>
  );
};

export const CreateDocumentDraftRailIcon = ({
  active,
  tab,
}: InspectorRailIconProps<CreateDocumentDraftPayload>) => (
  <DocumentIcon
    className={cn(active ? "size-3.5" : "size-3.5 opacity-70")}
    fileName={tab.label}
    mimeType={DOCX_MIME_TYPE}
  />
);
