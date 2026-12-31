import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { TransferLeftOut } from "@stll/api-contract/handler-refusal";
import { stellaToast } from "@stll/ui/toast";

import { useShowMoreLabel } from "@/components/capped-items";
import type {
  CopyToMatterFailure,
  MoveMode,
} from "@/components/workspaces/copy-to-matter-dialog.logic";
import {
  TransferFailures,
  useLeftOutNotice,
} from "@/components/workspaces/copy-to-matter-failures";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";

type TransferReport = {
  action: MoveMode;
  targetWorkspaceId: string;
  /** How many items were transferred or refused. */
  settledCount: number;
  failures: readonly CopyToMatterFailure[];
  /** What each transferred item left out. */
  leftOut: readonly TransferLeftOut[];
  firstError: unknown;
  /** The dialog already names a single item. */
  named: boolean;
};

/** Tells the person how a transfer ended, and says so to the dialog. */
export const useReportTransfer = () => {
  const t = useTranslations();
  const navigate = useNavigate();
  const showMoreLabel = useShowMoreLabel();
  const leftOutNotice = useLeftOutNotice();
  return ({
    action,
    targetWorkspaceId,
    settledCount,
    failures,
    leftOut,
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
      // A refusal says itself what to do; only a lost answer is worth a retry.
      const refusedMove =
        action === "move" &&
        named &&
        APIError.is(firstError) &&
        firstError.status === 409;
      const title = refusedMove
        ? t("workspaces.copyToMatter.notMovedCount", { count: failures.length })
        : t("errors.actionFailed");
      notifyUserError(firstError, title, {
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
    // A move asked about it before.
    const leftOutDescription =
      action === "copy" ? leftOutNotice(leftOut) : undefined;
    if (failures.length === 0) {
      stellaToast.add({
        title: successTitle,
        description: leftOutDescription,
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
      description: (
        <>
          {failureDescription}
          {leftOutDescription}
        </>
      ),
      type: "warning",
      action: goToMatterAction,
      timeout: 0,
    });
    // The dialog stays open on a partial copy: repeating it copies the rest.
    return action === "copy" ? "partial" : "transferred";
  };
};
