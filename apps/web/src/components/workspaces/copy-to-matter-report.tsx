import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { useShowMoreLabel } from "@/components/capped-items";
import type {
  CopyToMatterFailure,
  MoveMode,
} from "@/components/workspaces/copy-to-matter-dialog.logic";
import { TransferFailures } from "@/components/workspaces/copy-to-matter-failures";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";

type TransferReport = {
  action: MoveMode;
  targetWorkspaceId: string;
  /** How many items were transferred or refused. */
  settledCount: number;
  failures: readonly CopyToMatterFailure[];
  firstError: unknown;
  /** The dialog already names a single item. */
  named: boolean;
};

/** Tells the person how a transfer ended, and says so to the dialog. */
export const useReportTransfer = () => {
  const t = useTranslations();
  const navigate = useNavigate();
  const showMoreLabel = useShowMoreLabel();
  return ({
    action,
    targetWorkspaceId,
    settledCount,
    failures,
    firstError,
    named,
  }: TransferReport): "partial" | "refused" | "transferred" => {
    if (settledCount === 0) {
      return "refused";
    }
    const failureDescription = named ? (
      failures.at(0)?.reason
    ) : (
      <TransferFailures failures={failures} showMore={showMoreLabel} />
    );
    if (failures.length === settledCount) {
      notifyUserError(firstError, t("errors.actionFailed"), {
        description: failureDescription,
      });
      return "refused";
    }

    const successTitle =
      action === "copy"
        ? t("workspaces.copyToMatter.copied")
        : t("workspaces.copyToMatter.moved");
    const goToMatterAction = {
      label: t("workspaces.copyToMatter.goToMatter"),
      onClick: () => {
        detached(
          navigate({
            to: "/workspaces/$workspaceId",
            params: { workspaceId: targetWorkspaceId },
          }),
          "copy-to-matter-dialog.navigate",
        );
      },
    };
    if (failures.length === 0) {
      stellaToast.add({
        title: successTitle,
        type: "success",
        action: goToMatterAction,
        timeout: 10_000,
      });
      return "transferred";
    }
    stellaToast.add({
      title:
        action === "copy"
          ? successTitle
          : t("workspaces.copyToMatter.notMovedCount", {
              count: failures.length,
            }),
      description: failureDescription,
      type: "warning",
      action: goToMatterAction,
      timeout: 0,
    });
    // The dialog stays open on a partial copy: repeating it copies the rest.
    return action === "copy" ? "partial" : "transferred";
  };
};
