import { useRef, useState } from "react";

import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import type { FolioFieldInsertion } from "@stll/folio-react";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useDebouncedCallback, useMountEffect } from "@stll/ui/effects";
import { Link2Icon, PlusIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { PopoverClose } from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";

import { openSourceBoundEntityFile } from "@/components/chat/entity-open";
import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIsInFolioPopup } from "@/lib/folio-popup-context";
import { isFileDisplayable } from "@/lib/types";
import { entitiesWindowOptions } from "@/lib/workspaces/queries/entities";

import {
  collectEvidenceReferences,
  evidenceFieldInsertion,
  evidenceLabel,
  isEvidenceTitle,
} from "./evidence-reference";
import type { EvidenceReference } from "./evidence-reference";

type EvidenceReferencesButtonProps = {
  canInsert: boolean;
  hasReferences: boolean;
  onClick: () => void;
};

/**
 * In the editor's bar, or a row of its "…" menu, which closes as the dialog
 * opens: left open, it would cover the dialog.
 */
export const EvidenceReferencesButton = ({
  canInsert,
  hasReferences,
  onClick,
}: EvidenceReferencesButtonProps) => {
  const t = useTranslations();
  const isInMenu = useIsInFolioPopup();

  if (!canInsert && !hasReferences) {
    return null;
  }

  const label = canInsert
    ? t("folio.insertEvidence")
    : t("folio.evidenceReferences");

  const button = (
    <Button
      aria-label={label}
      // A whole row with its name, as wide as the rows the editor draws
      // itself. The editor's own stylesheet caps the width of a control.
      className="[.folio-toolbar-host_&]:-mx-2 [.folio-toolbar-host_&]:h-9 [.folio-toolbar-host_&]:w-[calc(100%+1rem)] [.folio-toolbar-host_&]:max-w-none! [.folio-toolbar-host_&]:justify-start"
      onClick={onClick}
      size="icon"
      variant="ghost"
      tooltip={label}
    >
      <Link2Icon className="[.folio-toolbar-host_&]:ms-2 [.folio-toolbar-host_&]:me-0.5" />
      <span className="hidden min-w-0 text-sm font-normal [.folio-toolbar-host_&]:flex">
        <TruncatedText>{label}</TruncatedText>
      </span>
    </Button>
  );
  return isInMenu ? <PopoverClose render={button} /> : button;
};

type EvidenceReferencesDialogProps = {
  workspaceId: string;
  entityId: string;
  fieldId: string;
  view: EditorView | null;
  document: ProseMirrorNode | null;
  canInsert: boolean;
  editable: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Inserts a field in place of the editor selection. */
  insertField: (field: FolioFieldInsertion) => boolean;
};

export const EvidenceReferencesDialog = ({
  workspaceId,
  entityId,
  fieldId,
  view,
  document,
  canInsert,
  editable,
  open,
  onOpenChange,
  insertField,
}: EvidenceReferencesDialogProps) => {
  const t = useTranslations();

  if (!open) {
    return null;
  }

  const collected =
    document === null
      ? { references: [], invalidPositions: [] }
      : collectEvidenceReferences(document);
  const hasReferences =
    collected.references.length > 0 || collected.invalidPositions.length > 0;

  if (!canInsert && !hasReferences) {
    return null;
  }

  const dialogLabel = canInsert
    ? t("folio.insertEvidence")
    : t("folio.evidenceReferences");

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{dialogLabel}</DialogTitle>
          {canInsert && (
            <DialogDescription>{t("folio.chooseEvidence")}</DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel className="flex max-h-[70dvh] flex-col gap-4 overflow-y-auto">
          {collected.invalidPositions.length > 0 && (
            <p role="alert" className="text-destructive text-sm">
              {t("folio.evidenceUnavailable")}
            </p>
          )}
          {collected.references.length > 0 && (
            <ol className="flex flex-col gap-1">
              {collected.references.map(({ reference, number }) => (
                <li
                  key={`${reference.workspaceId}/${reference.entityId}/${reference.entityVersionId}/${reference.fieldId}`}
                >
                  <Button
                    layout="wrap"
                    className="w-full"
                    disabled={reference.workspaceId !== workspaceId}
                    disabledReason={t("folio.evidenceInDifferentMatter")}
                    onClick={() => {
                      onOpenChange(false);
                      detached(
                        openSourceBoundEntityFile(reference),
                        "evidence-reference.open-source",
                      );
                    }}
                    variant="ghost"
                  >
                    <bdi>
                      {evidenceLabel(number)}: {reference.title}
                    </bdi>
                  </Button>
                  {reference.workspaceId !== workspaceId && (
                    <p className="text-destructive text-sm">
                      {t("folio.evidenceUnavailable")}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          )}
          {canInsert && editable && view !== null && (
            <EvidenceFilePicker
              entityId={entityId}
              fieldId={fieldId}
              insertField={insertField}
              onInserted={() => onOpenChange(false)}
              view={view}
              workspaceId={workspaceId}
            />
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
};

class EvidenceSourceUnavailableError extends TaggedError(
  "EvidenceSourceUnavailableError",
)<{ message: string }> {}

class EvidenceInsertRefusedError extends TaggedError(
  "EvidenceInsertRefusedError",
)<{ message: string }> {}

type EvidenceFilePickerProps = {
  workspaceId: string;
  entityId: string;
  fieldId: string;
  view: EditorView;
  insertField: (field: FolioFieldInsertion) => boolean;
  onInserted: () => void;
};

const EvidenceFilePicker = ({
  workspaceId,
  entityId,
  fieldId: currentFieldId,
  view,
  insertField,
  onInserted,
}: EvidenceFilePickerProps) => {
  const t = useTranslations();
  const [search, setSearch] = useState("");
  const controller = useRef<AbortController | null>(null);
  useMountEffect(() => {
    const activeController = new AbortController();
    controller.current = activeController;
    return () => activeController.abort();
  });
  const updateSearch = useDebouncedCallback(setSearch, 250);
  const query = useInfiniteQuery(
    entitiesWindowOptions({
      workspaceId,
      filters: [],
      sorts: [],
      search,
      limit: 25,
      excludedKinds: ["folder"],
    }),
  );
  const files = query.data?.pages.flatMap((page) =>
    page.entities.flatMap((entity) =>
      Object.values(entity.fields).flatMap((field) => {
        if (
          field?.content.type !== "file" ||
          !isFileDisplayable(field.content) ||
          !isEvidenceTitle(field.content.fileName) ||
          (entity.entityId === entityId && field.id === currentFieldId)
        ) {
          return [];
        }
        return [
          {
            entityId: entity.entityId,
            fieldId: field.id,
            title: field.content.fileName,
          },
        ];
      }),
    ),
  );
  const reportInsertError = (error: unknown) => {
    if (controller.current?.signal.aborted !== false) {
      return;
    }
    getAnalytics().captureError(error, {
      fingerprintKey: "EvidenceFilePicker.reportInsertError:failure",
      scope: {
        type: "handler",
        handlerId: "EvidenceFilePicker.reportInsertError:failure",
      },
    });
    notifyUserError(error, t("folio.evidenceUnavailable"));
  };
  const insert = useMutation({
    mutationFn: async ({
      entityId: sourceEntityId,
      fieldId,
    }: {
      entityId: string;
      fieldId: string;
    }) => {
      const data = unwrapApiResponse(
        await api
          .entities({ workspaceId })
          .entity({ entityId: sourceEntityId })
          .field({ fieldId })
          .file.get({
            fetch: {
              signal: controller.current?.signal ?? AbortSignal.abort(),
            },
          }),
      );
      if (
        data.file === null ||
        !isFileDisplayable(data.file) ||
        !isEvidenceTitle(data.file.fileName)
      ) {
        return Result.err(
          new EvidenceSourceUnavailableError({
            message: "The selected evidence source is unavailable",
          }),
        );
      }
      return Result.ok({
        profile: "cs-evidence",
        workspaceId,
        entityId: sourceEntityId,
        entityVersionId: data.entityVersionId,
        fieldId,
        title: data.file.fileName,
      } satisfies EvidenceReference);
    },
    onSuccess(result) {
      if (Result.isError(result)) {
        reportInsertError(result.error);
        return;
      }
      if (
        controller.current?.signal.aborted !== false ||
        view.isDestroyed ||
        !view.editable
      ) {
        return;
      }
      if (!insertField(evidenceFieldInsertion(result.value))) {
        reportInsertError(
          new EvidenceInsertRefusedError({
            message: "The editor did not insert the evidence reference",
          }),
        );
        return;
      }
      onInserted();
      view.focus();
    },
    onError: reportInsertError,
  });

  return (
    <div className="flex flex-col gap-2">
      <Input
        aria-label={t("common.search")}
        placeholder={t("common.search")}
        onChange={(event) => updateSearch(event.target.value)}
      />
      {query.isPending && (
        <p role="status" className="text-muted-foreground text-sm">
          {t("common.loading")}
        </p>
      )}
      {query.isError && (
        <RecoverableErrorStatus
          className=""
          message={t("errors.actionFailed")}
          actions={
            <Button
              onClick={() => {
                detached(query.refetch(), "evidence-reference.retry");
              }}
              variant="ghost"
            >
              {t("common.retry")}
            </Button>
          }
        />
      )}
      <ul className="flex flex-col gap-1">
        {files?.map((file) => (
          <li key={file.fieldId}>
            <Button
              layout="wrap"
              className="w-full"
              disabled={insert.isPending}
              disabledReason={t("folio.insertingEvidence")}
              onClick={() => insert.mutate(file)}
              tooltip={t("folio.insertEvidence")}
              variant="ghost"
            >
              <PlusIcon />
              <bdi>{file.title}</bdi>
            </Button>
          </li>
        ))}
      </ul>
      {query.isSuccess && files?.length === 0 && (
        <p className="text-muted-foreground text-sm">{t("common.noResults")}</p>
      )}
      {query.hasNextPage && (
        <Button
          className="w-full"
          disabled={query.isFetchingNextPage}
          disabledReason={t("caseLaw.loadingMore")}
          onClick={() => {
            detached(query.fetchNextPage(), "evidence-reference.load-more");
          }}
          variant="ghost"
        >
          {t("common.loadMore")}
        </Button>
      )}
    </div>
  );
};
