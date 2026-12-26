import { documentCommentKey } from "@stll/api-contract/document-comment";
import type { DocumentCommentRef } from "@stll/api-contract/notifications";

import {
  isEntityActiveInMainRoute,
  isFileActiveInMainRoute,
} from "@/components/chat/entity-route-detect";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  definedFields,
  type FileTabSourceField,
  toRequestedFileTab,
} from "@/components/inspector/open-entities.logic";
import { getCoreTranslator } from "@/i18n/i18n-store";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import type { EmailCitationSource } from "@/lib/files/email-citations";
import type { OfficeCitationSource } from "@/lib/files/office-citations";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceEntity } from "@/lib/types";
import type { CurrentWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";

/**
 * The pane collapses with the failure message: a document still showing there
 * would read as the one that was asked for.
 */
const hideInspectorAfterFailedOpen = () => {
  useInspectorTabsStore.getState().setMinimized(true);
};

const openDisplayableFile = ({
  documentOnScreen,
  comment,
  entityId,
  fields,
  label,
  workspaceId,
}: {
  comment?: DocumentCommentRef | undefined;
  /** The main document page the tab defers to; `undefined` for a tab that
   * must open on its preview. */
  documentOnScreen: CurrentWorkspaceDocument;
  entityId: string;
  fields: Iterable<FileTabSourceField>;
  label: string;
  workspaceId: string;
}) => {
  const tab = toRequestedFileTab({ entityId, fields, label, workspaceId });
  if (tab === null) {
    return false;
  }
  useInspectorTabsStore.getState().openFile({
    ...tab,
    // The file is already in the main view; don't compete with
    // it — open the inspector to its metadata view so the
    // mention click reveals fields/properties instead of
    // re-rendering the same document.
    ...(isEntityActiveInMainRoute({ entityId, workspaceId }, documentOnScreen)
      ? { metadataLane: "expanded" as const }
      : {}),
  });
  if (comment !== undefined) {
    useInspectorTabsStore.getState().setFileFacet(tab.id, "preview");
    useInspectorCommandStore.getState().requestDocxComment({
      tabId: tab.id,
      commentKey: documentCommentKey(comment),
    });
  }
  return true;
};

type OpenEntityFileFieldArgs = {
  entityId: string;
  fieldId: string;
  fields: Iterable<FileTabSourceField>;
  label: string;
  workspaceId: string;
};

/** Open one exact file field instead of falling back to an entity's first
 * displayable file. Source-bound citations rely on this distinction when an
 * entity carries several attachments or representations. */
export const openEntityFileFieldInInspector = ({
  entityId,
  fieldId,
  fields,
  label,
  workspaceId,
}: OpenEntityFileFieldArgs): boolean => {
  for (const field of fields) {
    if (field.id !== fieldId) {
      continue;
    }
    const opened = openDisplayableFile({
      // A cited field opens on its preview even when it is the main view.
      documentOnScreen: undefined,
      entityId,
      fields: [field],
      label,
      workspaceId,
    });
    if (opened) {
      useInspectorTabsStore.getState().setFileFacet(fieldId, "preview");
    }
    return opened;
  }
  return false;
};

type OpenEntityResult =
  | { type: "opened" }
  | { type: "folder"; entityId: string; workspaceId: string }
  | { type: "unsupported" };

const openEntityByKind = ({
  entityId,
  kind,
  label,
  workspaceId,
}: {
  entityId: string;
  kind: string;
  label: string;
  workspaceId: string;
}): OpenEntityResult | null => {
  if (kind === "task") {
    useInspectorTabsStore
      .getState()
      .openTask({ taskId: entityId, workspaceId, label });
    return { type: "opened" };
  }

  if (kind === "folder") {
    return { type: "folder", entityId, workspaceId };
  }

  return null;
};

/** Open an entity reference from chat. Documents open in the
 *  file inspector, tasks open in the task inspector, and folders
 *  are returned to the caller for route-level navigation. */
type OpenEntityInInspectorOptions = {
  /** The main document page (`getCurrentWorkspaceDocument`): an entity it
   * already shows opens on its metadata instead. */
  documentOnScreen: CurrentWorkspaceDocument;
  entity?: Pick<WorkspaceEntity, "fields" | "kind"> | undefined;
  entityId: string;
  /** One exact file of the document; without it, its first displayable file. */
  fieldId?: string | undefined;
  /** A comment to show in the file that holds it. */
  comment?: DocumentCommentRef | undefined;
  label: string;
  workspaceId: string;
};

type RequestedFile = Pick<OpenEntityInInspectorOptions, "comment" | "fieldId">;

const requestedFields = <TField extends FileTabSourceField>(
  fields: Iterable<TField>,
  { comment, fieldId }: RequestedFile,
): TField[] =>
  [...fields].filter(
    ({ id, propertyId }) =>
      (fieldId === undefined || id === fieldId) &&
      (comment === undefined || propertyId === comment.propertyId),
  );

export const openEntityInInspector = async ({
  comment,
  documentOnScreen,
  entity,
  entityId,
  fieldId,
  label,
  workspaceId,
}: OpenEntityInInspectorOptions): Promise<OpenEntityResult> => {
  if (!workspaceId) {
    return { type: "unsupported" };
  }

  if (entity !== undefined) {
    const openedByKind = openEntityByKind({
      entityId,
      kind: entity.kind,
      label,
      workspaceId,
    });
    if (openedByKind) {
      return openedByKind;
    }

    const opened = openDisplayableFile({
      comment,
      documentOnScreen,
      entityId,
      fields: requestedFields(definedFields(entity), { comment, fieldId }),
      label,
      workspaceId,
    });
    if (opened) {
      return { type: "opened" };
    }
    hideInspectorAfterFailedOpen();
    notifyUserProblem(
      "entity-open",
      getCoreTranslator()("errors.actionFailed"),
    );
    return { type: "unsupported" };
  }

  try {
    const response = await api
      .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
      .entity({ entityId: toSafeId<"entity">(entityId) })
      .get();

    const data = unwrapApiResponse(response);

    const responseLabel = data.name;
    const openedByKind = openEntityByKind({
      entityId,
      kind: data.kind,
      label: responseLabel,
      workspaceId,
    });
    if (openedByKind) {
      return openedByKind;
    }

    const opened = openDisplayableFile({
      comment,
      documentOnScreen,
      entityId,
      fields: requestedFields(data.fields, { comment, fieldId }),
      label: responseLabel,
      workspaceId,
    });

    if (opened) {
      return { type: "opened" };
    }

    hideInspectorAfterFailedOpen();
    const t = getCoreTranslator();
    notifyUserProblem("entity-open", t("errors.actionFailed"));
    return { type: "unsupported" };
  } catch (error) {
    getAnalytics().captureError(error, {
      fingerprintKey: "openEntityInInspector:failure",
      scope: { type: "handler", handlerId: "openEntityInInspector:failure" },
    });
    hideInspectorAfterFailedOpen();
    const t = getCoreTranslator();
    notifyUserError(error, t("errors.actionFailed"));
    return { type: "unsupported" };
  }
};

type OpenSourceBoundEntityFileArgs = {
  entityId: string;
  entityVersionId: string;
  fieldId: string;
  isCurrent?: (() => boolean) | undefined;
  workspaceId: string;
};

/** Resolve a server-minted citation target against the current workspace and
 * open the exact field it names. The entity read is the authorization and
 * ownership check; a stale or mismatched field never falls back to a sibling
 * file, because that would make a valid citation land on the wrong source. */
export const openSourceBoundEntityFile = async ({
  entityId,
  entityVersionId,
  fieldId,
  isCurrent = () => true,
  workspaceId,
}: OpenSourceBoundEntityFileArgs): Promise<boolean> => {
  try {
    const response = await api
      .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
      .entity({ entityId: toSafeId<"entity">(entityId) })
      .field({ fieldId: toSafeId<"field">(fieldId) })
      .file.get();
    const data = unwrapApiResponse(response);
    if (
      isCurrent() &&
      data.entityVersionId === entityVersionId &&
      data.file !== null
    ) {
      const inspector = useInspectorTabsStore.getState();
      inspector.openFile({
        id: fieldId,
        entityId,
        label: data.file.fileName,
        fileName: data.file.fileName,
        mimeType: data.file.mimeType,
        pdfFileId: data.file.pdfFileId,
        propertyId: data.file.propertyId,
        workspaceId,
      });
      inspector.setFileFacet(fieldId, "preview");
      return true;
    }

    if (isCurrent()) {
      hideInspectorAfterFailedOpen();
    }
    const t = getCoreTranslator();
    notifyUserProblem("entity-open", t("errors.actionFailed"));
    return false;
  } catch (error) {
    getAnalytics().captureError(error, {
      fingerprintKey: "openSourceBoundEntityFile:failure",
      scope: {
        type: "handler",
        handlerId: "openSourceBoundEntityFile:failure",
      },
    });
    if (isCurrent()) {
      hideInspectorAfterFailedOpen();
    }
    const t = getCoreTranslator();
    notifyUserError(error, t("errors.actionFailed"));
    return false;
  }
};

type OpenFileCitationSourceOptions<TSource> = {
  /** The main document page (`getCurrentWorkspaceDocument`): a file field
   * it already shows opens on its metadata instead. */
  documentOnScreen: CurrentWorkspaceDocument;
  source: TSource;
  workspaceId: string;
};

const openFileCitationSource = ({
  documentOnScreen,
  source,
  workspaceId,
}: OpenFileCitationSourceOptions<
  EmailCitationSource | OfficeCitationSource
>): void => {
  const inspector = useInspectorTabsStore.getState();
  const sameAsMainRoute = isFileActiveInMainRoute(
    { entityId: source.entityId, fieldId: source.fieldId, workspaceId },
    documentOnScreen,
  );
  inspector.openFile({
    id: source.fieldId,
    entityId: source.entityId,
    label: source.entityName ?? source.fileName,
    fileName: source.fileName,
    mimeType: source.mimeType,
    pdfFileId: source.pdfFileId,
    propertyId: source.propertyId,
    workspaceId,
    ...(sameAsMainRoute ? { metadataLane: "expanded" as const } : {}),
  });
  inspector.setFileFacet(source.fieldId, "preview");
};

export const openEmailCitationSource = (
  options: OpenFileCitationSourceOptions<EmailCitationSource>,
): void => openFileCitationSource(options);

export const openOfficeCitationSource = (
  options: OpenFileCitationSourceOptions<OfficeCitationSource>,
): void => openFileCitationSource(options);
