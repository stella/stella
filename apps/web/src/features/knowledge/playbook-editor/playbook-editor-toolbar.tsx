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
import {
  EllipsisIcon,
  HistoryIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";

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
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 basis-full space-y-2 @2xl:flex-1">
        {title}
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
      <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
        {isEdit && (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  aria-label={t("common.actions")}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  <EllipsisIcon />
                </Button>
              }
            />
            <MenuPopup align="end">
              <MenuItem onClick={onOpenVersionHistory}>
                <HistoryIcon />
                {t("knowledge.playbooks.versions.versionHistory")}
              </MenuItem>
              {canDelete && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    onClick={() => onDeleteOpenChange(true)}
                    variant="destructive"
                  >
                    <Trash2Icon />
                    {t("knowledge.playbooks.deletePlaybook")}
                  </MenuItem>
                </>
              )}
            </MenuPopup>
          </Menu>
        )}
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
            size="sm"
            type="button"
            variant="ghost"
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
