import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { truncateEntityName } from "@stll/api-contract/entity-options";
import { stellaToast } from "@stll/ui/toast";

import { useShowMoreLabel } from "@/components/capped-items";
import type {
  CopyToMatterFailure,
  MoveMode,
} from "@/components/workspaces/copy-to-matter-dialog.logic";
import {
  type LeftOutAnswer,
  TransferFailures,
  useLeftOutNotice,
} from "@/components/workspaces/copy-to-matter-failures";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";

export type TransferReport = {
  action: MoveMode;
  targetWorkspaceId: string;
  /** Null when the list of matters did not tell it. */
  matterName: string | null;
  /** How many items were transferred or refused. */
  settledCount: number;
  failures: readonly CopyToMatterFailure[];
  /** What each transferred item left out. */
  leftOut: readonly LeftOutAnswer[];
  firstError: unknown;
  /** The dialog already names a single item. */
  named: boolean;
};

const MATTER_NAME_LENGTH = 60;

/** A message has little room; the dialog itself shows the whole name. */
const shortMatterName = (name: string) => {
  const short = truncateEntityName(name, MATTER_NAME_LENGTH);
  return isolatedText(short === name ? name : `${short.trimEnd()}…`);
};

type TransferredTitleOptions = Pick<TransferReport, "action" | "matterName"> & {
  /** How many items; absent when the dialog names a single one. */
  count: number | undefined;
};

const useTransferredTitle = () => {
  const t = useTranslations();
  return ({ action, matterName, count }: TransferredTitleOptions) => {
    if (matterName === null) {
      return action === "copy"
        ? t("workspaces.copyToMatter.copied")
        : t("workspaces.copyToMatter.moved");
    }
    const matter = shortMatterName(matterName);
    if (count === undefined) {
      return action === "copy"
        ? t("workspaces.copyToMatter.copiedTo", { matter })
        : t("workspaces.copyToMatter.movedTo", { matter });
    }
    return action === "copy"
      ? t("workspaces.copyToMatter.copiedCount", { count, matter })
      : t("workspaces.copyToMatter.movedCount", { count, matter });
  };
};

/** Tells the person how a transfer ended, and says so to the dialog. */
export const useReportTransfer = () => {
  const t = useTranslations();
  const navigate = useNavigate();
  const showMoreLabel = useShowMoreLabel();
  const leftOutNotice = useLeftOutNotice();
  const transferredTitle = useTransferredTitle();
  return ({
    action,
    targetWorkspaceId,
    matterName,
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

    const successTitle = transferredTitle({
      action,
      matterName,
      count: named ? undefined : settledCount - failures.length,
    });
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
