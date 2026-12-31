import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { MAX_ORGANIZATION_LETTERHEAD_BYTES } from "@stll/api-contract/organization-letterhead";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { openFilePicker } from "@stll/ui/file-picker";
import { EllipsisIcon, Trash2Icon, UploadIcon } from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import {
  StyleSetDefaultBadge,
  StyleSetRow,
} from "@/components/letterhead/style-set-list.pending";
import { useLetterheadStatus } from "@/components/letterhead/use-letterhead-status";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import type { WebApiRoutes } from "@/lib/api-contract";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { isDocxFile } from "@/lib/consts";
import { detached } from "@/lib/detached";
import {
  APIError,
  isUnconfirmedWriteError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import {
  describeUserError,
  notifyUserError,
  notifyUserProblem,
} from "@/lib/errors/user-toast";
import { uploadFileTooLargeMessage } from "@/lib/files/upload-file-validation";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { resourceMutation } from "@/lib/workspace-realtime";

/** The stored letterhead is no longer the one the change was about. */
const isVersionConflict = (error: unknown): boolean =>
  APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE;

type ChangeLetterhead =
  | { type: "upload"; file: File; revision: string }
  | { type: "remove"; revision: string };

type LetterheadStatus =
  WebApiRoutes["organization-settings"]["letterhead"]["get"]["response"][200];

type OrganizationLetterheadRowFrameProps = {
  status: LetterheadStatus | null;
  failed: boolean;
  canEdit: boolean;
  busy: boolean;
  retry: () => Promise<void>;
  onUpload: (file: File, revision: string) => void;
  onRemove: (revision: string) => void;
};

const LetterheadActions = ({
  status,
  busy,
  onUpload,
  onRemove,
}: Pick<
  OrganizationLetterheadRowFrameProps,
  "busy" | "onUpload" | "onRemove"
> & { status: LetterheadStatus }) => {
  const t = useTranslations();
  const [replaceRevision, setReplaceRevision] = useState<string | null>(null);
  const choose = (revision: string) =>
    openFilePicker({
      accept: ".docx",
      onPick: ([file]) => onUpload(file, revision),
    });
  return status.configured ? (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              aria-label={t("common.actions")}
              disabled={busy}
              disabledReason={t("common.loading")}
              size="icon-sm"
              variant="ghost"
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={() => setReplaceRevision(status.revision)}>
            <UploadIcon />
            {t("common.letterhead.replace")}
          </MenuItem>
          <MenuItem onClick={() => onRemove(status.revision)}>
            <Trash2Icon />
            {t("common.remove")}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <Dialog
        open={replaceRevision !== null}
        onOpenChange={(open) => {
          if (!open) {
            setReplaceRevision(null);
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{t("common.letterhead.replace")}</DialogTitle>
            <DialogDescription>
              {t("common.letterhead.description")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DecisionBar
              footer
              cancel={
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
              }
              main={
                <Button
                  disabled={busy}
                  disabledReason={t("common.loading")}
                  onClick={() => {
                    if (replaceRevision !== null) {
                      choose(replaceRevision);
                      setReplaceRevision(null);
                    }
                  }}
                >
                  {t("common.chooseFile")}
                </Button>
              }
            />
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  ) : (
    <Button
      disabled={busy}
      disabledReason={t("common.loading")}
      onClick={() => choose(status.revision)}
      size="xs"
      type="button"
      variant="ghost"
    >
      {t("common.chooseFile")}
    </Button>
  );
};

/** The letterhead new documents start with: whether one is stored, and its
 *  actions. */
export const OrganizationLetterheadRowFrame = ({
  status,
  failed,
  canEdit,
  busy,
  retry,
  onUpload,
  onRemove,
}: OrganizationLetterheadRowFrameProps) => {
  const t = useTranslations();
  const muted = (text: string) => (
    <span className="text-muted-foreground text-sm">{text}</span>
  );
  const state = () => {
    if (status === null) {
      return muted(t("common.loading"));
    }
    return status.configured ? (
      <StyleSetDefaultBadge>{t("styleSets.defaultBadge")}</StyleSetDefaultBadge>
    ) : (
      muted(t("common.none"))
    );
  };
  return (
    <StyleSetRow
      description={
        failed ? (
          <span className="text-destructive text-xs" role="alert">
            {t("common.somethingWentWrong")}
          </span>
        ) : null
      }
      name={
        <span className="text-sm font-medium">
          {t("common.letterhead.title")}
        </span>
      }
      trailing={
        <div className="flex shrink-0 items-center gap-1 max-sm:ms-auto">
          {failed ? (
            <Button
              onClick={() => detached(retry(), "letterhead.refetch")}
              size="xs"
              type="button"
              variant="ghost"
            >
              {t("common.retry")}
            </Button>
          ) : (
            <span role="status">{state()}</span>
          )}
          {!failed && status !== null && canEdit && (
            <LetterheadActions
              status={status}
              busy={busy}
              onUpload={onUpload}
              onRemove={onRemove}
            />
          )}
        </div>
      }
      trailingLine="own"
    />
  );
};

/** The organization's own letterhead: read, uploaded, replaced and removed
 *  here only. */
export const OrganizationLetterheadRow = () => {
  const t = useTranslations();
  const { canRead, failed, organizationId, pending, fetching, retry, status } =
    useLetterheadStatus();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const queryClient = useQueryClient();
  const [removeRevision, setRemoveRevision] = useState<string | null>(null);
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "OrganizationLetterheadRow.save",
    },
    mutationFn: resourceMutation({
      mutation: "updateOrganizationLetterhead",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (change: ChangeLetterhead) => {
        const { revision } = change;
        switch (change.type) {
          case "upload":
            return invokeCapability(
              "organization-settings.letterhead.update",
              async (request) =>
                unwrapApiResponse(
                  await api["organization-settings"].letterhead.post(
                    { file: change.file, revision },
                    request,
                  ),
                ),
            );
          case "remove":
            return invokeCapability(
              "organization-settings.letterhead.delete",
              async (request) =>
                unwrapApiResponse(
                  await api["organization-settings"].letterhead.delete(
                    { revision },
                    request,
                  ),
                ),
            );
          default:
            change satisfies never;
            return panic("Unhandled letterhead action");
        }
      },
    }),
    saveOrder: SETTINGS_SAVE_ORDER.letterhead(organizationId),
    onError: (error, change: ChangeLetterhead) => {
      // The next attempt needs the stored revision, which a refusal can mean
      // is newer than the one shown.
      if (!isUnconfirmedWriteError(error)) {
        detached(retry(), "organization-letterhead.reread-after-refusal");
      }
      if (change.type === "remove") {
        // The question was about a letterhead that is no longer the stored
        // one, so it closes: a retry would only be refused again.
        if (isVersionConflict(error)) {
          setRemoveRevision(null);
          notifyUserError(error, t("common.letterhead.removeFailed"));
        }
        return;
      }
      notifyUserError(error, t("common.letterhead.saveFailed"), {
        description: t("common.letterhead.description"),
      });
    },
  });

  if (!canRead && !failed && !pending) {
    return null;
  }

  const busy = mutation.isPending || fetching;
  const title = t("common.letterhead.title");
  const upload = (file: File, revision: string) => {
    if (!isDocxFile(file)) {
      notifyUserProblem("expected", t("templates.invalidFileType"));
      return;
    }
    if (file.size > MAX_ORGANIZATION_LETTERHEAD_BYTES) {
      notifyUserProblem(
        "expected",
        uploadFileTooLargeMessage(MAX_ORGANIZATION_LETTERHEAD_BYTES),
      );
      return;
    }
    mutation.mutate({ type: "upload", file, revision });
  };

  return (
    <>
      <OrganizationLetterheadRowFrame
        status={status}
        failed={failed}
        canEdit={canEdit}
        busy={busy}
        retry={retry}
        onUpload={upload}
        onRemove={setRemoveRevision}
      />
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={title}
        confirmLabel={t("common.remove")}
        description={t("common.letterhead.remove")}
        describeFailure={(error) => {
          if (isVersionConflict(error)) {
            return null;
          }
          return APIError.is(error) &&
            error.status === 409 &&
            error.code === "conflict"
            ? t("styleSets.compose.inUse")
            : describeUserError(error, t("common.letterhead.removeFailed"));
        }}
        inputLabel={t("common.typeWordsToConfirm", { words: title })}
        loading={mutation.isPending}
        onConfirm={async () => {
          if (removeRevision !== null) {
            await mutation.mutateAsync({
              type: "remove",
              revision: removeRevision,
            });
          }
          return "done";
        }}
        onOpenChange={(open) => {
          if (!open) {
            setRemoveRevision(null);
          }
        }}
        open={removeRevision !== null && canEdit}
        phrase="in-label"
        title={t("common.letterhead.removeTitle")}
      />
    </>
  );
};
