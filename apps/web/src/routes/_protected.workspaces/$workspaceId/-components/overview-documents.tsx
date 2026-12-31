import { useState } from "react";

import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ContextMenuSurface, type CursorAnchor } from "@stll/ui/entity-actions";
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
import { PersonMentionLabel } from "@/components/person-mention-label";
import { Timestamp } from "@/components/timestamp";
import { SharepointFirstUseImportAction } from "@/features/sharepoint/sharepoint-first-use-import";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { queryView } from "@/lib/query-view.logic";
import type { WorkspaceEntity } from "@/lib/types";
import { isFileDisplayable } from "@/lib/types";
import { useQueryViewError } from "@/lib/use-query-view";
import { useRenameEntity } from "@/lib/workspaces/mutations/entities";
import { entitiesWindowOptions } from "@/lib/workspaces/queries/entities";

import { FileNameEditor } from "./entry-name-editor";
import {
  OverviewDocumentActions,
  OverviewDocumentsList,
  OverviewGroupHeader,
} from "./overview-view.pending";
import { RowActions } from "./row-actions";

const RECENT_DOCUMENTS_SHOWN = 3;

type RecentEntity = {
  createdAt: string;
  createdBy: string | null;
  createdByImage: string | null;
  createdByDeletedAt: string | null;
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
  const rows = useInfiniteQuery({
    ...entitiesWindowOptions({
      workspaceId,
      filters: [],
      sorts: [],
      entityIds: documents.map((doc) => doc.entityId),
    }),
    enabled: documents.length > 0,
  });
  const view = queryView(rows);
  useQueryViewError(view, "OverviewDocuments:rows");
  const entities =
    view.type === "items"
      ? view.items.pages.flatMap((page) => page.entities)
      : [];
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
            entity={entities.find(
              (item) => item.entityId === document.entityId,
            )}
            key={document.entityId}
            workspaceId={workspaceId}
          />
        ))}
      </OverviewDocumentsList>
    </ListGroup>
  );
};

const DocumentRow = ({
  entity,
  document,
  workspaceId,
}: {
  document: RecentEntity;
  entity: WorkspaceEntity | undefined;
  workspaceId: string;
}) => {
  const { entityId, fieldId, mimeType, name, pdfFileId, propertyId } = document;
  const [menu, setMenu] = useState<{ anchor: CursorAnchor | null } | null>(
    null,
  );
  const [editing, setEditing] = useState(false);
  const rename = useRenameEntity();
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
  const readTitle = canOpen ? (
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
  );
  return (
    <ContextMenuSurface
      disabled={!entity || editing}
      onOpenContextMenu={({ anchor }) => setMenu({ anchor })}
      render={
        <ListItem
          className="group/row relative"
          surface={canOpen ? "pressable" : "plain"}
        />
      }
    >
      <ListItemMedia>
        <DocumentIcon className="size-4" fileName={name} mimeType={mimeType} />
      </ListItemMedia>
      <ListItemContent>
        {editing ? (
          <FileNameEditor
            name={name}
            onClose={() => setEditing(false)}
            onRename={(value) =>
              rename.mutate({ workspaceId, entityId, name: value })
            }
          />
        ) : (
          readTitle
        )}
        {document.createdBy !== null && (
          <ListItemDescription>
            <PersonMentionLabel
              mention={{
                name: document.createdBy,
                image: document.createdByImage,
                deletedAt: document.createdByDeletedAt,
              }}
            />
          </ListItemDescription>
        )}
      </ListItemContent>
      <Timestamp
        className="text-muted-foreground shrink-0 text-sm"
        format="relative"
        value={document.updatedAt ?? document.createdAt}
      />
      <OverviewDocumentActions>
        {entity && (
          <RowActions
            workspaceId={workspaceId}
            entity={entity}
            anchor={menu?.anchor}
            open={menu !== null}
            onOpenChange={(open) =>
              setMenu((current) =>
                open ? (current ?? { anchor: null }) : null,
              )
            }
            onRename={() => setEditing(true)}
          />
        )}
      </OverviewDocumentActions>
    </ContextMenuSurface>
  );
};
