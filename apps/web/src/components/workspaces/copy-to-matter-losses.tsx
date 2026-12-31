import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { Button } from "@stll/ui/button";
import { CappedItems } from "@stll/ui/capped-items";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ArrowLeftIcon } from "@stll/ui/icons";

import type {
  RefusedFiles,
  TransferItem,
} from "@/components/workspaces/copy-to-matter-dialog.logic";
import { useFormatter } from "@/i18n/formatting-context";

const MAX_DISPLAYED_ROWS = 5;

type TransferLossesStepProps = {
  /** The items a move would take, each with what it would lose. */
  items: readonly TransferItem[];
  /** The items no move can take, each with the files it would lose. */
  refused: readonly RefusedFiles[];
  /** The names of the items of the selection that have already moved. */
  movedNames: readonly string[];
  /** The matter the person chose; null when its name is not known. */
  matterName: string | null;
  /** The selection holds a single item. */
  named: boolean;
  submitting: boolean;
  /** Absent once something moved: the first step would offer it again. */
  onBack: (() => void) | undefined;
  onCopy: () => void;
  onMove: () => void;
};

/** The dialog's second step: what a move would lose, and the ways on. */
export const TransferLossesStep = ({
  items,
  refused,
  movedNames,
  matterName,
  named,
  submitting,
  onBack,
  onCopy,
  onMove,
}: TransferLossesStepProps) => {
  const t = useTranslations();
  const losesValues = items.some(
    ({ losses }) => losses.droppedColumns !== null,
  );
  const onlyLinks = !losesValues && refused.length === 0;
  const plainVariant = onlyLinks ? "default" : "outline";
  const moveButton = (
    <Button
      disabled={submitting}
      disabledReason={t("common.loading")}
      key="move"
      onClick={onMove}
      variant={losesValues ? "destructive" : plainVariant}
    >
      <MoveLabel
        count={refused.length > 0 ? items.length : undefined}
        losesValues={losesValues}
      />
    </Button>
  );
  const copyButton = (
    <Button
      disabled={submitting}
      disabledReason={t("common.loading")}
      onClick={onCopy}
    >
      {t("common.copy")}
    </Button>
  );
  return (
    <>
      <DialogHeader>
        {/* The button that led here is gone, so the reader starts again. */}
        <DialogTitle ref={focusOnMount} tabIndex={-1}>
          <StepTitle
            items={items}
            losesValues={losesValues}
            named={named}
            refused={refused}
          />
        </DialogTitle>
        <DialogDescription render={<div />}>
          <AlreadyMoved names={movedNames} />
          <StepReason
            items={items}
            losesValues={losesValues}
            matterName={matterName}
            named={named}
            refused={refused}
          />
        </DialogDescription>
      </DialogHeader>
      <DialogPanel inert={submitting}>
        <div className="space-y-4 text-sm">
          <Losses
            items={items}
            losesValues={losesValues}
            matterName={matterName}
            named={named}
            refused={refused}
          />
          <CopyLacks losesValues={losesValues} refused={refused} />
        </div>
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          main={onlyLinks ? moveButton : copyButton}
          others={[!onlyLinks && items.length > 0 && moveButton]}
          start={
            onBack !== undefined && (
              <Button
                disabled={submitting}
                disabledReason={t("common.loading")}
                icon={<DirectionalIcon icon={ArrowLeftIcon} />}
                onClick={onBack}
                variant="ghost"
              >
                {t("common.back")}
              </Button>
            )
          }
        />
      </DialogFooter>
    </>
  );
};

const focusOnMount = (element: HTMLElement | null) => {
  element?.focus();
};

type MoveLabelProps = {
  /** Named only when other items cannot move. */
  count: number | undefined;
  losesValues: boolean;
};

const MoveLabel = ({ count, losesValues }: MoveLabelProps) => {
  const t = useTranslations();
  if (!losesValues) {
    return count === undefined
      ? t("workspaces.copyToMatter.moveButton")
      : t("workspaces.copyToMatter.moveCount", { count });
  }
  return count === undefined
    ? t("workspaces.copyToMatter.moveAndDelete")
    : t("workspaces.copyToMatter.moveCountAndDelete", { count });
};

type LossesProps = Pick<TransferLossesStepProps, "items" | "refused" | "named">;
type StepTextProps = LossesProps & { losesValues: boolean };

const refusedTitleKey = ({
  named,
  refused,
}: Pick<LossesProps, "named" | "refused">) => {
  if (!named) {
    return "workspaces.copyToMatter.refusedSeveral";
  }
  const kind = refused.at(0)?.item.kind;
  if (kind === "document") {
    return "workspaces.copyToMatter.refusedDocument";
  }
  return kind === "folder"
    ? "workspaces.copyToMatter.refusedFolder"
    : "workspaces.copyToMatter.refusedItem";
};

const StepTitle = ({ items, refused, named, losesValues }: StepTextProps) => {
  const t = useTranslations();
  if (refused.length > 0) {
    return items.length > 0
      ? t("workspaces.copyToMatter.mixedTitle")
      : t(refusedTitleKey({ named, refused }));
  }
  return losesValues
    ? t("workspaces.copyToMatter.lossTitle")
    : t("workspaces.copyToMatter.taskLinksTitle");
};

/** Says first what is done: the rest of the step is about what stayed. */
const AlreadyMoved = ({ names }: { names: readonly string[] }) => {
  const t = useTranslations();
  const first = names.at(0);
  if (first === undefined) {
    return null;
  }
  const name = isolatedText(first);
  return (
    <p className="wrap-anywhere">
      {names.length === 1
        ? t("workspaces.copyToMatter.alreadyMoved", { name })
        : t("workspaces.copyToMatter.alreadyMovedMore", {
            count: names.length - 1,
            name,
          })}
    </p>
  );
};

type InMatterProps = Pick<TransferLossesStepProps, "matterName">;

const StepReason = ({
  items,
  refused,
  named,
  losesValues,
  matterName,
}: StepTextProps & InMatterProps) => {
  const t = useTranslations();
  if (refused.length > 0) {
    // Each group says its own reason.
    return null;
  }
  if (losesValues) {
    return (
      <p className="wrap-anywhere">
        {matterName === null
          ? t("workspaces.copyToMatter.lossReasonUnnamed")
          : t("workspaces.copyToMatter.lossReason", {
              matter: isolatedText(matterName),
            })}
      </p>
    );
  }
  // Two items may share a link, so several items get no total.
  return (
    <p>
      {named
        ? t("workspaces.copyToMatter.taskLinksDescription", {
            count: items.at(0)?.losses.taskLinks ?? 0,
          })
        : t("workspaces.copyToMatter.taskLinksDescriptionSeveral")}
    </p>
  );
};

const fileCountOf = (refused: readonly RefusedFiles[]) =>
  refused.reduce((sum, { files }) => sum + files.count, 0);

/** What copying instead means: the copy lacks it, the original keeps it. */
const CopyLacks = ({
  refused,
  losesValues,
}: Pick<StepTextProps, "refused" | "losesValues">) => {
  const t = useTranslations();
  const count = fileCountOf(refused);
  if (count === 0 && !losesValues) {
    return null;
  }
  if (count === 0) {
    return (
      <p className="text-muted-foreground">
        {t("workspaces.copyToMatter.valuesStay")}
      </p>
    );
  }
  return (
    <p className="text-muted-foreground">
      {losesValues
        ? t("workspaces.copyToMatter.valuesAndFilesStay", { count })
        : t("workspaces.copyToMatter.filesStay", { count })}
    </p>
  );
};

const Losses = ({
  items,
  refused,
  named,
  losesValues,
  matterName,
}: StepTextProps & InMatterProps) => {
  const t = useTranslations();
  // The reason above already counts the task links of a single item.
  const listed = items.length > 0 && (losesValues || !named);
  return (
    <>
      {listed && (
        <div className="space-y-1">
          {refused.length > 0 && (
            <p className="text-muted-foreground">
              {losesValues
                ? t("workspaces.copyToMatter.valuesGroup")
                : t("workspaces.copyToMatter.taskLinksDescriptionSeveral")}
            </p>
          )}
          <ItemsWithLosses items={items} />
        </div>
      )}
      {refused.length > 0 && (
        <LostFiles
          grouped={items.length > 0}
          matterName={matterName}
          named={named}
          refused={refused}
        />
      )}
    </>
  );
};

/** Each item by name, with everything it would lose below it. */
const ItemsWithLosses = ({ items }: Pick<LossesProps, "items">) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <Rows items={items}>
      {({ entityId, entityName, kind, losses }) => (
        <NamedRow key={entityId} name={entityName}>
          {/* All of them: nobody agrees to lose what they cannot read. */}
          {format.list([
            ...(losses.droppedColumns === null
              ? []
              : losses.droppedColumns.columns.map(({ columnName, documents }) =>
                  // A folder also says how many documents have a value.
                  kind === "folder"
                    ? `${isolatedText(columnName)}: ${t(
                        "workspaces.documentsCount",
                        { count: documents },
                      )}`
                    : isolatedText(columnName),
                )),
            ...(losses.taskLinks > 0
              ? [
                  t("workspaces.copyToMatter.taskLinksCount", {
                    count: losses.taskLinks,
                  }),
                ]
              : []),
          ])}
        </NamedRow>
      )}
    </Rows>
  );
};

type LostFilesProps = Pick<LossesProps, "named" | "refused"> &
  InMatterProps & {
    /** Another group stands above this one. */
    grouped: boolean;
  };

const LostFiles = ({ refused, named, grouped, matterName }: LostFilesProps) => {
  const t = useTranslations();
  const matter = matterName === null ? null : isolatedText(matterName);
  const count = fileCountOf(refused);
  const only = named && count === 1 ? refused.at(0)?.files.files.at(0) : null;
  const heading = () => {
    if (grouped) {
      return t("workspaces.copyToMatter.filesGroup", { count });
    }
    return matter === null
      ? t("workspaces.copyToMatter.filesLostUnnamed", { count })
      : t("workspaces.copyToMatter.filesLost", { count, matter });
  };
  return (
    <div className="space-y-1">
      {only ? (
        <p className="wrap-anywhere">
          {matter === null
            ? t("workspaces.copyToMatter.fileLostUnnamed", {
                columnName: only.columnName,
                fileName: only.fileName,
              })
            : t("workspaces.copyToMatter.fileLost", {
                columnName: only.columnName,
                fileName: only.fileName,
                matter,
              })}
        </p>
      ) : (
        <>
          <p className="text-muted-foreground wrap-anywhere">{heading()}</p>
          <Rows items={refused}>
            {({ item, files }) => (
              <NamedRow key={item.entityId} name={item.entityName}>
                <FileNames files={files} />
              </NamedRow>
            )}
          </Rows>
        </>
      )}
    </div>
  );
};

const FileNames = ({ files }: Pick<RefusedFiles, "files">) => {
  const t = useTranslations();
  const format = useFormatter();
  const unnamed = files.count - files.files.length;
  return format.list([
    ...files.files.map(({ columnName, fileName }) =>
      isolatedText(
        t("workspaces.copyToMatter.fileInColumn", { columnName, fileName }),
      ),
    ),
    ...(unnamed > 0
      ? [t("workspaces.copyToMatter.moreNames", { count: unnamed })]
      : []),
  ]);
};

const NamedRow = ({
  name,
  children,
}: {
  name: string;
  children: ReactNode;
}) => (
  <li className="py-0.5">
    <bdi className="font-medium">{name}</bdi>
    <span className="text-muted-foreground block">{children}</span>
  </li>
);

type RowsProps<Item> = {
  items: readonly Item[];
  children: (item: Item) => ReactNode;
};

/** The first few rows; one more press shows them all. */
const Rows = <Item,>({ items, children }: RowsProps<Item>) => {
  const t = useTranslations();
  return (
    <ul className="wrap-anywhere">
      <CappedItems
        items={items}
        labels={{
          showMore: (count) => t("workspaces.copyToMatter.moreRows", { count }),
        }}
        limit={MAX_DISPLAYED_ROWS}
        placement="compact"
      >
        {children}
      </CappedItems>
    </ul>
  );
};
