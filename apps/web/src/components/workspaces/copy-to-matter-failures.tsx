import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type {
  HandlerErrorTaskLinks,
  HandlerErrorUnsavedText,
} from "@stll/api-contract/handler-refusal";
import { CappedItems } from "@stll/ui/capped-items";

import {
  type CopyToMatterFailure,
  getCopyToMatterErrorKey,
} from "@/components/workspaces/copy-to-matter-dialog.logic";

const MAX_DISPLAYED_FAILURES = 3;

/** The body of a refused transfer; null when no answer arrived. */
type TransferRefusal = {
  message: string;
  taskLinks?: HandlerErrorTaskLinks | undefined;
  unsavedText?: HandlerErrorUnsavedText | undefined;
} | null;

/** Says why an item was not transferred and what the person can do. */
export const useTransferRefusalReason = () => {
  const t = useTranslations();
  return (refusal: TransferRefusal): string => {
    if (refusal?.taskLinks !== undefined) {
      return t(
        "workspaces.copyToMatter.taskLinksNotConfirmed",
        refusal.taskLinks,
      );
    }
    const unsavedText = refusal?.unsavedText;
    if (unsavedText === undefined) {
      return t(getCopyToMatterErrorKey(refusal));
    }
    const { documentName } = unsavedText;
    switch (unsavedText.kind) {
      case "own-draft":
        return t("workspaces.copyToMatter.unsavedOwnDraft", { documentName });
      case "own-desktop-edit":
        return t("workspaces.copyToMatter.unsavedOwnDesktopEdit", {
          documentName,
        });
      case "colleague-draft":
        return t("workspaces.copyToMatter.unsavedColleagueDraft", {
          documentName,
          editorName: unsavedText.editorName ?? t("common.unknownUser"),
        });
      case "shared-edit":
        return t("workspaces.copyToMatter.unsavedSharedEdit", { documentName });
      case "recovery-draft":
        return t("workspaces.copyToMatter.unsavedRecoveryDraft", {
          columnName: unsavedText.columnName,
          documentName,
        });
      default:
        unsavedText satisfies never;
        return panic("Unhandled unsaved text");
    }
  };
};

/** Every item that stayed where it was, with its reason. */
export const TransferFailures = ({
  failures,
  showMore,
}: {
  failures: readonly CopyToMatterFailure[];
  showMore: (hidden: number) => string;
}) => (
  <span className="block">
    <CappedItems
      items={failures}
      labels={{ showMore }}
      limit={MAX_DISPLAYED_FAILURES}
      placement="text"
    >
      {({ entityId, entityName, reason }) => (
        <span className="block" key={entityId}>
          <bdi>{entityName}</bdi>: {reason}
        </span>
      )}
    </CappedItems>
  </span>
);
