import type { ReactNode } from "react";
import { useId, useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { resolveReferenceEdit } from "@stll/api-contract/matter-reference-edit";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useIsMounted } from "@stll/ui/effects";
import { CopyPlusIcon, DuplicateIcon, TrashIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Separator } from "@stll/ui/separator";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { MatterNumberHint } from "@/components/matter-number-hint";
import { DocumentNamingSection } from "@/components/workspaces/document-naming-section";
import { InfoSoudSection } from "@/components/workspaces/infosoud-section";
import { LeadSection } from "@/components/workspaces/lead-section";
import { MATTER_INFO_ICON_SLOT_CLASS } from "@/components/workspaces/matter-info-layout";
import { MembersSection } from "@/components/workspaces/members-section";
import { PartiesSection } from "@/components/workspaces/parties-section";
import { ReferenceChangeConfirmation } from "@/components/workspaces/reference-change-confirmation";
import { VisibilitySection } from "@/components/workspaces/visibility-section";
import { usePermissions } from "@/hooks/use-permissions";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import {
  useDeleteWorkspace,
  useDuplicateWorkspace,
  useUpdateWorkspace,
} from "@/lib/workspaces/mutations";
import { workspaceOptions, workspacesKeys } from "@/lib/workspaces/queries";
import { useReferenceConflictMessage } from "@/lib/workspaces/use-reference-conflict-message";

type MatterMetadataPanelProps = {
  workspaceId: string;
  onDeleted?: () => void;
};

type DuplicateMode = "metadata" | "content";

type ReferenceConfirmation =
  | { status: "closed" }
  | {
      status: "confirming";
      newReference: string;
      workspaceId: string;
    };

export const MatterMetadataPanel = ({
  workspaceId,
  onDeleted,
}: MatterMetadataPanelProps) => {
  // A failed background refetch keeps the cached matter (`items` with a
  // refetch error), and the form stays as it is: its drafts, dialogs and
  // pending saves and deletions go on.
  const workspaceView = queryView(useQuery(workspaceOptions(workspaceId)), {
    isEmpty: () => false,
  });
  if (workspaceView.type !== "items") {
    return null;
  }
  const workspace = workspaceView.items;
  // Keyed by the matter, so its drafts, dialogs and confirmations start
  // over when the panel shows another one.
  return (
    <MatterMetadataForm
      key={workspaceId}
      onDeleted={onDeleted}
      workspace={workspace}
      workspaceId={workspaceId}
    />
  );
};

type MatterMetadataFormProps = {
  workspaceId: string;
  onDeleted: (() => void) | undefined;
  workspace: {
    name: string;
    reference: string;
    stampedVersionCount: number;
  };
};

const MatterMetadataForm = ({
  workspaceId,
  workspace,
  onDeleted,
}: MatterMetadataFormProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [duplicateMode, setDuplicateMode] = useState<DuplicateMode | null>(
    null,
  );
  const nameErrorId = useId();
  const referenceErrorId = useId();
  // An edit holds only what was typed; `null` shows the saved value, so a
  // refetch comes through while the field is untouched.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const nameValue = nameDraft ?? workspace.name;
  const escapedNameRef = useRef(false);
  const [referenceDraft, setReferenceDraft] = useState<string | null>(null);
  const referenceValue = referenceDraft ?? workspace.reference;
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [referenceConfirmation, setReferenceConfirmation] =
    useState<ReferenceConfirmation>({ status: "closed" });

  const deleteWorkspace = useDeleteWorkspace({ errorOwner: "dialog" });
  const duplicateWorkspace = useDuplicateWorkspace();
  const canCreateWorkspace = usePermissions({ workspace: ["create"] });
  const canDeleteWorkspace = usePermissions({ workspace: ["delete"] });
  const isMounted = useIsMounted();
  const referenceConflictMessage = useReferenceConflictMessage();
  const updateWorkspace = useUpdateWorkspace(({ error, message, update }) => {
    if (!isMounted()) {
      return false;
    }
    if (update.type === "name") {
      setNameError(message);
      return true;
    }
    if (update.type === "reference") {
      setReferenceError(
        referenceConflictMessage(error, update.value) ?? message,
      );
      return true;
    }
    return false;
  });

  const handleSaveName = () => {
    setNameError(null);
    if (escapedNameRef.current) {
      escapedNameRef.current = false;
      setNameDraft(null);
      return;
    }

    const trimmed = nameValue.trim();
    if (!trimmed || trimmed === workspace.name) {
      setNameDraft(null);
      return;
    }

    updateWorkspace.mutate(
      {
        workspaceId,
        update: { type: "name", value: trimmed },
      },
      {
        onSuccess: () => {
          setNameDraft(null);
        },
      },
    );
  };

  const saveReference = (reference: string) => {
    setReferenceError(null);

    updateWorkspace.mutate(
      {
        workspaceId,
        update: { type: "reference", value: reference },
      },
      {
        onSuccess: () => {
          setReferenceDraft(null);
          detached(
            queryClient.invalidateQueries({
              queryKey: workspacesKeys.byId(workspaceId),
            }),
            "matter-metadata-sheet.invalidate",
          );
        },
      },
    );
  };

  const revertReference = () => {
    setReferenceDraft(null);
    setReferenceError(null);
  };

  const handleSaveReference = () => {
    const edit = resolveReferenceEdit({
      currentReference: workspace.reference,
      nextReference: referenceValue,
      stampedVersionCount: workspace.stampedVersionCount,
    });

    switch (edit.type) {
      case "discard":
        revertReference();
        return;
      case "confirm":
        setReferenceError(null);
        setReferenceConfirmation({
          status: "confirming",
          newReference: edit.reference,
          workspaceId,
        });
        return;
      case "save":
        saveReference(edit.reference);
        return;
      default:
        edit satisfies never;
        panic(`Unhandled reference edit: ${String(edit)}`);
    }
  };

  const cancelReferenceChange = () => {
    setReferenceConfirmation({ status: "closed" });
    revertReference();
  };

  const confirmReferenceChange = () => {
    if (
      referenceConfirmation.status !== "confirming" ||
      referenceConfirmation.workspaceId !== workspaceId
    ) {
      return;
    }
    setReferenceConfirmation({ status: "closed" });
    saveReference(referenceConfirmation.newReference);
  };

  const handleDeleteWorkspace =
    async (): Promise<DestructiveConfirmOutcome> => {
      if (deleteWorkspace.isPending) {
        return "keep-open";
      }

      const toastId = stellaToast.add({
        title: t("workspaces.deletingWorkspace"),
        type: "loading",
      });

      await deleteWorkspace.mutateAsync(
        { workspaceId },
        {
          onError: () => stellaToast.close(toastId),
          onSuccess: () => {
            detached(
              (async () => {
                stellaToast.update(toastId, {
                  title: t("success.workspaceDeletedSuccessfully"),
                  type: "success",
                });
                onDeleted?.();
                await navigate({ to: "/workspaces" });
              })(),
              "matter-metadata-sheet.update",
            );
          },
        },
      );
      return "done";
    };

  const handleDuplicateWorkspace = () => {
    if (
      !canCreateWorkspace ||
      duplicateMode === null ||
      duplicateWorkspace.isPending
    ) {
      return;
    }

    const includeContent = duplicateMode === "content";
    const toastId = stellaToast.add({
      title: t("workspaces.duplicatingWorkspace"),
      type: "loading",
      ...(includeContent && {
        description: t("workspaces.duplicatingWorkspaceDescription"),
      }),
    });

    detached(
      (async () => {
        const duplicated = await Result.tryPromise({
          try: async () =>
            await duplicateWorkspace.mutateAsync(
              { workspaceId, includeContent },
              {
                // Only while this panel is open: a long copy may end after the
                // user has moved on.
                onSuccess: (data) => {
                  setDuplicateMode(null);
                  detached(
                    navigate({
                      to: "/workspaces/$workspaceId",
                      params: { workspaceId: data.workspaceId },
                    }),
                    "matter-metadata-sheet.navigate",
                  );
                },
              },
            ),
          catch: (error) => error,
        });
        if (Result.isError(duplicated)) {
          notifyUserError(duplicated.error, t("errors.actionFailed"), {
            toastId,
            unconfirmedWriteMessage: t("workspaces.duplicateUnconfirmed"),
          });
          return;
        }
        stellaToast.update(toastId, {
          title: t("success.workspaceDuplicatedSuccessfully"),
          description: undefined,
          type: "success",
        });
      })(),
      "matter-metadata-sheet.duplicate",
    );
  };

  // Document references are built from the matter reference, so the helper
  // spells out the numbering it produces. It reads the value being typed, not
  // the saved one, so the example tracks the edit before it is committed.
  // `bdi` isolates the Latin/digit runs inside an RTL sentence.
  const trimmedReference = referenceValue.trim();
  const documentNumberingHint =
    trimmedReference === ""
      ? t("workspaces.referenceNumberingEmptyHint")
      : t.rich("workspaces.referenceNumberingHint", {
          bdi: (chunks: ReactNode) => <BidiText>{chunks}</BidiText>,
          firstDocument: `${trimmedReference}/001`,
          secondDocument: `${trimmedReference}/002`,
        });

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {/* Name */}
        <section
          className={cn(
            "grid shrink-0 grid-cols-[8rem_minmax(0,1fr)] items-center gap-x-3 border-b px-3",
            nameError !== null && "pb-2",
          )}
        >
          <TruncatedText className="text-muted-foreground text-sm font-medium">
            {t("common.name")}
          </TruncatedText>
          <div className={cn("flex min-w-0 items-center", TOOLBAR_ROW_HEIGHT)}>
            <Input
              aria-describedby={nameError !== null ? nameErrorId : undefined}
              aria-invalid={nameError !== null}
              aria-label={t("common.name")}
              className="rounded-md shadow-none"
              disabled={updateWorkspace.isPending}
              maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
              onBlur={handleSaveName}
              onChange={(e) => {
                setNameDraft(e.target.value);
                setNameError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                }
                if (e.key === "Escape") {
                  escapedNameRef.current = true;
                  e.currentTarget.blur();
                }
              }}
              size="sm"
              value={nameValue}
            />
          </div>
          {nameError !== null && (
            <p
              className="text-destructive col-start-2 text-xs text-pretty"
              id={nameErrorId}
              role="alert"
            >
              {nameError}
            </p>
          )}
        </section>

        {/* Reference. The field takes the control column like every other
            row's control, and its format hint and numbering sit under it:
            beside a fixed-width field they had no room in a narrow sheet
            and pushed past its edge. */}
        <section className="grid shrink-0 grid-cols-[8rem_minmax(0,1fr)] items-center gap-x-3 border-b px-3 pb-2">
          <TruncatedText className="text-muted-foreground text-sm font-medium">
            {t("workspaces.reference")}
          </TruncatedText>
          <div className={cn("flex min-w-0 items-center", TOOLBAR_ROW_HEIGHT)}>
            <Input
              aria-describedby={
                referenceError !== null ? referenceErrorId : undefined
              }
              aria-invalid={referenceError !== null}
              aria-label={t("workspaces.reference")}
              className="rounded-md shadow-none"
              // Held closed until the save settles: the mutation only resolves
              // after the matter refetch, so the field cannot blur again while
              // `workspace.reference` is still the pre-save value and re-open
              // the confirmation for an edit already on its way.
              disabled={updateWorkspace.isPending}
              onBlur={handleSaveReference}
              onChange={(e) => {
                setReferenceDraft(e.target.value);
                setReferenceError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                }
              }}
              placeholder={t("workspaces.referencePlaceholder")}
              size="sm"
              value={referenceValue}
            />
          </div>
          {referenceError !== null ? (
            <p
              className="text-destructive col-start-2 text-xs text-pretty"
              id={referenceErrorId}
              role="alert"
            >
              {referenceError}
            </p>
          ) : (
            <MatterNumberHint
              className="col-start-2 mt-0 min-w-0"
              value={referenceValue}
              variant="inline"
            />
          )}
          {/* A long reference has no break of its own; it wraps anywhere
              rather than widening the sheet. */}
          <p className="text-muted-foreground col-start-2 mt-1 text-xs text-pretty wrap-anywhere">
            {documentNumberingHint}
          </p>
        </section>

        <InfoSoudSection workspaceId={workspaceId} />

        {/* Lead */}
        <LeadSection workspaceId={workspaceId} />

        {/* Visibility */}
        <VisibilitySection workspaceId={workspaceId} />

        {/* Automatic document naming */}
        <DocumentNamingSection workspaceId={workspaceId} />

        {/* Members */}
        <MembersSection workspaceId={workspaceId} />

        <Separator />

        {/* Parties */}
        <PartiesSection workspaceId={workspaceId} />

        {/* The actions run edge to edge, so their coarse-pointer touch
            reach (`TOUCH_TARGET_CLASS`) lies past the sheet's sides, where
            no tap lands, and would widen the scroller above into a sideways
            scroll. Clipping the inline axis alone leaves their reach above
            and below. */}
        <div className="mt-auto overflow-x-clip">
          {/* Actions */}
          {canCreateWorkspace && (
            <div className="flex flex-col">
              <Button
                className="w-full"
                onClick={() => setDuplicateMode("metadata")}
                size="inspector-row"
                variant="ghost"
              >
                <span className={MATTER_INFO_ICON_SLOT_CLASS}>
                  <DuplicateIcon className="size-4" />
                </span>
                {t("common.duplicate")}
              </Button>
              <Button
                className="w-full"
                onClick={() => setDuplicateMode("content")}
                size="inspector-row"
                variant="ghost"
              >
                <span className={MATTER_INFO_ICON_SLOT_CLASS}>
                  <CopyPlusIcon className="size-4" />
                </span>
                {t("workspaces.duplicateWithContent")}
              </Button>
            </div>
          )}

          {/* Danger zone */}
          {canDeleteWorkspace && (
            <Button
              className="block w-full shrink-0"
              disabled={deleteWorkspace.isPending}
              disabledReason={t("workspaces.deletingWorkspace")}
              onClick={() => setDeleteDialogOpen(true)}
              variant="plain"
            >
              <span
                className={cn(
                  "text-destructive hover:bg-accent flex w-full items-center gap-2 border-t px-3 text-sm font-medium",
                  TOOLBAR_ROW_HEIGHT,
                )}
              >
                <span className={MATTER_INFO_ICON_SLOT_CLASS}>
                  <TrashIcon className="size-4" />
                </span>
                {t("workspaces.deleteWorkspace")}
              </span>
            </Button>
          )}
        </div>
      </div>
      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setDuplicateMode(null);
          }
        }}
        open={duplicateMode !== null}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{t("workspaces.duplicateMatter")}</DialogTitle>
            <DialogDescription>
              {duplicateMode === "content"
                ? t("workspaces.duplicateMatterWithContentDescription")
                : t("workspaces.duplicateMatterDescription")}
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
                  loading={duplicateWorkspace.isPending}
                  onClick={handleDuplicateWorkspace}
                >
                  {t("common.duplicate")}
                </Button>
              }
            />
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      {referenceConfirmation.status === "confirming" &&
        referenceConfirmation.workspaceId === workspaceId && (
          <ReferenceChangeConfirmation
            newReference={referenceConfirmation.newReference}
            oldReference={workspace.reference}
            onCancel={cancelReferenceChange}
            onConfirm={confirmReferenceChange}
            stampedVersionCount={workspace.stampedVersionCount}
          />
        )}
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.delete")}
        confirmation={workspace.name}
        description={t("workspaces.deleteWorkspaceConfirmDescription")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("common.typeNameToConfirm")}
        loading={deleteWorkspace.isPending}
        onConfirm={handleDeleteWorkspace}
        onOpenChange={setDeleteDialogOpen}
        open={deleteDialogOpen}
        title={t("workspaces.deleteWorkspace")}
      />
    </>
  );
};
