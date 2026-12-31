import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { UploadIcon } from "@stll/ui/icons";
import {
  ListEmpty,
  ListGroupCount,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import {
  ListGroup,
  ListGroupAction,
  ListGroupHeading,
  ListGroupTitle,
  ListItemMedia,
} from "@stll/ui/list-shell";

import { DocumentIcon } from "@/components/document-icon";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { Timestamp } from "@/components/timestamp";
import { SharepointFirstUseImportAction } from "@/features/sharepoint/sharepoint-first-use-import";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { isFileDisplayable } from "@/lib/types";

import {
  OverviewDocumentsList,
  OverviewGroupHeader,
} from "./overview-view.pending";

const RECENT_DOCUMENTS_SHOWN = 3;

type RecentEntity = {
  createdAt: string;
  createdBy: string | null;
  encrypted: boolean;
  entityId: string;
  fieldId: string | null;
  kind: string;
  mimeType: string | null;
  name: string;
  pdfFileId: string | null;
  propertyId: string | null;
  updatedAt: string | null;
};

type OverviewDocumentsProps = {
  documentCount: number;
  /** The matter's Files view; absent when the matter has none. */
  filesViewId: string | undefined;
  onUpload: () => void;
  recent: readonly RecentEntity[];
  workspaceId: string;
};

export const OverviewDocuments = ({
  documentCount,
  filesViewId,
  onUpload,
  recent,
  workspaceId,
}: OverviewDocumentsProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const canUpload = usePermissions({ entity: ["create"] });
  const documents = recent
    .filter(({ kind }) => kind === "document")
    .slice(0, RECENT_DOCUMENTS_SHOWN);
  return (
    <ListGroup className="flex-1">
      <OverviewGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle>
            {t("search.recentDocuments")}
            {documentCount > 0 && (
              <ListGroupCount count={format.number(documentCount)} />
            )}
          </ListGroupTitle>
        </ListGroupHeading>
        {filesViewId !== undefined && documentCount > documents.length && (
          <ListGroupAction>
            <Button
              render={
                <Link
                  params={{ workspaceId, viewId: filesViewId }}
                  to="/workspaces/$workspaceId/$viewId"
                />
              }
              size="sm"
              variant="ghost"
            >
              {t("common.showAll")}
            </Button>
          </ListGroupAction>
        )}
      </OverviewGroupHeader>
      <OverviewDocumentsList>
        {documentCount === 0 && (
          <ListItem layout="wrap">
            <ListItemContent>
              <ListItemTitle>{t("workspaces.noDocuments")}</ListItemTitle>
            </ListItemContent>
            {canUpload && (
              <ListItemActions>
                <SharepointFirstUseImportAction
                  size="sm"
                  workspaceId={workspaceId}
                />
                <Button onClick={onUpload} size="sm" variant="outline">
                  <UploadIcon />
                  {t("workspaces.uploadDocuments")}
                </Button>
              </ListItemActions>
            )}
          </ListItem>
        )}
        {documentCount > 0 && documents.length === 0 && (
          <ListEmpty>{t("workspaces.overview.noRecentDocuments")}</ListEmpty>
        )}
        {documents.map((document) => (
          <DocumentRow
            document={document}
            key={document.entityId}
            workspaceId={workspaceId}
          />
        ))}
      </OverviewDocumentsList>
    </ListGroup>
  );
};

const DocumentRow = ({
  document,
  workspaceId,
}: {
  document: RecentEntity;
  workspaceId: string;
}) => {
  const { entityId, fieldId, mimeType, name, pdfFileId, propertyId } = document;
  const canOpen =
    fieldId !== null &&
    mimeType !== null &&
    isFileDisplayable({
      encrypted: document.encrypted,
      fileName: name,
      mimeType,
      pdfFileId,
    });
  const title = (
    <span className="min-w-0 text-start">
      <ListItemTitle>{name}</ListItemTitle>
    </span>
  );
  return (
    <ListItem className="relative" surface={canOpen ? "pressable" : "plain"}>
      <ListItemMedia>
        <DocumentIcon className="size-4" mimeType={mimeType ?? undefined} />
      </ListItemMedia>
      <ListItemContent>
        {canOpen ? (
          <Button
            className="static min-w-0 justify-start after:absolute after:inset-0"
            onClick={() =>
              useInspectorTabsStore.getState().openFile({
                entityId,
                fileName: name,
                id: fieldId,
                label: name,
                mimeType,
                pdfFileId,
                propertyId: propertyId ?? undefined,
                workspaceId,
              })
            }
            variant="plain"
          >
            {title}
          </Button>
        ) : (
          title
        )}
        {document.createdBy !== null && (
          <ListItemDescription>{document.createdBy}</ListItemDescription>
        )}
      </ListItemContent>
      <Timestamp
        className="text-muted-foreground shrink-0 text-sm"
        format="relative"
        value={document.updatedAt ?? document.createdAt}
      />
    </ListItem>
  );
};
