import { useQuery } from "@tanstack/react-query";
import { useMatch } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import {
  resolveFileRenameSubmission,
  splitFileName,
} from "@stll/api-contract/file-name-edit";
import { BidiText } from "@stll/ui/bidi-text";
import {
  BreadcrumbItem,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@stll/ui/breadcrumb";
import { TruncatedText } from "@stll/ui/truncated-text";

import { DocumentSwitcher } from "@/components/breadcrumbs/document-switcher";
import { NameWithSwitcher } from "@/components/breadcrumbs/name-with-switcher";
import {
  canRenameDocumentCrumb,
  resolveCrumbRenameShortcut,
} from "@/components/breadcrumbs/pdf-breadcrumb.logic";
import { BreadcrumbQueryContent } from "@/components/breadcrumbs/query-content";
import { KEPT_CRUMB, TrailLink } from "@/components/breadcrumbs/shared";
import { DocumentIcon } from "@/components/document-icon";
import { DocxDocumentStatus } from "@/components/docx/docx-document-status";
import { DOCX_EDITOR_SLOT } from "@/components/docx/docx-editor-host.logic";
import { fileExtensionSuffix } from "@/components/file-extension-suffix";
import { InlineEdit } from "@/components/inline-edit";
import Tooltip from "@/components/tooltip";
import { useInlineRename } from "@/hooks/use-inline-rename";
import { usePermissions } from "@/hooks/use-permissions";
import { detached } from "@/lib/detached";
import { fileMetadataOptions } from "@/lib/files/file-metadata-query";
import { queryView } from "@/lib/query-view.logic";
import { useRenameEntity } from "@/lib/workspaces/mutations/entities";

export const PdfBreadcrumb = () => {
  const tCommon = useTranslations("common");
  const pdfMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId/$viewId/document",
    shouldThrow: false,
  });

  const { workspaceId = "", viewId = "" } = pdfMatch?.params ?? {};
  const { entity, field, justification, justificationPage, pdfPage, pdfMode } =
    pdfMatch?.search ?? {};
  const fieldId = field ?? "";
  const entityId = entity ?? "";
  const currentSearch = {
    entity,
    field,
    justification,
    justificationPage,
    pdfPage,
    pdfMode: undefined,
  };
  const fileMetadata = fileMetadataOptions({ workspaceId, fieldId });
  const fileQuery = useQuery({
    ...fileMetadata,
    enabled: pdfMatch !== undefined && fieldId.length > 0,
    select: (file) => ({
      fileName: file.fileName,
      originalMimeType: file.originalMimeType,
    }),
  });
  const fileNameView = queryView(fileQuery);
  const file = fileNameView.type === "items" ? fileNameView.items : undefined;
  const fileName = file?.fileName;
  const canUpdateEntity = usePermissions({ entity: ["update"] });
  const renameEntity = useRenameEntity();

  const storedName = fileName ?? fieldId;
  const { baseName } = splitFileName(storedName);

  const rename = useInlineRename({
    initial: baseName,
    onCommit: (value) => {
      const submission = resolveFileRenameSubmission({
        draft: value,
        currentName: storedName,
      });
      if (submission.type === "discard") {
        return;
      }
      renameEntity.mutate({ workspaceId, entityId, name: submission.name });
    },
  });

  if (!pdfMatch) {
    return null;
  }

  if (fileNameView.type !== "items") {
    return <BreadcrumbQueryContent view={fileNameView} />;
  }

  // While the rename is in flight the crumb shows the submitted name and
  // offers no editor, so a second rename cannot race the first.
  const pendingName = renameEntity.isPending
    ? renameEntity.variables.name
    : null;

  // Until the metadata lands there is no stored name to edit, only the
  // `fieldId` the crumb falls back to; a commit then would rename the document
  // to that id.
  const isRenameable =
    fileName !== undefined &&
    canRenameDocumentCrumb({
      entityId,
      canUpdateEntity,
      isLastCrumb: pdfMode === undefined,
    });

  return (
    <>
      <BreadcrumbQueryContent view={fileNameView} />
      <BreadcrumbItem {...KEPT_CRUMB}>
        {/* The stored file's type, not the PDF the viewer renders from it. */}
        <DocumentIcon
          className="size-3.5 shrink-0"
          fileName={storedName}
          mimeType={file?.originalMimeType}
        />
        {/* Switching away while pages are being organized would drop the
            unsaved arrangement, so the caret waits until that ends. */}
        <NameWithSwitcher
          switcher={
            rename.state.mode !== "edit" &&
            pendingName === null &&
            pdfMode === undefined &&
            entityId.length > 0 ? (
              <DocumentSwitcher
                entityId={entityId}
                fieldId={fieldId}
                fileName={storedName}
                viewId={viewId}
                workspaceId={workspaceId}
              />
            ) : null
          }
        >
          {(() => {
            if (rename.state.mode === "edit") {
              return (
                <InlineEdit
                  inputAriaLabel={tCommon("documentName")}
                  onCancel={rename.cancel}
                  onChange={rename.setDraft}
                  onCommit={() => {
                    detached(rename.commit(), "pdf-breadcrumb.commit");
                  }}
                  suffix={fileExtensionSuffix(storedName)}
                  value={rename.state.draft}
                />
              );
            }

            if (pendingName !== null) {
              return (
                <BreadcrumbPage>
                  <TruncatedText
                    className="max-w-64 whitespace-pre"
                    render={<BidiText as="span" />}
                  >
                    {pendingName}
                  </TruncatedText>
                </BreadcrumbPage>
              );
            }

            const crumbLink = (
              <TrailLink
                isParent={pdfMode !== undefined}
                className="hover:text-foreground max-w-64 min-w-0"
                params={{ workspaceId, viewId }}
                onDoubleClick={(event) => {
                  if (!isRenameable) {
                    return;
                  }
                  // Keeps the second click from selecting the crumb text; the
                  // first click's navigation to this same route already ran.
                  event.preventDefault();
                  rename.startEditing(baseName);
                }}
                onKeyDown={(event) => {
                  if (
                    !isRenameable ||
                    resolveCrumbRenameShortcut(event.key) === "ignore"
                  ) {
                    return;
                  }
                  event.preventDefault();
                  rename.startEditing(baseName);
                }}
                search={currentSearch}
                to="/workspaces/$workspaceId/$viewId/document"
                {...(isRenameable ? { "aria-keyshortcuts": "F2" } : {})}
              >
                <TruncatedText className="whitespace-pre" render={<BidiText />}>
                  {storedName}
                </TruncatedText>
              </TrailLink>
            );

            if (!isRenameable) {
              return crumbLink;
            }

            return (
              <Tooltip
                content={tCommon("doubleClickToRename")}
                render={crumbLink}
              />
            );
          })()}
        </NameWithSwitcher>
        <DocxDocumentStatus
          document={{ entityId, fileFieldId: fieldId, workspaceId }}
          header={DOCX_EDITOR_SLOT.main}
        />
      </BreadcrumbItem>
      {pdfMode !== undefined && (
        <>
          <BreadcrumbSeparator className="shrink-0" />
          <BreadcrumbItem className="shrink-0">
            <BreadcrumbPage>{tCommon("editing")}</BreadcrumbPage>
          </BreadcrumbItem>
        </>
      )}
    </>
  );
};
