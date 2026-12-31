import { useRef } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  DownloadIcon,
  LanguagesIcon,
  MoreHorizontalIcon,
  PrinterIcon,
  ScanSearchIcon,
  XIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { ToolbarIconAction } from "@stll/ui/toolbar-icon-action";
import { useIsMobile } from "@stll/ui/use-mobile";

import { useDocxDocumentStatusStore } from "@/components/docx/docx-document-status-store";
import type { DocxDocumentRoom } from "@/components/docx/docx-document-status-store";
import { docxEditorHostKey } from "@/components/docx/docx-editor-host.logic";
import type { DocxEditorDocument } from "@/components/docx/docx-editor-host.logic";
import {
  DownloadRenditionMenuItems,
  DownloadSplitButton,
} from "@/components/inspector/download-rendition-menu";
import {
  type DownloadRendition,
  type DownloadVariant,
  getPrimaryDownloadVariant,
} from "@/components/inspector/file-download-service.logic";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { detached } from "@/lib/detached";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import {
  DocxDocumentPeople,
  otherDocxDocumentPeople,
  useDocxDocumentPeople,
} from "@/routes/_protected.workspaces/$workspaceId/-components/document/docx-document-people";
import type { CollaborationPresenceUser } from "@/routes/_protected.workspaces/$workspaceId/-components/document/docx-document-people";
import { TranslateDocumentDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/translate-document-dialog";
import { usePrintFile } from "@/routes/_protected.workspaces/-components/use-print-file";

type DocumentFileActionsProps = {
  canTranslate: boolean;
  document: DocxEditorDocument;
  downloadRenditions: readonly DownloadRendition[];
  entityVersionKey: number | string;
  onDownload: (variant: DownloadVariant) => void;
  /** `null` while the review is on screen already. */
  onReview: (() => void) | null;
  viewId: string;
};

/**
 * What can be done with the open document, at the end of the row its name
 * stands in: who is in it, its review, its download, and one "…" with the
 * rest. A phone keeps the "…" alone, with everything in it.
 */
export const DocumentFileActions = (props: DocumentFileActionsProps) => {
  const report = useDocxDocumentStatusStore(
    (s) => s.reports[docxEditorHostKey(props.document)],
  );
  const room = report?.room ?? null;
  const actions = report?.unreadable ? { ...props, onReview: null } : props;
  return (
    <ChromeHeaderActions>
      {room === null ? (
        <FileActions {...actions} leave={null} people={NOBODY} />
      ) : (
        <SharedFileActions {...actions} room={room} />
      )}
    </ChromeHeaderActions>
  );
};

type People = {
  all: readonly CollaborationPresenceUser[];
  others: readonly CollaborationPresenceUser[];
};

const NOBODY: People = { all: [], others: [] };

const SharedFileActions = ({
  room: { awareness, leave },
  ...props
}: DocumentFileActionsProps & { room: DocxDocumentRoom }) => {
  const all = useDocxDocumentPeople(awareness);
  return (
    <FileActions
      {...props}
      leave={leave}
      people={{ all, others: otherDocxDocumentPeople(all, awareness) }}
    />
  );
};

type FileActionsProps = DocumentFileActionsProps & {
  leave: DocxDocumentRoom["leave"] | null;
  people: People;
};

const FileActions = ({
  canTranslate,
  document: { entityId, fileFieldId, workspaceId },
  downloadRenditions,
  entityVersionKey,
  leave,
  onDownload,
  onReview,
  people,
  viewId,
}: FileActionsProps) => {
  const t = useTranslations();
  const isPhone = useIsMobile();
  const menuButton = useRef<HTMLButtonElement>(null);
  const { isPrinting, print } = usePrintFile({
    fieldId: fileFieldId,
    workspaceId,
  });

  return (
    <>
      {isPhone ? (
        <DocxDocumentPeople people={people.others.slice(0, 1)} />
      ) : (
        <>
          <DocxDocumentPeople people={people.all} />
          {onReview !== null && (
            // In a tight bar the file name needs the room more than this label.
            <Button
              aria-label={t("inspector.review.title")}
              onClick={onReview}
              size="sm"
              tooltip={t("inspector.review.title")}
              variant="outline"
            >
              <ScanSearchIcon className="size-3.5" />
              <span className="ms-1 @max-[30rem]/top-bar:hidden">
                {t("inspector.review.title")}
              </span>
            </Button>
          )}
          <DownloadSplitButton
            onDownload={onDownload}
            renditions={downloadRenditions}
          />
        </>
      )}
      {/* Around the menu: a running translation is followed after both the
          menu and the dialog are closed. */}
      <TranslateDocumentDialog
        disabled={!canTranslate}
        entityId={entityId}
        entityVersionKey={entityVersionKey}
        fieldId={fileFieldId}
        isDocx
        mode="opener"
        renderOpener={(openTranslation) => (
          <Menu>
            <MenuTrigger
              render={
                <ToolbarIconAction
                  density="header"
                  icon={<MoreHorizontalIcon className="size-4" />}
                  label={t("fileDetail.documentActions")}
                  ref={menuButton}
                />
              }
            />
            <MenuPopup align="end">
              {isPhone && (
                <PhoneMenuItems
                  downloadRenditions={downloadRenditions}
                  onDownload={onDownload}
                  onReview={onReview}
                  peopleItem={
                    people.all.length > 0 && people.others.length === 0 ? (
                      <MenuGroup>
                        <MenuGroupLabel>
                          {t("fileDetail.peopleInDocument", {
                            count: people.all.length,
                          })}
                        </MenuGroupLabel>
                      </MenuGroup>
                    ) : null
                  }
                />
              )}
              <MenuItem disabled={isPrinting} onClick={print}>
                <PrinterIcon />
                {isPrinting ? t("common.printing") : t("common.print")}
              </MenuItem>
              <CapabilityAction action={{ capability: "translation" }}>
                {(capabilityProps) => (
                  <MenuItem
                    disabled={!canTranslate}
                    onClick={openTranslation}
                    {...capabilityProps}
                  >
                    <LanguagesIcon />
                    {t("common.translate")}
                  </MenuItem>
                )}
              </CapabilityAction>
              {leave !== null && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    onClick={() => {
                      detached(leave(), "document-file-actions.close");
                    }}
                  >
                    <XIcon />
                    {t("common.close")}
                  </MenuItem>
                </>
              )}
            </MenuPopup>
          </Menu>
        )}
        returnFocus={menuButton}
        viewId={viewId}
        workspaceId={workspaceId}
      />
    </>
  );
};

type PhoneMenuItemsProps = Pick<
  DocumentFileActionsProps,
  "downloadRenditions" | "onDownload" | "onReview"
> & {
  peopleItem: ReactNode;
};

const PhoneMenuItems = ({
  downloadRenditions,
  onDownload,
  onReview,
  peopleItem,
}: PhoneMenuItemsProps) => {
  const t = useTranslations();
  return (
    <>
      {peopleItem}
      {onReview !== null && (
        <MenuItem onClick={onReview}>
          <ScanSearchIcon />
          {t("inspector.review.title")}
        </MenuItem>
      )}
      <MenuItem
        onClick={() =>
          onDownload(getPrimaryDownloadVariant(downloadRenditions))
        }
      >
        <DownloadIcon />
        {t("common.download")}
      </MenuItem>
      {downloadRenditions.length > 0 && (
        <MenuSub>
          <MenuSubTrigger>
            <DownloadIcon />
            {t("workspaces.files.downloadAs")}
          </MenuSubTrigger>
          <MenuSubPopup>
            <DownloadRenditionMenuItems
              onSelect={onDownload}
              renditions={downloadRenditions}
            />
          </MenuSubPopup>
        </MenuSub>
      )}
    </>
  );
};
