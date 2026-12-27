import { Fragment } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { propertyAiCellState } from "@/components/workspaces/ai-cell-state.logic";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import {
  getEntityName,
  getFirstFile,
} from "@/components/workspaces/entity-utils";
import { FieldValue } from "@/components/workspaces/field-value";
import type { TableTreeNode } from "@/components/workspaces/table/types";
import type { WorkspaceProperty } from "@/lib/types";
import { usePortraitRevealed } from "@/lib/workspaces/portrait-reveal-store";
import type { PortraitRevealRef } from "@/lib/workspaces/portrait-reveal-store";
import { usePropertyDisplayName } from "@/lib/workspaces/property-display-name";
import {
  PHONE_LIST_ROW_CLASS,
  PhoneListTable,
} from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-phone-list.pending";

/** What a row says under its name: the view's first columns with a value. */
const MAX_FACTS = 4;

const NAMED_FACTS: ReadonlySet<WorkspaceProperty["content"]["type"]> = new Set([
  "date",
  "int",
  "money",
]);

type TablePhoneListProps = {
  children: ReactNode;
  entities: readonly TableTreeNode[];
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
  /** The view's visible columns, in the view's order. */
  properties: readonly WorkspaceProperty[];
  view: PortraitRevealRef;
};

/**
 * A matter table on a phone held upright: the same rows, in the same order and
 * under the same filters, as a list. Turning the phone, or the toolbar's
 * switch, shows the table itself.
 */
export const TablePhoneList = ({
  children,
  entities,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  properties,
  view,
}: TablePhoneListProps) => {
  const t = useTranslations();
  const isMobile = useIsMobile();
  const revealed = usePortraitRevealed(view);

  return (
    <>
      {isMobile && !revealed && (
        <ScrollArea
          axis="vertical"
          className="hidden max-md:portrait:pointer-coarse:flex"
        >
          <ul className="divide-y">
            {entities.map((entity) => (
              <PhoneRow
                entity={entity}
                key={entity.entityId}
                properties={properties}
                workspaceId={view.workspaceId}
              />
            ))}
          </ul>
          {hasNextPage && (
            <div className="flex justify-center p-3">
              <Button
                disabled={isFetchingNextPage}
                disabledReason={t("common.loading")}
                onClick={onLoadMore}
                variant="outline"
              >
                {t("common.loadMore")}
              </Button>
            </div>
          )}
        </ScrollArea>
      )}
      <PhoneListTable revealed={revealed}>{children}</PhoneListTable>
    </>
  );
};

type PhoneRowProps = {
  entity: TableTreeNode;
  properties: readonly WorkspaceProperty[];
  workspaceId: string;
};

const PhoneRow = ({ entity, properties, workspaceId }: PhoneRowProps) => {
  const displayName = usePropertyDisplayName();
  const file = getFirstFile(entity);
  const name = getEntityName(entity);
  const facts = properties
    .flatMap((property) => {
      const field = entity.fields[property.id];
      return field === undefined ||
        field.content.type === "file" ||
        propertyAiCellState(field).type !== "done"
        ? []
        : [{ field, property }];
    })
    .slice(0, MAX_FACTS);
  const open = () => {
    const inspector = useInspectorTabsStore.getState();
    if (entity.kind === "task") {
      inspector.openTask({
        taskId: entity.entityId,
        workspaceId,
        label: name,
      });
      return;
    }
    if (file) {
      inspector.openFile({
        id: file.fieldId,
        entityId: file.entityId,
        label: file.fileName,
        fileName: file.fileName,
        mimeType: file.mimeType,
        pdfFileId: file.pdfFileId,
        propertyId: file.propertyId,
        workspaceId,
      });
    }
  };

  return (
    <li className="[contain-intrinsic-size:auto_5.5rem] [content-visibility:auto]">
      <Button
        className="block w-full"
        focusRing="inside"
        onClick={open}
        variant="plain"
      >
        <span className={cn("active:bg-muted", PHONE_LIST_ROW_CLASS)}>
          <EntityKindIcon
            className="mt-0.5 size-4 shrink-0"
            fileName={file?.fileName}
            kind={entity.kind}
            mimeType={file?.mimeType}
          />
          <span className="min-w-0 flex-1">
            <TruncatedText
              className="wrap-anywhere"
              hint={false}
              lines={2}
              render={<BidiText as="span" />}
            >
              {/* The icon says the type; a long name breaks between its words. */}
              {Array.from(
                (file ? name.replace(/\.[a-z0-9]{2,5}$/iu, "") : name).matchAll(
                  /[^_-]+[_-]*|[_-]+/gu,
                ),
                ({ 0: part, index }) => (
                  <Fragment key={index}>
                    {part}
                    <wbr />
                  </Fragment>
                ),
              )}
            </TruncatedText>
            <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {facts.map(({ field, property }) => {
                const value = (
                  <FieldValue
                    content={field.content}
                    key={property.id}
                    property={property}
                    variant="kanban"
                  />
                );
                // A date or a figure says nothing without the name of its column.
                return NAMED_FACTS.has(property.content.type) ? (
                  <span
                    className="text-muted-foreground flex items-center gap-1 text-xs"
                    key={property.id}
                  >
                    {displayName(property)}
                    {value}
                  </span>
                ) : (
                  value
                );
              })}
            </span>
          </span>
        </span>
      </Button>
    </li>
  );
};
