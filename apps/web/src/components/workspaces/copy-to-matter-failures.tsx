import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import type {
  HandlerErrorDroppedColumns,
  HandlerErrorTaskLinks,
  HandlerErrorUnsavedText,
  TransferLeftOut,
} from "@stll/api-contract/handler-refusal";
import { CappedItems } from "@stll/ui/capped-items";

import {
  type CopyToMatterFailure,
  getCopyToMatterErrorKey,
} from "@/components/workspaces/copy-to-matter-dialog.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { formatListWithMore } from "@/i18n/list-format";

const MAX_DISPLAYED_FAILURES = 3;
const MAX_LISTED_NAMES = 5;

/** The body of a refused transfer; null when no answer arrived. */
type TransferRefusal = {
  message: string;
  droppedColumns?: HandlerErrorDroppedColumns | undefined;
  taskLinks?: HandlerErrorTaskLinks | undefined;
  unsavedText?: HandlerErrorUnsavedText | undefined;
} | null;

/** Names in one phrase: the first few, then how many more there are. */
const useNameList = () => {
  const t = useTranslations();
  const format = useFormatter();
  return (names: readonly string[], count = names.length): string => {
    const named = names.slice(0, MAX_LISTED_NAMES);
    return formatListWithMore({
      items: named.map((name) => isolatedText(name)),
      additionalCount: count - named.length,
      formatList: (items) => format.list(items),
      formatMore: (more) =>
        t("workspaces.copyToMatter.moreNames", { count: more }),
    });
  };
};

/** Says what the copies lack; undefined when they lack nothing. */
export const useLeftOutNotice = () => {
  const t = useTranslations();
  const nameList = useNameList();
  return (copies: readonly TransferLeftOut[]): ReactNode => {
    // Several copies often lack the same column; it is named once.
    const columns = [
      ...new Set(
        copies.flatMap(({ droppedColumns }) =>
          droppedColumns.map(({ columnName }) => columnName),
        ),
      ),
    ];
    const files = copies.flatMap(({ droppedFiles }) =>
      droppedFiles.files.map(({ fileName }) => fileName),
    );
    if (columns.length === 0 && files.length === 0) {
      return undefined;
    }
    const fileCount = copies.reduce(
      (sum, { droppedFiles }) => sum + droppedFiles.count,
      0,
    );
    return (
      <>
        {columns.length > 0 && (
          <span className="block">
            {t("workspaces.copyToMatter.copiedWithoutValues", {
              columns: nameList(columns),
              count: columns.length,
            })}
          </span>
        )}
        {files.length > 0 && (
          <span className="block">
            {t("workspaces.copyToMatter.copiedWithoutFiles", {
              count: fileCount,
              files: nameList(files, fileCount),
            })}
          </span>
        )}
        <span className="block">
          {t("workspaces.copyToMatter.originalKeepsEverything")}
        </span>
      </>
    );
  };
};

/** Says why an item was not transferred and what the person can do. */
export const useTransferRefusalReason = () => {
  const t = useTranslations();
  const nameList = useNameList();
  return (refusal: TransferRefusal): string => {
    const droppedColumns = refusal?.droppedColumns;
    if (droppedColumns?.type === "files") {
      const { count, files } = droppedColumns;
      const [only] = files;
      if (count === 1 && only !== undefined) {
        return t("workspaces.copyToMatter.fileWithoutColumn", {
          columnName: only.columnName,
          fileName: only.fileName,
        });
      }
      return t("workspaces.copyToMatter.filesWithoutColumn", {
        count,
        files: nameList(
          files.map(({ columnName, fileName }) =>
            t("workspaces.copyToMatter.fileInColumn", { columnName, fileName }),
          ),
          count,
        ),
      });
    }
    if (droppedColumns?.type === "values") {
      const { columns } = droppedColumns;
      return t("workspaces.copyToMatter.valuesNotConfirmed", {
        columns: nameList(columns.map(({ columnName }) => columnName)),
        count: columns.length,
      });
    }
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
