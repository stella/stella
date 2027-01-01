import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import {
  HistoryIcon,
  PencilIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "@stll/ui/icons";

import Tooltip from "@/components/tooltip";
import type { PaneSaveStatus } from "@/features/knowledge/playbook-editor/playbook-editor-sync.logic";
import { PlaybookMainAction } from "@/features/knowledge/playbook-editor/playbook-main-action";
import type { PlaybookSaveButton } from "@/features/knowledge/playbook-editor/playbook-main-action";
import { useFormatter } from "@/i18n/formatting-context";
import type { PlaybookApprovalStatus } from "@/lib/knowledge/playbook-types";

/** `data-*` attributes a product tour marks its targets with. */
export type TourAttributes = Readonly<
  Partial<Record<`data-${string}`, string>>
>;

const PlaybookStatusBadge = ({
  status,
  approvedAt,
}: {
  status: PlaybookApprovalStatus;
  approvedAt: string | null;
}) => {
  const t = useTranslations();
  const format = useFormatter();

  if (status === "approved") {
    return (
      <Tooltip
        content={
          approvedAt
            ? t("knowledge.playbooks.approval.approvedOn", {
                date: format.dateTime(new Date(approvedAt), {
                  dateStyle: "medium",
                }),
              })
            : undefined
        }
        render={
          <span className="bg-success/15 text-success text-3xs inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 font-medium" />
        }
      >
        {t("knowledge.playbooks.approval.statusApproved")}
      </Tooltip>
    );
  }

  return (
    <span className="text-muted-foreground">
      {t("knowledge.playbooks.approval.statusDraft")}
    </span>
  );
};

type PaneSaveStatusProps = {
  status: PaneSaveStatus;
  onRetry: () => void;
  onShowProblems: () => void;
};

/**
 * Stands in for the Save button while the pane autosaves. "Saving" stays
 * quiet however long it takes: a save can wait on a model deriving asks.
 */
const PaneSaveStatusContent = ({
  status,
  onRetry,
  onShowProblems,
}: PaneSaveStatusProps) => {
  const t = useTranslations();
  switch (status.type) {
    case "saved":
      return <span className="text-muted-foreground">{t("common.saved")}</span>;
    case "saving":
      return (
        <span className="text-muted-foreground">{t("common.saving")}</span>
      );
    case "failed":
      return (
        <>
          <span className="text-destructive">
            {t("knowledge.playbooks.autosave.failed")}
          </span>
          <Button onClick={onRetry} size="xs" type="button" variant="ghost">
            {t("common.retry")}
          </Button>
        </>
      );
    case "needs-attention":
      return (
        <Button
          onClick={onShowProblems}
          size="xs"
          type="button"
          variant="outline"
        >
          <TriangleAlertIcon className="text-warning-foreground" />
          {status.invalidPositions > 0
            ? t("knowledge.playbooks.autosave.positionsNeedAttention", {
                count: status.invalidPositions,
              })
            : t("knowledge.playbooks.autosave.nameMissing")}
        </Button>
      );
    default:
      status satisfies never;
      return panic(`Unhandled pane save status: ${String(status)}`);
  }
};

/** The save control: a Save button, or the pane's autosave status. */
type ToolbarSave =
  | ({ type: "button" } & PlaybookSaveButton)
  | ({ type: "autosave" } & PaneSaveStatusProps);

type PlaybookEditorToolbarProps = {
  title: React.ReactNode;
  basics: TourAttributes;
  headerRef: React.Ref<HTMLDivElement>;
  actionsRef: React.Ref<HTMLDivElement>;
  onRename: (() => void) | undefined;
  details: React.ReactNode;
  isEdit: boolean;
  isDirty: boolean;
  status: PlaybookApprovalStatus;
  approvedAt: string | null;
  canApprove: boolean;
  canDelete: boolean;
  approving: boolean;
  onApprove: () => void;
  onOpenVersionHistory: () => void;
  deleteOpen: boolean;
  onDeleteOpenChange: (open: boolean) => void;
  /** A save or delete request is running. */
  busy: boolean;
  busyReason: string;
  onDelete: () => void;
  save: ToolbarSave;
  /** Checks a contract against the saved playbook, in Save's place. */
  onCheck: (() => void) | undefined;
};

export const PlaybookEditorToolbar = ({
  title,
  basics,
  headerRef,
  actionsRef,
  onRename,
  details,
  isEdit,
  isDirty,
  status,
  approvedAt,
  canApprove,
  canDelete,
  approving,
  onApprove,
  onOpenVersionHistory,
  deleteOpen,
  onDeleteOpenChange,
  busy,
  busyReason,
  onDelete,
  save,
  onCheck,
}: PlaybookEditorToolbarProps) => {
  const t = useTranslations();
  return (
    <div
      ref={headerRef}
      className="@2xl:bg-background contents @2xl:sticky @2xl:top-0 @2xl:z-10 @2xl:flex @2xl:items-start @2xl:justify-between @2xl:gap-x-3 @2xl:py-2 @3xl:grid @3xl:grid-cols-[minmax(0,1fr)_17rem] @3xl:gap-x-4"
    >
      <div {...basics} className="min-w-0 @2xl:flex-1">
        <EntityActions
          label={t("common.actions")}
          actions={
            isEdit
              ? [
                  ...(onRename
                    ? [
                        {
                          label: t("common.rename"),
                          icon: <PencilIcon />,
                          onClick: onRename,
                        },
                      ]
                    : []),
                  {
                    label: t("knowledge.playbooks.versions.versionHistory"),
                    icon: <HistoryIcon />,
                    onClick: onOpenVersionHistory,
                  },
                  ...(canDelete
                    ? [
                        {
                          label: t("knowledge.playbooks.deletePlaybook"),
                          icon: <Trash2Icon />,
                          separatorBefore: true,
                          variant: "destructive" as const,
                          onClick: () => onDeleteOpenChange(true),
                        },
                      ]
                    : []),
                ]
              : []
          }
        >
          <div className="flex items-start gap-2 @2xl:pt-0.5">
            {title}
            <EntityActionsButton size="sm" />
          </div>
        </EntityActions>
        <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
          {isEdit && (
            <>
              <PlaybookStatusBadge approvedAt={approvedAt} status={status} />
              <span aria-hidden>·</span>
            </>
          )}
          {details}
          {isDirty && save.type === "button" && (
            // Save in its place says it to the eye; words here would wrap the
            // line on a phone and move the page at the first letter typed.
            <span className="sr-only">{t("common.unsavedChanges")}</span>
          )}
        </div>
      </div>
      <div
        ref={actionsRef}
        className="bg-background sticky top-0 z-10 flex flex-wrap items-center justify-end gap-2 py-2 @2xl:static @2xl:py-0"
      >
        {isEdit && canDelete && (
          <AlertDialog onOpenChange={onDeleteOpenChange} open={deleteOpen}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t("knowledge.playbooks.deletePlaybook")}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t("knowledge.playbooks.confirmDelete")}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <DecisionBar
                  footer
                  cancel={
                    <AlertDialogClose render={<Button variant="outline" />}>
                      {t("common.cancel")}
                    </AlertDialogClose>
                  }
                  main={
                    <Button
                      disabled={busy}
                      disabledReason={busyReason}
                      onClick={onDelete}
                      variant="destructive"
                    >
                      {t("common.delete")}
                    </Button>
                  }
                />
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        )}
        {isEdit && canApprove && (
          <Button
            disabled={isDirty || approving}
            disabledReason={
              approving
                ? t("common.approving")
                : t("knowledge.playbooks.approval.saveBeforeApprove")
            }
            loading={approving}
            onClick={onApprove}
            type="button"
            variant="outline"
          >
            {t("knowledge.playbooks.approval.approve")}
          </Button>
        )}
        {save.type === "autosave" && (
          <div aria-live="polite" className="flex items-center gap-1 text-xs">
            <PaneSaveStatusContent
              onRetry={save.onRetry}
              onShowProblems={save.onShowProblems}
              status={save.status}
            />
          </div>
        )}
        {save.type === "button" && (
          <PlaybookMainAction
            onCheck={onCheck}
            save={save}
            unsaved={!isEdit || isDirty}
          />
        )}
      </div>
    </div>
  );
};
