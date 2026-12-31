import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import type { DroppedColumn } from "@stll/api-contract/handler-refusal";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { CappedItems } from "@stll/ui/capped-items";
import { DecisionBar } from "@stll/ui/decision-bar";

import { useShowMoreLabel } from "@/components/capped-items";
import type { TransferItem } from "@/components/workspaces/copy-to-matter-dialog.logic";
import { TransferFailures } from "@/components/workspaces/copy-to-matter-failures";
import { useFormatter } from "@/i18n/formatting-context";

const MAX_DISPLAYED_COLUMNS = 3;

type TransferLossesConfirmationProps = {
  /** The items the server left in place, each with what it would lose. */
  items: readonly TransferItem[];
  /** The dialog behind the question already names a single item. */
  named: boolean;
  onCancel: () => void;
  onConfirm: () => void;
};

/** Asks once before a move removes values or links that cannot go along. */
export const TransferLossesConfirmation = ({
  items,
  named,
  onCancel,
  onConfirm,
}: TransferLossesConfirmationProps) => {
  const t = useTranslations();
  const losesValues = items.some(
    ({ losses }) => losses.droppedColumns !== null,
  );
  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open) {
          onCancel();
        }
      }}
      open
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {losesValues
              ? t("workspaces.copyToMatter.valuesTitle")
              : t("workspaces.copyToMatter.taskLinksTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {losesValues ? (
              <DroppedValues items={items} named={named} />
            ) : (
              <DroppedTaskLinks items={items} named={named} />
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <Button onClick={onCancel} variant="outline">
                {t("common.cancel")}
              </Button>
            }
            main={
              <Button
                onClick={onConfirm}
                variant={losesValues ? "destructive" : "default"}
              >
                {losesValues
                  ? t("workspaces.copyToMatter.moveAndDeleteValues")
                  : t("workspaces.copyToMatter.moveButton")}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type LossesProps = Pick<TransferLossesConfirmationProps, "items" | "named">;

const DroppedTaskLinks = ({ items, named }: LossesProps) => {
  const t = useTranslations();
  // Two items may share a link, so several items get no total.
  const [only, ...others] = items;
  return (
    <>
      {only === undefined || others.length > 0
        ? t("workspaces.copyToMatter.taskLinksDescriptionSeveral")
        : t("workspaces.copyToMatter.taskLinksDescription", {
            count: only.losses.taskLinks,
          })}
      {!named && <LossesByItem items={items} />}
    </>
  );
};

const DroppedValues = ({ items, named }: LossesProps) => {
  const t = useTranslations();
  const only = named ? items.at(0) : undefined;
  const columns = only?.losses.droppedColumns?.columns;
  return (
    <>
      {only === undefined || columns === undefined ? (
        <>
          {t("workspaces.copyToMatter.valuesDescriptionSeveral")}
          <LossesByItem items={items} />
        </>
      ) : (
        <>
          {t("workspaces.copyToMatter.valuesDescription", {
            count: columns.length,
          })}
          <DroppedColumnList
            columns={columns}
            counted={only.kind === "folder"}
          />
          {only.losses.taskLinks > 0 && (
            <span className="mt-2 block">
              {t("workspaces.copyToMatter.taskLinksDescription", {
                count: only.losses.taskLinks,
              })}
            </span>
          )}
        </>
      )}
      <span className="mt-2 block">
        {t("workspaces.copyToMatter.valuesWayOut")}
      </span>
    </>
  );
};

type DroppedColumnListProps = {
  columns: readonly DroppedColumn[];
  /** Whether each column says how many documents have a value in it. */
  counted: boolean;
};

const DroppedColumnList = ({ columns, counted }: DroppedColumnListProps) => {
  const t = useTranslations();
  const showMore = useShowMoreLabel();
  return (
    <span className="text-foreground block">
      <CappedItems
        // Two columns may share their name, so the place tells them apart.
        items={columns.map((column, place) => ({ ...column, place }))}
        labels={{ showMore }}
        limit={MAX_DISPLAYED_COLUMNS}
        placement="text"
      >
        {({ columnName, documents, place }) => (
          <span className="block" key={place}>
            <bdi>{columnName}</bdi>
            {counted &&
              `: ${t("workspaces.documentsCount", { count: documents })}`}
          </span>
        )}
      </CappedItems>
    </span>
  );
};

/** One line per item with everything it would lose. */
const LossesByItem = ({ items }: Pick<LossesProps, "items">) => {
  const t = useTranslations();
  const showMore = useShowMoreLabel();
  const format = useFormatter();
  return (
    <TransferFailures
      failures={items.map(({ entityId, entityName, losses }) => ({
        entityId,
        entityName,
        // All of them: nobody agrees to lose what they cannot read.
        reason: format.list([
          ...(losses.taskLinks > 0
            ? [
                t("workspaces.copyToMatter.taskLinksCount", {
                  count: losses.taskLinks,
                }),
              ]
            : []),
          ...(losses.droppedColumns === null
            ? []
            : losses.droppedColumns.columns.map(({ columnName }) =>
                isolatedText(columnName),
              )),
        ]),
      }))}
      showMore={showMore}
    />
  );
};
