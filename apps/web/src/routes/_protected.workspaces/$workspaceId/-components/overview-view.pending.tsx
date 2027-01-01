import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import {
  List,
  LIST_ITEM_ROW_CLASS,
  ListGroup,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItemSkeleton,
} from "@stll/ui/list-shell";
import { InlineSkeleton, Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { PendingText, PendingTextBar } from "@/components/pending-text";
import { PersonMentionLabelPending } from "@/components/person-mention-label.pending";
import { ActivityPanelPending } from "@/routes/_protected.workspaces/$workspaceId/-components/activity/activity-panel.pending";

import { ROW_ACTIONS_BUTTON_SIZE } from "./row-actions.logic";

/** The overview's page: its own scroll column, sized to the view's body. */
export const OVERVIEW_VIEW_CLASS =
  "@container/overview flex flex-1 flex-col gap-8 overflow-y-auto px-4 py-6 tabular-nums sm:px-8 sm:py-8";

export const OVERVIEW_GRID_CLASS = "grid min-w-0 grid-cols-1 gap-8";

/** The hours stand beside the work once there is room for both, and the two
 *  sides end on one line: the shorter one's last list fills the difference. */
export const OVERVIEW_GRID_WITH_TIME_CLASS =
  "@4xl/overview:grid-cols-[minmax(0,1fr)_22rem]";

/**
 * What stands beside the lists in two columns stands under them in one. How
 * long they are only the data says, so there it arrives with the page.
 */
const OVERVIEW_UNDER_LISTS_CLASS = "@max-4xl/overview:hidden";

/** The week's total over its days, in the first row of the hours. */
export const OVERVIEW_WEEK_CLASS = "flex flex-1 flex-col gap-5 py-2.5";
export const OVERVIEW_WEEK_DAYS_CLASS = "grid flex-1 grid-cols-7 gap-1.5";
export const OVERVIEW_WEEK_DAY_CLASS = "flex h-full w-full flex-col gap-1.5";
/** The hours fill the height of the work beside them. */
export const OverviewTimeList = ({ children }: { children: ReactNode }) => (
  <List className="flex-1 [&>li:first-child]:flex-1">{children}</List>
);
/** The documents share out the height the hours give them. */
export const OverviewDocumentsList = ({
  children,
}: {
  children: ReactNode;
}) => <List className="flex-1 [&>li]:max-h-20 [&>li]:flex-1">{children}</List>;

/** A document's menu. Its button's room is there before the menu is, and stays
 *  when there is none, so the date beside it keeps its place. */
export const OverviewDocumentActions = ({
  children,
}: {
  children?: ReactNode;
}) => (
  <div className="relative flex shrink-0 items-center gap-2">
    {children ?? (
      <ButtonFace size={ROW_ACTIONS_BUTTON_SIZE} variant="ghost">
        {null}
      </ButtonFace>
    )}
  </div>
);

/** A document's row: its name over who made it, the date and its menu. */
const OverviewDocumentRowPending = () => (
  <li className="flex">
    <div className={LIST_ITEM_ROW_CLASS}>
      <Skeleton className="size-8 shrink-0 rounded-lg" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex h-5 items-center">
          <InlineSkeleton className="h-3.5 w-48 max-w-full" />
        </span>
        <PersonMentionLabelPending />
      </div>
      <PendingTextBar className="w-12" />
      <OverviewDocumentActions />
    </div>
  </li>
);

/** As tall with its `sm` buttons as without them, so its list stays put. */
export const OverviewGroupHeader = ({ children }: { children: ReactNode }) => (
  <ListGroupHeader className="min-h-8 sm:min-h-7">{children}</ListGroupHeader>
);

const WEEK_DAYS = [0, 1, 2, 3, 4, 5, 6] as const;

/** Whose hours the overview shows: the team's to who reviews them. */
export type OverviewTimeKind = "none" | "own" | "team";

/** The people with the most hours; the rest share one line. */
export const OVERVIEW_PEOPLE_SHOWN = 5;

/** The rows a team takes: one more person would take the line that says so. */
const peopleRows = (people: number) =>
  Math.min(people, OVERVIEW_PEOPLE_SHOWN + 1);

type OverviewTimeListPendingProps = {
  kind: Exclude<OverviewTimeKind, "none">;
  /** How many the team is, so the hours take the room they are given here. */
  people?: number | undefined;
};

/** The hours before their data: the week's row, then the team's people. */
export const OverviewTimeListPending = ({
  kind,
  people = 3,
}: OverviewTimeListPendingProps) => (
  <div aria-hidden="true" className="contents">
    <OverviewTimeList>
      <li className="flex">
        <div className={cn(LIST_ITEM_ROW_CLASS, "items-stretch")}>
          <div className={OVERVIEW_WEEK_CLASS}>
            <div>
              <Heading level={3} variant="title">
                <PendingTextBar className="w-12" />
              </Heading>
              <p className="text-muted-foreground text-sm">
                <PendingText id="workspaces.overview.totalThisWeek" />
              </p>
            </div>
            {kind === "team" && (
              <div className={OVERVIEW_WEEK_DAYS_CLASS}>
                {WEEK_DAYS.map((day) => (
                  <span className={OVERVIEW_WEEK_DAY_CLASS} key={day}>
                    <span className="flex min-h-20 flex-1 flex-col items-center justify-end">
                      <span className="bg-muted h-0.5 w-full max-w-6 rounded-sm" />
                    </span>
                    <span className="flex justify-center text-xs">
                      <PendingTextBar className="w-5" />
                    </span>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </li>
      {kind === "team" &&
        Array.from({ length: peopleRows(people) }, (_, index) => (
          <ListItemSkeleton
            description={false}
            index={index}
            key={index}
            trailing="text"
          />
        ))}
    </OverviewTimeList>
  </div>
);

/**
 * The overview before its data, in the page's own layout: the agenda and the
 * documents, the hours beside them for who sees hours, and the activity.
 */
export const OverviewViewPending = ({ time }: { time: OverviewTimeKind }) => (
  <div aria-hidden="true" className={OVERVIEW_VIEW_CLASS}>
    <div
      className={cn(
        OVERVIEW_GRID_CLASS,
        time !== "none" && OVERVIEW_GRID_WITH_TIME_CLASS,
      )}
    >
      <div className="flex min-w-0 flex-col gap-8">
        <ListGroup>
          <OverviewGroupHeaderPending
            title={<PendingText id="workspaces.overview.upcomingTasks" />}
          />
          <List>
            {[0, 1, 2].map((index) => (
              <ListItemSkeleton
                description={false}
                index={index}
                key={index}
                media
                trailing="text"
              />
            ))}
          </List>
        </ListGroup>
        <ListGroup className="flex-1">
          <OverviewGroupHeaderPending
            title={<PendingText id="search.recentDocuments" />}
          />
          <OverviewDocumentsList>
            {[0, 1, 2].map((index) => (
              <OverviewDocumentRowPending key={index} />
            ))}
          </OverviewDocumentsList>
        </ListGroup>
      </div>
      {time !== "none" && (
        <ListGroup className={OVERVIEW_UNDER_LISTS_CLASS}>
          <OverviewGroupHeaderPending
            title={
              <PendingText
                id={
                  time === "team"
                    ? "workspaces.overview.timeAndTeam"
                    : "workspaces.overview.timeThisWeek"
                }
              />
            }
          />
          <OverviewTimeListPending kind={time} />
        </ListGroup>
      )}
    </div>
    <div className={OVERVIEW_UNDER_LISTS_CLASS}>
      <ActivityPanelPending />
    </div>
  </div>
);

const OverviewGroupHeaderPending = ({ title }: { title: ReactNode }) => (
  <OverviewGroupHeader>
    <ListGroupHeading>
      <ListGroupTitle>{title}</ListGroupTitle>
    </ListGroupHeading>
    <FaceLabelPending className="w-14" />
  </OverviewGroupHeader>
);
