import { Fragment, useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useElementSize, useIntersecting } from "@stll/ui/effects-dom";
import { ScrollArea } from "@stll/ui/scroll-area";
import { useTaskDisplayName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { propertyAiCellState } from "@/components/workspaces/ai-cell-state.logic";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import {
  getEntityName,
  getFieldValue,
  getFileFromFields,
  getFirstFile,
} from "@/components/workspaces/entity-utils";
import { FieldValue } from "@/components/workspaces/field-value";
import {
  HighlightedText,
  useTableFindHighlight,
} from "@/components/workspaces/table/find-highlight";
import { splitByMatch } from "@/components/workspaces/table/find-highlight.logic";
import { tableFileStem } from "@/components/workspaces/table/table-file-name";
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
const PHONE_ROW_ESTIMATE_PX = 88;
const ROWS_PER_SECTION = 12;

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
  taskDetails: (id: string) => ReactNode;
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
  taskDetails,
  view,
}: TablePhoneListProps) => {
  const t = useTranslations();
  const isMobile = useIsMobile();
  const revealed = usePortraitRevealed(view);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  return (
    <>
      {isMobile && !revealed && (
        <ScrollArea
          axis="vertical"
          viewportRef={setViewport}
          className="hidden max-md:portrait:pointer-coarse:flex"
        >
          {Array.from(
            { length: Math.ceil(entities.length / ROWS_PER_SECTION) },
            (_, index) => {
              const start = index * ROWS_PER_SECTION;
              const section = entities.slice(start, start + ROWS_PER_SECTION);
              return (
                <PhoneSection
                  key={section.at(0)?.entityId}
                  entities={section}
                  first={start === 0}
                  properties={properties}
                  taskDetails={taskDetails}
                  viewport={viewport}
                  workspaceId={view.workspaceId}
                />
              );
            },
          )}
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

/** Keep a section's measured space when its rows leave the scroll window. */
const PhoneSection = ({
  entities,
  first,
  properties,
  taskDetails,
  viewport,
  workspaceId,
}: Pick<TablePhoneListProps, "entities" | "properties" | "taskDetails"> & {
  first: boolean;
  viewport: HTMLDivElement | null;
  workspaceId: string;
}) => {
  const [list, setList] = useState<HTMLUListElement | null>(null);
  const [focused, setFocused] = useState(false);
  const near = useIntersecting(list, { root: viewport, rootMargin: "600px" });
  const size = useElementSize(list);
  const visible = first || near || focused;
  return (
    <ul
      className="divide-y border-b"
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={() => setFocused(false)}
      ref={setList}
      style={
        visible
          ? undefined
          : {
              height:
                size !== null && size.height > 0
                  ? size.height
                  : entities.length * PHONE_ROW_ESTIMATE_PX,
            }
      }
    >
      {visible &&
        entities.map((entity) => (
          <li key={entity.entityId}>
            <PhoneRow
              entity={entity}
              properties={properties}
              taskDetails={taskDetails}
              workspaceId={workspaceId}
            />
          </li>
        ))}
    </ul>
  );
};

type PhoneRowProps = {
  entity: TableTreeNode;
  properties: readonly WorkspaceProperty[];
  taskDetails: (id: string) => ReactNode;
  workspaceId: string;
};

export const PhoneRow = ({
  entity,
  properties,
  taskDetails,
  workspaceId,
}: PhoneRowProps) => {
  const displayName = usePropertyDisplayName();
  const highlight = useTableFindHighlight();
  const match =
    highlight && entity.kind !== "task"
      ? getFileFromFields(
          properties.flatMap(({ id }) => {
            const field = entity.fields[id];
            return highlight.columnIds.has(id) &&
              field?.content.type === "file" &&
              splitByMatch(field.content.fileName, highlight.term).some(
                (segment) => segment.matched,
              )
              ? [field]
              : [];
          }),
        )
      : null;
  const file = match ?? getFirstFile(entity);
  const taskName = useTaskDisplayName(entity.name);
  const name =
    entity.kind === "task"
      ? taskName.label
      : (match?.fileName ?? getEntityName(entity));
  // During Find a later column can explain why this row matched.
  const facts = [];
  for (const property of properties) {
    const field = entity.fields[property.id];
    if (
      !field ||
      field.content.type === "file" ||
      propertyAiCellState(field).type !== "done" ||
      (getFieldValue(field) ?? "").trim() === ""
    ) {
      continue;
    }
    if (highlight && !highlight.columnIds.has(property.id)) {
      continue;
    }
    facts.push({ field, property });
    if (!highlight && facts.length === MAX_FACTS) {
      break;
    }
  }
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

  const content = (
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
          {highlight ? (
            <HighlightedText
              columnId={
                file && highlight.columnIds.has(file.propertyId)
                  ? file.propertyId
                  : undefined
              }
              text={name}
            />
          ) : (
            Array.from(
              (file ? tableFileStem(name) : name).matchAll(
                /[^_-]+[_-]*|[_-]+/gu,
              ),
              ({ 0: part, index }) => (
                <Fragment key={index}>
                  {part}
                  <wbr />
                </Fragment>
              ),
            )
          )}
        </TruncatedText>
        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {entity.kind === "task" && taskDetails(entity.entityId)}
          {facts.map(({ field, property }) => {
            const value = (
              <FieldValue
                content={field.content}
                key={property.id}
                property={property}
                variant={field.content.type === "record" ? "table" : "kanban"}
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
  );
  return entity.kind === "task" || file ? (
    <Button
      className="block w-full"
      focusRing="inside"
      onClick={open}
      size="inline"
      variant="ghost"
    >
      {content}
    </Button>
  ) : (
    content
  );
};
