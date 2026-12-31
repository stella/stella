import { useState } from "react";

import type { InferDataFromTag } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ListPurpose } from "@stll/api-contract/list-purposes";
import { Button } from "@stll/ui/button";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import {
  CheckIcon,
  CircleCheckIcon,
  CircleIcon,
  HistoryIcon,
  Maximize2Icon,
  PlusIcon,
} from "@stll/ui/icons";
import {
  List,
  ListEmpty,
  ListGroup,
  ListGroupCount,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { DocumentIcon } from "@/components/document-icon";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { FieldValue } from "@/components/workspaces/field-value";
import {
  SourceLocatorLine,
  sourceLocatorPage,
  useOpenSourceDocument,
} from "@/components/workspaces/list-source";
import {
  isListItemType,
  isTaskPriority,
  isTaskStatus,
} from "@/components/workspaces/tasks/task-detail-constants";
import { useFactDateText } from "@/features/avt/fact-date";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { usePropertyDisplayName } from "@/lib/workspaces/property-display-name";
import type {
  legalListItemsOptions,
  legalListOptions,
} from "@/lib/workspaces/queries/legal-lists";
import type { propertiesOptions } from "@/lib/workspaces/queries/properties";
import {
  ITEM_TYPE_ICON,
  listItemHappens,
} from "@/routes/_protected.workspaces/$workspaceId/-list-purposes.logic";

type ListDetailData = InferDataFromTag<
  unknown,
  ReturnType<typeof legalListOptions>["queryKey"]
>;
type ListItemsData = InferDataFromTag<
  unknown,
  ReturnType<typeof legalListItemsOptions>["queryKey"]
>;
type ListPropertiesData = InferDataFromTag<
  unknown,
  ReturnType<typeof propertiesOptions>["queryKey"]
>;
type ListEntry = ListItemsData["pages"][number]["items"][number];

type EntriesContext = {
  listData: ListDetailData;
  openProof: (itemId: string) => void;
  propertiesData: ListPropertiesData | undefined;
  purpose: ListPurpose;
  /** Stores the day an entry happened; null clears it. */
  saveDate: (itemId: string, day: string | null) => Promise<void>;
  verifyItem: (itemId: string) => Promise<void>;
  workspaceId: string;
};

type ListEntriesProps = EntriesContext & {
  entries: readonly ListEntry[];
  /** Every entry is loaded, so a section's count and emptiness are known. */
  complete: boolean;
};

/** The list's entries, one group per section, the ones without a section last.
 *  A list without sections is one plain list. */
export const ListEntries = ({
  complete,
  entries,
  ...context
}: ListEntriesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const { sections } = context.listData;
  const loose = entries.filter(
    ({ sectionId }) => !sections.some((section) => section.id === sectionId),
  );
  const groups = [
    ...sections
      .map((section) => ({
        id: section.id,
        name: section.name,
        rows: entries.filter(({ sectionId }) => sectionId === section.id),
      }))
      .filter(({ rows }) => complete || rows.length > 0),
    ...(loose.length > 0
      ? [
          {
            id: "loose",
            name: t("workspaces.lists.otherEntries"),
            rows: loose,
          },
        ]
      : []),
  ];

  return groups.map((group) => (
    <ListGroup key={group.id}>
      {sections.length > 0 && (
        <ListGroupHeader>
          <ListGroupHeading>
            <ListGroupTitle>
              <bdi>{group.name}</bdi>
              {complete && (
                <ListGroupCount count={format.number(group.rows.length)} />
              )}
            </ListGroupTitle>
          </ListGroupHeading>
        </ListGroupHeader>
      )}
      <List>
        {group.rows.length === 0 && (
          <ListEmpty>{t("workspaces.lists.emptySection")}</ListEmpty>
        )}
        {group.rows.map((entry) => (
          <EntryRow entry={entry} key={entry.id} {...context} />
        ))}
      </List>
    </ListGroup>
  ));
};

const EntryRow = ({
  entry,
  listData,
  openProof,
  propertiesData,
  purpose,
  saveDate,
  verifyItem,
  workspaceId,
}: EntriesContext & { entry: ListEntry }) => {
  const t = useTranslations();
  const date = useEntryDate(entry);
  const checked = entry.verified !== null;
  const entryDate = (
    <TimelineDate date={date} entry={entry} saveDate={saveDate} />
  );
  const openEntry = () =>
    useInspectorTabsStore.getState().openTask({
      taskId: entry.id,
      openedFrom: "list",
      workspaceId,
      isNew: false,
    });
  const [checking, setChecking] = useState(false);
  const check = () => {
    if (checking) {
      return;
    }
    setChecking(true);
    detached(
      verifyItem(entry.id).finally(() => setChecking(false)),
      "lists.verify-item",
    );
  };
  return (
    <EntityActions
      actions={[
        {
          icon: <Maximize2Icon />,
          label: t("common.open"),
          onClick: openEntry,
        },
        {
          icon: <HistoryIcon />,
          label: t("workspaces.lists.proofAndHistory"),
          onClick: () => openProof(entry.id),
        },
        ...(checked
          ? []
          : [
              {
                icon: <CheckIcon />,
                label: t("workspaces.lists.markChecked"),
                onClick: check,
              },
            ]),
      ]}
      label={entry.name}
    >
      <ListItem className="relative" surface="pressable">
        {purpose === "timeline" ? (
          <span className="hidden w-32 shrink-0 @lg/list:block">
            {entryDate}
          </span>
        ) : (
          <EntryMedia entry={entry} />
        )}
        <ListItemContent>
          {purpose === "timeline" && (
            <span className="@lg/list:hidden">{entryDate}</span>
          )}
          <Button
            className="static min-w-0 justify-start after:absolute after:inset-0"
            onClick={openEntry}
            variant="plain"
          >
            <span className="min-w-0 text-start">
              <ListItemTitle variant="statement">{entry.name}</ListItemTitle>
            </span>
          </Button>
          <EntryDetail
            date={purpose === "timeline" ? null : date}
            entry={entry}
            listData={listData}
            openProof={openProof}
            propertiesData={propertiesData}
            workspaceId={workspaceId}
          />
          {entry.verified && (
            <span className="@lg/list:hidden">
              <CheckedBy layout="line" verified={entry.verified} />
            </span>
          )}
        </ListItemContent>
        <ListItemActions className="relative z-10">
          <span className="flex justify-start text-xs @lg/list:w-36 @lg/list:ps-2">
            {entry.verified ? (
              <span className="hidden @lg/list:block">
                <CheckedBy layout="column" verified={entry.verified} />
              </span>
            ) : (
              <Button
                disabled={checking}
                disabledReason={t("common.saving")}
                onClick={check}
                size="inline"
                variant="plain"
              >
                <span className="text-muted-foreground flex min-h-8 min-w-8 items-center justify-center gap-1.5 text-xs font-normal @lg/list:min-h-0 [&_svg]:size-4">
                  <CircleIcon />
                  <span className="sr-only @lg/list:not-sr-only">
                    {t("workspaces.lists.markChecked")}
                  </span>
                </span>
              </Button>
            )}
          </span>
          <EntityActionsButton />
        </ListItemActions>
      </ListItem>
    </EntityActions>
  );
};

type TimelineDateProps = Pick<EntriesContext, "saveDate"> & {
  date: EntryDate | null;
  entry: ListEntry;
};

/** When an entry happened, set in place; a task shows when it is due. */
const TimelineDate = ({ date, entry, saveDate }: TimelineDateProps) => {
  const t = useTranslations();
  if (!listItemHappens(entry.itemType)) {
    return (
      <span className="text-sm font-medium tabular-nums">{date?.text}</span>
    );
  }
  return (
    <DatePickerPopover
      className="relative z-10"
      day="organization"
      onChange={(day) =>
        detached(saveDate(entry.id, day), "lists.save-entry-date")
      }
      placeholderLabel={t("workspaces.lists.addDate")}
      value={entry.factDetails?.occurredOn ?? null}
      {...(date?.kind === "happened" && { triggerLabel: date.text })}
    />
  );
};

type CheckedByProps = {
  /** Beside the entry, or as a line under it where there is no room. */
  layout: "column" | "line";
  verified: NonNullable<ListEntry["verified"]>;
};

/** Who checked an entry, and the day they did. */
const CheckedBy = ({ layout, verified: { at, by } }: CheckedByProps) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs [&_svg]:size-4 [&_svg]:shrink-0">
      <CircleCheckIcon className="text-success" />
      <span className="sr-only">{t("workspaces.lists.checked")}</span>
      <span
        className={cn(
          "flex min-w-0",
          layout === "column" ? "flex-col" : "flex-wrap gap-x-1.5",
        )}
      >
        <TruncatedText>
          {by.type === "member" ? (
            <bdi>{by.name}</bdi>
          ) : (
            t("avt.history.formerMember")
          )}
        </TruncatedText>
        <span>{format.dateTime(new Date(at), { dateStyle: "medium" })}</span>
      </span>
    </span>
  );
};

/** The document an entry rests on, or the kind of entry where it has none. */
const EntryMedia = ({ entry }: { entry: ListEntry }) => {
  const name = entry.firstSource?.documentName;
  const KindIcon =
    ITEM_TYPE_ICON[isListItemType(entry.itemType) ? entry.itemType : "task"];
  return (
    <ListItemMedia className="hidden @lg/list:grid">
      {name ? (
        <DocumentIcon className="size-4" fileName={name} />
      ) : (
        <KindIcon />
      )}
    </ListItemMedia>
  );
};

type EntryDate = { kind: "due" | "happened"; text: string };

/** When it happened, as precisely as it is known, or when it is due. */
const useEntryDate = (entry: ListEntry): EntryDate | null => {
  const format = useFormatter();
  const factDate = useFactDateText();
  const { factDetails } = entry;
  if (factDetails?.occurredOn && factDetails.occurredOnPrecision) {
    return {
      kind: "happened",
      text: factDate(factDetails.occurredOn, factDetails.occurredOnPrecision),
    };
  }
  return entry.dueDate
    ? {
        kind: "due",
        text: format.dateTime(plainDateEpoch(entry.dueDate), MEDIUM_DATE),
      }
    : null;
};

type EntryDetailProps = Pick<
  EntriesContext,
  "listData" | "openProof" | "propertiesData" | "workspaceId"
> & {
  /** Named here unless the row already leads with it. */
  date: EntryDate | null;
  entry: ListEntry;
};

/** The quiet line under an entry: its proof first, then what else is known. */
const EntryDetail = ({
  date,
  entry,
  listData,
  openProof,
  propertiesData,
  workspaceId,
}: EntryDetailProps) => {
  const t = useTranslations();
  const openSourceDocument = useOpenSourceDocument(workspaceId);
  const propertyName = usePropertyDisplayName();
  const { firstSource } = entry;
  const values = listData.columns.flatMap((column) => {
    const property = propertiesData?.find(({ id }) => id === column.propertyId);
    const content = entry.customFields.find(
      ({ propertyId }) => propertyId === column.propertyId,
    )?.content;
    return property === undefined || content === undefined
      ? []
      : [{ content, id: column.id, name: column.name, property }];
  });
  const facts = [
    date && t(`workspaces.lists.dates.${date.kind}`, { date: date.text }),
    isTaskStatus(entry.status) && entry.status !== "open"
      ? t(`tasks.statusValues.${entry.status}`)
      : null,
    isTaskPriority(entry.priority) && entry.priority !== "none"
      ? t(`tasks.priorityValues.${entry.priority}`)
      : null,
    entry.factDetails?.medium ?? null,
    entry.description,
  ].filter((text): text is string => text !== null && text !== "");
  const wantsProof = entry.itemType === "fact" || entry.itemType === "event";

  return (
    <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
      {firstSource !== null && (
        <Button
          className="relative z-10 min-w-0 justify-start"
          onClick={() =>
            openSourceDocument(
              firstSource.documentId,
              sourceLocatorPage(firstSource.locator),
            )
          }
          size="inline"
          variant="plain"
        >
          <span className="text-muted-foreground min-w-0 text-xs font-normal underline-offset-2 hover:underline">
            <SourceLocatorLine
              documentName={firstSource.documentName}
              locator={firstSource.locator}
            />
          </span>
        </Button>
      )}
      {firstSource === null && facts.length === 0 && wantsProof && (
        <Button
          className="relative z-10 justify-start"
          onClick={() => openProof(entry.id)}
          size="inline"
          variant="plain"
        >
          <span className="text-muted-foreground inline-flex items-center gap-1 text-xs font-normal underline underline-offset-2">
            <PlusIcon className="size-3" />
            {t("workspaces.lists.addDocument")}
          </span>
        </Button>
      )}
      {facts.map((text) => (
        <ListItemDescription key={text}>{text}</ListItemDescription>
      ))}
      {values.map(({ content, id, name, property }) => (
        <span className="flex min-w-0 items-center gap-1.5" key={id}>
          <span>{propertyName({ ...property, name })}</span>
          <FieldValue content={content} property={property} variant="table" />
        </span>
      ))}
    </div>
  );
};
