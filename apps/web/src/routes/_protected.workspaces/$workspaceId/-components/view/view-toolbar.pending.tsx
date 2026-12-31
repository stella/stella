import type { ComponentType, ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import {
  AlignJustifyIcon,
  CalendarIcon,
  EllipsisIcon,
  FilterIcon,
  ListIcon,
  ListTreeIcon,
  PlayIcon,
  PlusIcon,
  Rows3Icon,
  SearchIcon,
  SlidersHorizontalIcon,
  TableIcon,
  WrapTextIcon,
  XIcon,
} from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";
import {
  ViewToolbarChip,
  ViewToolbarChipFace,
  ViewToolbarChips,
} from "@stll/ui/view-toolbar-shell";
import { SortChipsFace } from "@stll/workspace-ui/sorts-face";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import type { TranslationKey } from "@/i18n/types";
import type { ViewLayout, WorkspaceView } from "@/lib/types";
import type { TableContentMode } from "@/lib/workspaces/table-store";
import {
  groupByChoiceLabelKey,
  KanbanGroupingSettingsFace,
} from "@/routes/_protected.workspaces/$workspaceId/-components/view-grouping-controls.pending";
import { FilterChipsFace } from "@/routes/_protected.workspaces/$workspaceId/-components/view-toolbar-filters.pending";
import { unreachableViewLayout } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-layout-unreachable.logic";

/*
 * The matter view toolbar's faces and the pieces its controls share with
 * them. `ViewToolbar` (./view-toolbar.tsx) builds each trigger from the
 * constants here, and `ViewToolbarFace` draws the same triggers unavailable,
 * so the loading view's row and the loaded one cannot drift.
 */

/** The rule between the toolbar's groups of controls. */
export const ViewToolbarDivider = () => (
  <span
    aria-hidden="true"
    className="bg-border mx-1 hidden h-4 w-px @min-[36rem]/view-chrome:block"
  />
);

/** A label beside the select it names (a calendar's or timeline's dates). */
export const TOOLBAR_FIELD_ROW_CLASS = "flex items-center gap-1 text-xs";

/** "Show by", before the calendar's date select. */
export const CALENDAR_SHOW_BY_LABEL_CLASS = "text-muted-foreground shrink-0";

/** "Start date" and "End date", before the timeline's selects. */
export const TIMELINE_DATE_LABEL_CLASS = "text-muted-foreground";

/** A row of buttons that pick one value (the calendar's mode, the zoom). */
export const TOOLBAR_CHOICE_ROW_CLASS = "flex items-center gap-0.5 text-xs";

/** One button of such a row: raised while it is the chosen value. */
export const toolbarChoiceButton = (chosen: boolean) =>
  ({
    size: "xs",
    variant: chosen ? "secondary" : "ghost",
  }) as const;

export const CALENDAR_MODE_LABEL_KEYS = {
  year: "workspaces.views.calendar.year",
  month: "workspaces.views.calendar.month",
  week: "workspaces.views.calendar.week",
} as const satisfies Record<
  NonNullable<WorkspaceView<"calendar">["layout"]["mode"]>,
  PendingTextKey
>;

export const TIMELINE_ZOOM_LABEL_KEYS = {
  day: "workspaces.views.timeline.day",
  week: "workspaces.views.timeline.week",
  month: "workspaces.views.timeline.month",
  quarter: "workspaces.views.timeline.quarter",
} as const satisfies Record<
  NonNullable<WorkspaceView<"timeline">["layout"]["zoom"]>,
  PendingTextKey
>;

/** The entity's own dates a calendar or timeline can lay items out by. */
export const INTERNAL_DATE_OPTIONS = [
  {
    id: "_created-at",
    labelKey: "workspaces.views.calendar.createdAt",
  },
  {
    id: "_updated-at",
    labelKey: "common.lastUpdated",
  },
] as const satisfies readonly { id: string; labelKey: PendingTextKey }[];

/** A task's own dates, offered first. */
export const TASK_DATE_OPTIONS = [
  { id: "_due-date", labelKey: "tasks.dueDate" },
  { id: "_start-date", labelKey: "workspaces.views.timeline.startDate" },
] as const satisfies readonly { id: string; labelKey: PendingTextKey }[];

/**
 * The words a date choice reads as when it is one of the entity's own dates;
 * `null` for a date property, whose name only the properties know.
 */
export const ownDateLabelKey = (id: string) => {
  const option = [...INTERNAL_DATE_OPTIONS, ...TASK_DATE_OPTIONS].find(
    (candidate) => candidate.id === id,
  );
  return option === undefined ? null : option.labelKey;
};

/** "Add dates" on a calendar: its button and glyph. */
export const ADDITIONAL_DATES_BUTTON = {
  size: "xs",
  variant: "ghost",
} as const;
export const ADDITIONAL_DATES_ICON_CLASS = "me-1 size-3";

/** "Organize files" on a file view: its button and content. */
export const FILE_ORGANIZER_BUTTON = {
  size: "xs",
  variant: "outline",
} as const;

export const FileOrganizerActionContent = ({ label }: { label: ReactNode }) => (
  <>
    <Rows3Icon />
    <span className="hidden sm:inline">{label}</span>
  </>
);

/** How a table lays out its cells' content, in the toggle's order. */
export const TABLE_CONTENT_MODE_OPTIONS = [
  {
    mode: "tight",
    icon: AlignJustifyIcon,
    labelKey: "workspaces.table.tightContent",
  },
  {
    mode: "fit-content",
    icon: WrapTextIcon,
    labelKey: "workspaces.table.wrapContent",
  },
] as const satisfies readonly {
  mode: TableContentMode;
  icon: ComponentType<{ className?: string }>;
  labelKey: TranslationKey;
}[];

/** What a phone held upright shows of a flat table, in the toggle's order. */
export const PHONE_LAYOUT_OPTIONS = [
  { value: "list", icon: ListIcon, labelKey: "workspaces.views.layouts.list" },
  {
    value: "table",
    icon: TableIcon,
    labelKey: "workspaces.views.layouts.table",
  },
] as const satisfies readonly {
  value: string;
  icon: ComponentType<{ className?: string }>;
  labelKey: TranslationKey;
}[];

/** The choice stands only where the list does: see `TablePhoneList`. */
export const PHONE_LAYOUT_ROWS_CLASS =
  "hidden max-md:portrait:pointer-coarse:block";

/** A control named by its glyph and its word. */
export const TOOLBAR_WORD_BUTTON = { size: "xs", variant: "ghost" } as const;

/**
 * Such a control's content. A narrow row keeps the glyph and drops the word,
 * first of what is not used all day.
 */
export const ToolbarWordContent = ({
  from = "narrow",
  icon,
  label,
}: {
  from?: "narrow" | "wide";
  icon: ReactNode;
  label: ReactNode;
}) => (
  <>
    {icon}
    <span
      className={cn(
        "ms-0.5 hidden",
        from === "narrow"
          ? "@min-[36rem]/view-chrome:inline"
          : "@min-[44rem]/view-chrome:inline",
      )}
    >
      {label}
    </span>
  </>
);

/** The table's grouping, named in its chip. */
export const TOOLBAR_GROUP_CHIP_CLASS =
  "inline-flex items-center gap-1.5 ps-2 text-xs font-medium whitespace-nowrap";

/** The table's "…" menu, and its glyph (or the spinner's box). */
export const TABLE_MORE_BUTTON = {
  size: "icon-xs",
  variant: "ghost",
} as const;
export const TABLE_MORE_ICON_CLASS = "size-3.5";

/** A glyph-only trigger, as the table's find and the columns menu draw. */
const IconTriggerFace = ({ children }: { children: ReactNode }) => (
  <ButtonFace size="icon-xs" variant="ghost">
    {children}
  </ButtonFace>
);

/** The words of a date choice, or a bar where they name a property. */
const DateChoiceFace = ({ id }: { id: string }) => {
  const key = ownDateLabelKey(id);
  return key === null ? (
    <FaceLabelPending className="w-16" />
  ) : (
    <PendingText barClassName="w-16" id={key} />
  );
};

const DatePropertySelectFace = ({ id }: { id: string }) => (
  <ViewToolbarChipFace className="min-w-24" showSelectIcon>
    <DateChoiceFace id={id} />
  </ViewToolbarChipFace>
);

// One button per choice, in the label map's order, which is the order the
// control draws its choices in.
const ChoiceRowFace = <T extends string>({
  chosen,
  labelKeys,
}: {
  chosen: T;
  labelKeys: Record<T, PendingTextKey>;
}) => (
  <span className={TOOLBAR_CHOICE_ROW_CLASS}>
    {Object.values<PendingTextKey>(labelKeys).map((labelKey) => {
      const button = toolbarChoiceButton(labelKey === labelKeys[chosen]);
      return (
        <ButtonFace key={labelKey} size={button.size} variant={button.variant}>
          <PendingText barClassName="w-10" id={labelKey} />
        </ButtonFace>
      );
    })}
  </span>
);

/** The words a table's grouping reads as, or a bar for a property. */
const TableGroupChipFace = ({
  groupByPropertyId,
}: {
  groupByPropertyId: string;
}) => {
  const key = groupByChoiceLabelKey(groupByPropertyId);
  return (
    <ViewToolbarChip>
      <span className={TOOLBAR_GROUP_CHIP_CLASS}>
        <ListTreeIcon className="text-muted-foreground size-3.5" />
        <span className="text-muted-foreground font-normal">
          <PendingText barClassName="w-12" id="workspaces.views.groupBy" />
        </span>
        {key === null ? (
          <FaceLabelPending className="w-16" />
        ) : (
          <PendingText barClassName="w-16" id={key} />
        )}
      </span>
      <ButtonFace size="icon-xs" variant="ghost">
        <XIcon />
      </ButtonFace>
    </ViewToolbarChip>
  );
};

/** A control with its word, unavailable. */
const WordFace = ({
  from,
  icon,
  id,
}: {
  from?: "narrow" | "wide";
  icon: ReactNode;
  id: PendingTextKey;
}) => (
  <ButtonFace
    size={TOOLBAR_WORD_BUTTON.size}
    variant={TOOLBAR_WORD_BUTTON.variant}
  >
    <ToolbarWordContent
      {...(from !== undefined && { from })}
      icon={icon}
      label={<PendingText barClassName="w-10" id={id} />}
    />
  </ButtonFace>
);

/** The controls a layout adds after the shared ones, each behind its rule. */
const LayoutControlsFace = ({ layout }: { layout: ViewLayout }) => {
  switch (layout.type) {
    case "kanban":
      return (
        <>
          <ViewToolbarDivider />
          <KanbanGroupingSettingsFace />
        </>
      );
    case "calendar": {
      const additionalDates = layout.additionalDatePropertyIds?.length ?? 0;
      return (
        <>
          <ViewToolbarDivider />
          <span className={TOOLBAR_FIELD_ROW_CLASS}>
            <span className={CALENDAR_SHOW_BY_LABEL_CLASS}>
              <PendingText
                barClassName="w-12"
                id="workspaces.views.calendar.showBy"
              />
            </span>
            <DatePropertySelectFace id={layout.datePropertyId} />
          </span>
          <ButtonFace
            size={ADDITIONAL_DATES_BUTTON.size}
            variant={ADDITIONAL_DATES_BUTTON.variant}
          >
            <CalendarIcon className={ADDITIONAL_DATES_ICON_CLASS} />
            {additionalDates > 0 ? (
              <FaceLabelPending className="w-12" />
            ) : (
              <PendingText
                barClassName="w-12"
                id="workspaces.views.calendar.addDates"
              />
            )}
          </ButtonFace>
          <ChoiceRowFace
            chosen={layout.mode}
            labelKeys={CALENDAR_MODE_LABEL_KEYS}
          />
        </>
      );
    }
    case "timeline":
      return (
        <>
          <ViewToolbarDivider />
          <span className={TOOLBAR_FIELD_ROW_CLASS}>
            <span className={TIMELINE_DATE_LABEL_CLASS}>
              <PendingText
                barClassName="w-14"
                id="workspaces.views.timeline.startDate"
              />
            </span>
            <DatePropertySelectFace id={layout.startDatePropertyId} />
            <span className={TIMELINE_DATE_LABEL_CLASS}>
              <PendingText
                barClassName="w-14"
                id="workspaces.views.timeline.endDate"
              />
            </span>
            <DatePropertySelectFace id={layout.endDatePropertyId} />
          </span>
          <ChoiceRowFace
            chosen={layout.zoom}
            labelKeys={TIMELINE_ZOOM_LABEL_KEYS}
          />
        </>
      );
    case "filesystem":
      return (
        <>
          <ViewToolbarDivider />
          <ButtonFace
            size={FILE_ORGANIZER_BUTTON.size}
            variant={FILE_ORGANIZER_BUTTON.variant}
          >
            <FileOrganizerActionContent
              label={
                <PendingText
                  barClassName="w-20"
                  id="workspaces.importOrganizer.action"
                />
              }
            />
          </ButtonFace>
        </>
      );
    case "table":
      // The playbook runner and "New column" stand at the end for a member
      // with AI under the matter's column limit, which is nearly every member;
      // the toolbar is aligned to its end, so leaving them out would move
      // every control before them when they arrive.
      return (
        <>
          <ViewToolbarDivider />
          <WordFace
            from="wide"
            icon={<PlayIcon />}
            id="workspaces.playbooks.run"
          />
          <ButtonFace
            size={TABLE_MORE_BUTTON.size}
            variant={TABLE_MORE_BUTTON.variant}
          >
            <EllipsisIcon className={TABLE_MORE_ICON_CLASS} />
          </ButtonFace>
          <ButtonFace size="xs" variant="default">
            <PlusIcon className="size-3" />
            <span className="hidden @min-[44rem]/view-chrome:inline">
              <PendingText
                barClassName="w-16"
                id="workspaces.properties.newColumn"
              />
            </span>
          </ButtonFace>
        </>
      );
    case "overview":
    case "avt":
    case "correspondence":
      return null;
    default:
      return unreachableViewLayout(layout);
  }
};

/** The active filters, sorts and grouping of a view, while it loads. */
export const ViewToolbarChipsFace = ({ view }: { view: WorkspaceView }) => {
  const { filters, sorts } = view.layout;
  const groupByPropertyId =
    view.layout.type === "table" ? view.layout.groupByPropertyId : undefined;
  const grouped = groupByPropertyId !== undefined && groupByPropertyId !== "";
  const unknown = (view.unknownFilterCount ?? 0) > 0;
  return unknown || filters.length > 0 || sorts.length > 0 || grouped ? (
    <ViewToolbarChips aria-hidden="true">
      {unknown && (
        <ViewToolbarChip>
          <span className="inline-flex h-7 items-center px-2 text-sm font-medium sm:h-6 sm:text-xs">
            <PendingText
              barClassName="w-24"
              id="workspaces.views.unknownFilter"
            />
          </span>
          <ButtonFace size="icon-xs" variant="ghost">
            <XIcon />
          </ButtonFace>
        </ViewToolbarChip>
      )}
      <FilterChipsFace addFilter="elsewhere" filters={filters} />
      <SortChipsFace addSort="elsewhere" sorts={sorts} />
      {grouped && <TableGroupChipFace groupByPropertyId={groupByPropertyId} />}
    </ViewToolbarChips>
  ) : null;
};

/**
 * The matter view's toolbar before the page has loaded, for the view the
 * cache holds: every control the loaded toolbar always shows for that view,
 * in its order and box, unavailable. What waits on data (a property's name,
 * a filter's summary) is a bar; what only data can decide (the selection's
 * actions, the controls behind the member's access) is left out, after the
 * rest.
 */
export const ViewToolbarFace = ({ view }: { view: WorkspaceView }) => (
  <>
    {view.layout.type === "table" && (
      // The find bar's trigger (table-find-bar.tsx), inside its chip's box.
      <span aria-hidden="true" className="flex items-center">
        <IconTriggerFace>
          <SearchIcon className="size-3.5" />
        </IconTriggerFace>
      </span>
    )}
    <WordFace icon={<FilterIcon />} id="workspaces.views.filter" />
    <WordFace icon={<SlidersHorizontalIcon />} id="workspaces.views.view" />
    <LayoutControlsFace layout={view.layout} />
  </>
);
