import { useTranslations } from "use-intl";

import {
  AUDIT_ACTION,
  LEGAL_LIST_ITEM_OPERATION,
} from "@stll/api-contract/audit-log";
import type { LegalListItemOperation } from "@stll/api-contract/audit-log";

import type { TranslationKey } from "@/i18n/types";

type OperationWords = {
  done: TranslationKey;
  /** What it was done to, when that is a part of the item. */
  part?: TranslationKey;
};

/** `null` where the word for the audited action already says it. */
const OPERATION_WORDS = {
  [LEGAL_LIST_ITEM_OPERATION.commentAdded]: null,
  [LEGAL_LIST_ITEM_OPERATION.factDetailsSet]: null,
  [LEGAL_LIST_ITEM_OPERATION.itemUpdated]: null,
  [LEGAL_LIST_ITEM_OPERATION.occurredOnSet]: null,
  [LEGAL_LIST_ITEM_OPERATION.reviewRecorded]: {
    done: "workspaces.overview.activity.actorActions.reviewed",
  },
  [LEGAL_LIST_ITEM_OPERATION.sampleFactCreated]: null,
  [LEGAL_LIST_ITEM_OPERATION.sourceAdded]: {
    done: "workspaces.overview.activity.actorActions.added",
    part: "common.document",
  },
  [LEGAL_LIST_ITEM_OPERATION.sourceVerificationChanged]: {
    done: "workspaces.overview.activity.actorActions.reviewed",
    part: "common.document",
  },
} as const satisfies Record<LegalListItemOperation, OperationWords | null>;

const isListItemOperation = (
  operation: string,
): operation is LegalListItemOperation =>
  Object.hasOwn(OPERATION_WORDS, operation);

type ListItemActivityLabelProps = {
  /** Null for a record that names none or whose details are withheld. */
  operation: string | null;
  action: string;
};

export const ListItemActivityLabel = ({
  operation,
  action,
}: ListItemActivityLabelProps) => {
  const t = useTranslations();
  // An item's history also holds records about its task, which have other
  // operations; the action describes those.
  const words: OperationWords | null =
    operation !== null && isListItemOperation(operation)
      ? OPERATION_WORDS[operation]
      : null;
  if (words !== null) {
    return words.part === undefined
      ? t(words.done)
      : `${t(words.done)} · ${t(words.part)}`;
  }
  switch (action) {
    case AUDIT_ACTION.CREATE:
      return t("workspaces.overview.activity.actorActions.created");
    case AUDIT_ACTION.UPDATE:
      return t("workspaces.overview.activity.actorActions.updated");
    case AUDIT_ACTION.DELETE:
      return t("workspaces.overview.activity.actorActions.deleted");
    case AUDIT_ACTION.EXECUTE:
      return t("workspaces.overview.activity.actorActions.executed");
    case AUDIT_ACTION.REVIEW:
      return t("workspaces.overview.activity.actorActions.reviewed");
    case AUDIT_ACTION.CANCEL:
      return t("workspaces.overview.activity.actorActions.cancelled");
    default:
      return t("common.history");
  }
};
