import { useId, useState } from "react";
import type { PropsWithChildren } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { isolatedText } from "@stll/api-contract/display-name";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { FileInput } from "@stll/ui/file-input";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  CogIcon,
  DownloadIcon,
  PencilIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { ScrollArea } from "@stll/ui/scroll-area";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { StyleSetRow } from "@/components/letterhead/style-set-list.pending";
import { StyleSetEditorDialog } from "@/features/style-sets/style-set-editor-dialog";
import type { StyleSetEditorTarget } from "@/features/style-sets/style-set-editor-types";
import { styleSetsOptions } from "@/features/style-sets/style-set-queries";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { isDocxFile } from "@/lib/consts";
import {
  APIError,
  deletedOrGone,
  toAPIError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { userErrorFromThrown, userErrorMessage } from "@/lib/errors/user-safe";
import {
  describeUserError,
  notifyUserError,
  notifyUserProblem,
} from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import { DocumentDesignLibrary } from "@/routes/knowledge/-member/document-design-library";
import {
  StyleSetsPending,
  StyleSetsShell,
} from "@/routes/knowledge/-member/styles.pending";

const UNEXPECTED_ERROR_TRANSLATION_KEY = "common.unexpectedError";

type StyleSetListResponse = Awaited<
  ReturnType<(typeof api)["style-sets"]["get"]>
>;
type StyleSetListData = Exclude<
  NonNullable<Extract<StyleSetListResponse, { data: unknown }>["data"]>,
  Response
>;
type StyleSetItem = StyleSetListData["items"][number];
type SourceReplacement = {
  styleSetId: string;
  expectedUpdatedAt: string;
  file: File;
};
type StyleSetRename = { styleSetId: string; name: string };

const MemberStyleSetsPage = () => {
  const t = useTranslations();
  const format = useFormatter();
  const queryClient = useQueryClient();
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const { data, isLoading, isError } = useQuery(
    styleSetsOptions(organizationId),
  );
  const canCreate = usePermissions({ styleSet: ["create"] });
  const canUpdate = usePermissions({ styleSet: ["update"] });
  const canDelete = usePermissions({ styleSet: ["delete"] });
  const [importOpen, setImportOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<StyleSetItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StyleSetItem | null>(null);
  const [editorTarget, setEditorTarget] = useState<StyleSetEditorTarget | null>(
    null,
  );
  const [pendingAction, setPendingAction] = useState<
    "uploading" | "deleting" | null
  >(null);
  const busy = pendingAction !== null;

  const replaceSource = resourceMutation({
    mutation: "replaceStyleSetSource",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      styleSetId,
      expectedUpdatedAt,
      file,
    }: SourceReplacement) =>
      unwrapApiResponse(
        await invokeCapability("style-sets.replace", async (capability) =>
          api["style-sets"]({
            styleSetId: toSafeId<"styleSet">(styleSetId),
          }).source.post({ expectedUpdatedAt, styleSource: file }, capability),
        ),
      ),
  });
  const deleteStyleSet = resourceMutation({
    mutation: "deleteStyleSet",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (styleSetId: string) =>
      await deletedOrGone("style_set_not_found", async () =>
        unwrapApiResponse(
          await invokeCapability("style-sets.delete", async (capability) =>
            api["style-sets"]({
              styleSetId: toSafeId<"styleSet">(styleSetId),
            }).delete({}, capability),
          ),
        ),
      ),
  });

  const replace = async (target: StyleSetItem, file: File) => {
    if (!isDocxFile(file)) {
      notifyUserProblem("expected", t("templates.invalidFileType"));
      return;
    }
    setPendingAction("uploading");
    await replaceSource({
      styleSetId: target.id,
      expectedUpdatedAt: target.updatedAt,
      file,
    });
    setPendingAction(null);
    stellaToast.add({ type: "success", title: t("styleSets.replaced") });
  };

  const download = async (styleSet: StyleSetItem) => {
    const response = await api["style-sets"]({
      styleSetId: toSafeId<"styleSet">(styleSet.id),
    }).download.get();
    if (response.error) {
      showError(
        t("styleSets.exportFailed"),
        response.error,
        t(UNEXPECTED_ERROR_TRANSLATION_KEY),
      );
      return;
    }
    openIsolatedWindow(response.data.downloadUrl);
  };

  const downloadHandler = (styleSet: StyleSetItem) => () => {
    download(styleSet).catch((error: unknown) => {
      showThrownError(
        t("styleSets.exportFailed"),
        error,
        t(UNEXPECTED_ERROR_TRANSLATION_KEY),
      );
    });
  };

  const handleReplace = (target: StyleSetItem, file: File) => {
    replace(target, file).catch(async (error: unknown) => {
      setPendingAction(null);
      if (
        APIError.is(error) &&
        error.code === API_VERSION_CONFLICT_ERROR_CODE
      ) {
        // The next attempt starts from the style set as it is now.
        await queryClient.invalidateQueries({
          queryKey: styleSetsOptions(organizationId).queryKey,
        });
      }
      showThrownError(
        t("styleSets.replaceFailed"),
        error,
        t(UNEXPECTED_ERROR_TRANSLATION_KEY),
      );
    });
  };

  // What the delete dialog does once the delete settles.
  const remove = async (): Promise<DestructiveConfirmOutcome> => {
    if (!deleteTarget) {
      return "done";
    }
    setPendingAction("deleting");
    await deleteStyleSet(deleteTarget.id).finally(() => setPendingAction(null));
    return "done";
  };

  const styleSetActions = (styleSet: StyleSetItem): EntityAction[] => [
    ...(canUpdate
      ? [
          {
            icon: <CogIcon />,
            label: t("common.edit"),
            onClick: () =>
              setEditorTarget({ type: "saved", styleSetId: styleSet.id }),
          },
          {
            icon: <PencilIcon />,
            label: t("common.rename"),
            onClick: () => setRenameTarget(styleSet),
          },
          {
            disabled: busy,
            icon: <RefreshCwIcon />,
            label: t("styleSets.replace"),
            onClick: () =>
              openFilePicker({
                accept: ".docx",
                onPick: ([file]) => handleReplace(styleSet, file),
              }),
          },
        ]
      : []),
    {
      icon: <DownloadIcon />,
      label: t("common.download"),
      onClick: downloadHandler(styleSet),
    },
    ...(canDelete
      ? [
          {
            icon: <Trash2Icon />,
            label: t("common.delete"),
            onClick: () => setDeleteTarget(styleSet),
            separatorBefore: true,
            variant: "destructive" as const,
          },
        ]
      : []),
  ];

  if (isError) {
    return <PageMessage>{t("styleSets.loadFailed")}</PageMessage>;
  }
  if (isLoading || !data) {
    return <StyleSetsPending />;
  }

  return (
    <StyleSetsShell>
      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <DocumentDesignLibrary
          key={organizationId}
          styles={data.items}
          styleActions={
            canCreate
              ? {
                  onImport: () => setImportOpen(true),
                  onCreate: () => setEditorTarget({ type: "stella" }),
                }
              : undefined
          }
        >
          {data.items.map((styleSet) => (
            <EntityActions
              actions={styleSetActions(styleSet)}
              key={styleSet.id}
              label={t("common.actions")}
            >
              <StyleSetRow
                description={
                  <RowDescription
                    text={t("templates.updatedAgo", {
                      time: format.dateTime(new Date(styleSet.updatedAt), {
                        dateStyle: "long",
                      }),
                    })}
                  />
                }
                name={<RowName text={styleSet.name} />}
                trailing={
                  <div className="flex items-center gap-1">
                    {canUpdate && (
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          setEditorTarget({
                            type: "saved",
                            styleSetId: styleSet.id,
                          })
                        }
                      >
                        {t("common.edit")}
                      </Button>
                    )}
                    <EntityActionsButton size="sm" />
                  </div>
                }
              />
            </EntityActions>
          ))}
        </DocumentDesignLibrary>
      </ScrollArea>
      {importOpen && <ImportStyleSetDialog onOpenChange={setImportOpen} open />}
      <RenameStyleSetDialog
        onOpenChange={(open) => {
          if (!open) {
            setRenameTarget(null);
          }
        }}
        styleSet={renameTarget}
      />
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={deleteTarget?.name ?? ""}
        confirmLabel={t("common.delete")}
        description={t("styleSets.deleteDescription")}
        describeFailure={(error) =>
          APIError.is(error) && error.status === 409
            ? t("styleSets.compose.inUse")
            : describeUserError(error, t("styleSets.deleteFailed"))
        }
        inputLabel={t("common.typeNameToConfirm")}
        loading={busy}
        onConfirm={remove}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
          }
        }}
        open={deleteTarget !== null}
        phrase="in-title"
        title={t("styleSets.deleteTitle", {
          name: isolatedText(deleteTarget?.name ?? ""),
        })}
      />
      {editorTarget && (
        <StyleSetEditorDialog
          onOpenChange={(open) => {
            if (!open) {
              setEditorTarget(null);
            }
          }}
          target={editorTarget}
        />
      )}
    </StyleSetsShell>
  );
};

const RowName = ({ text }: { text: string }) => (
  <TruncatedText className="text-sm font-medium" render={<p />}>
    {text}
  </TruncatedText>
);

const RowDescription = ({ text }: { text: string }) => (
  <TruncatedText className="text-muted-foreground text-xs" render={<p />}>
    {text}
  </TruncatedText>
);

const PageMessage = ({ children }: PropsWithChildren) => (
  <div className="text-muted-foreground flex flex-1 items-center justify-center p-8 text-sm">
    {children}
  </div>
);

type StyleSetDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  styleSet?: StyleSetItem | undefined;
};

const StyleSetFormDialog = ({
  open,
  onOpenChange,
  styleSet,
}: StyleSetDialogProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const queryClient = useQueryClient();
  const t = useTranslations();
  const sourceLabelId = useId();
  const nameInputId = useId();
  const [name, setName] = useState(styleSet?.name ?? "");
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);

  const renameStyleSet = resourceMutation({
    mutation: "renameStyleSet",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ styleSetId, name: next }: StyleSetRename) =>
      unwrapApiResponse(
        await invokeCapability("style-sets.update", async (capability) =>
          api["style-sets"]({
            styleSetId: toSafeId<"styleSet">(styleSetId),
          }).post({ name: next }, capability),
        ),
      ),
  });
  const importStyleSet = resourceMutation({
    mutation: "importStyleSet",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (source: { name: string; styleSource: File }) =>
      unwrapApiResponse(
        await idempotentSubmit.run({
          operation: JSON.stringify(['api["style-sets"]']),
          body: source,
          send: async (body, replay) =>
            await invokeCapability("style-sets.create", async (capability) =>
              api["style-sets"].put(body, {
                ...capability,
                headers: {
                  "Idempotency-Key": replay.headers["Idempotency-Key"],
                  ...capability.headers,
                },
              }),
            ),
        }),
      ),
  });

  const save = async () => {
    const normalizedName = name.trim();
    if (normalizedName === "" || (!styleSet && !file)) {
      return;
    }
    setSaving(true);
    if (styleSet?.name === normalizedName) {
      onOpenChange(false);
      return;
    }
    if (styleSet) {
      await renameStyleSet({ styleSetId: styleSet.id, name: normalizedName });
    } else if (file) {
      await importStyleSet({ name: normalizedName, styleSource: file });
    }
    setSaving(false);
    onOpenChange(false);
  };

  const handleSave = () => {
    save().catch((error: unknown) => {
      setSaving(false);
      showThrownError(
        t("styleSets.saveFailed"),
        error,
        t(UNEXPECTED_ERROR_TRANSLATION_KEY),
      );
    });
  };

  const resolveStyleSetImportDisabledReason = () => {
    if (saving) {
      return t(styleSet ? "common.saving" : "common.uploading");
    }
    if (name.trim() === "") {
      return t("common.enterName");
    }
    return t("common.selectFile");
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup>
        <DialogFormState
          dirty={name !== (styleSet?.name ?? "") || file !== null}
          onDiscard={() => {
            setName(styleSet?.name ?? "");
            setFile(null);
          }}
        />
        <DialogHeader>
          <DialogTitle>
            {styleSet ? t("styleSets.renameTitle") : t("styleSets.importTitle")}
          </DialogTitle>
          {!styleSet && (
            <DialogDescription>
              {t("styleSets.importDescription")}
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel>
          <fieldset className="min-w-0 space-y-4" disabled={saving}>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={nameInputId}>{t("common.name")}</Label>
              <Input
                autoFocus
                id={nameInputId}
                maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                onChange={(event) => setName(event.target.value)}
                value={name}
              />
            </div>
            {!styleSet && (
              <div className="space-y-1.5">
                <span className="text-sm font-medium" id={sourceLabelId}>
                  {t("styleSets.sourceDocument")}
                </span>
                <FileInput
                  accept=".docx"
                  aria-labelledby={sourceLabelId}
                  chooseLabel={t("common.chooseFile")}
                  emptyLabel={t("common.noFileChosen")}
                  file={file}
                  onFileChange={setFile}
                />
              </div>
            )}
          </fieldset>
        </DialogPanel>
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
                disabled={saving || name.trim() === "" || (!styleSet && !file)}
                disabledReason={resolveStyleSetImportDisabledReason()}
                onClick={handleSave}
              >
                {saving ? t("common.loading") : t("common.save")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

const ImportStyleSetDialog = ({ open, onOpenChange }: StyleSetDialogProps) => (
  <StyleSetFormDialog onOpenChange={onOpenChange} open={open} />
);

const renameStyleSetDialog = ({
  styleSet,
  onOpenChange,
}: {
  styleSet: StyleSetItem | null;
  onOpenChange: (open: boolean) => void;
}) =>
  styleSet ? (
    <StyleSetFormDialog
      key={styleSet.id}
      onOpenChange={onOpenChange}
      open
      styleSet={styleSet}
    />
  ) : null;

const RenameStyleSetDialog = renameStyleSetDialog;

const showError = (
  title: string,
  error: Parameters<typeof userErrorMessage>[0],
  fallbackMessage: string,
) => {
  notifyUserError(toAPIError(error), title, {
    description: userErrorMessage(error, fallbackMessage),
  });
};

const showThrownError = (
  title: string,
  error: unknown,
  fallbackMessage: string,
) => {
  notifyUserError(error, title, {
    description: userErrorFromThrown(error, fallbackMessage),
  });
};

/** The organization's house styles. */
export function StyleSetsPage() {
  return (
    <KnowledgeMemberOnly pending={<StyleSetsPending />}>
      {(organizationId) => <MemberStyleSetsPage key={organizationId} />}
    </KnowledgeMemberOnly>
  );
}
