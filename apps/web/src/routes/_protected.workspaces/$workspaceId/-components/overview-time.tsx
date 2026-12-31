import { useState } from "react";
import type { ReactNode } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { maxOf } from "@stll/collections";
import type { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { PlusIcon } from "@stll/ui/icons";
import { ListItem, ListItemContent } from "@stll/ui/list";
import {
  ListGroup,
  ListGroupAction,
  ListGroupHeading,
  ListGroupTitle,
} from "@stll/ui/list-shell";
import { UNKNOWN_AUTHOR_LABEL } from "@stll/ui/review-author-avatar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { cn } from "@stll/ui/utils";

import { UserIdentity } from "@/components/user-avatar";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { getDisplayName } from "@/lib/get-display-name";
import type { QueryView } from "@/lib/query-view.logic";
import { DAY_AND_MONTH_FORMAT } from "@/lib/relative-time";

import { OverviewTimeRead } from "./overview-time-read";
import {
  OVERVIEW_PEOPLE_SHOWN,
  OVERVIEW_WEEK_CLASS,
  OVERVIEW_WEEK_DAY_CLASS,
  OVERVIEW_WEEK_DAYS_CLASS,
  OverviewGroupHeader,
  OverviewTimeList,
} from "./overview-view.pending";

const MINUTES_PER_HOUR = 60;

const useHours = () => {
  const format = useFormatter();
  return (minutes: number) =>
    format.number(minutes / MINUTES_PER_HOUR, {
      style: "unit",
      unit: "hour",
      unitDisplay: "short",
      maximumFractionDigits: 1,
    });
};

type DailyMinutes = { dateWorked: string; totalMinutes: number };

const sumMinutes = (entries: readonly DailyMinutes[]) => {
  let sum = 0;
  for (const { totalMinutes } of entries) {
    sum += totalMinutes;
  }
  return sum;
};

type TeamWeek = {
  members: readonly {
    daily: readonly DailyMinutes[];
    email: string;
    image: string | null;
    name: string;
    userId: string;
  }[];
  totalTeamMinutes: number;
};

type TimeGroupProps = {
  children: ReactNode;
  title: ReactNode;
  workspaceId: string;
};

const TimeGroup = ({ children, title, workspaceId }: TimeGroupProps) => {
  const t = useTranslations();
  const canLogTime = usePermissions({ timeEntry: ["create"] });
  return (
    <ListGroup>
      <OverviewGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle>{title}</ListGroupTitle>
        </ListGroupHeading>
        {canLogTime && (
          <ListGroupAction>
            <Button
              render={
                <Link
                  params={{ workspaceId }}
                  to="/workspaces/$workspaceId/timesheets"
                />
              }
              size="sm"
              variant="ghost"
            >
              <PlusIcon />
              {t("common.logTime")}
            </Button>
          </ListGroupAction>
        )}
      </OverviewGroupHeader>
      {children}
    </ListGroup>
  );
};

type WeekTotalProps = {
  children?: ReactNode;
  minutes: number;
};

const WeekTotal = ({ children, minutes }: WeekTotalProps) => {
  const t = useTranslations();
  const hours = useHours();
  return (
    <ListItem>
      <ListItemContent className="self-stretch">
        <div className={OVERVIEW_WEEK_CLASS}>
          <div>
            <Heading level={3} variant="title">
              {hours(minutes)}
            </Heading>
            <p className="text-muted-foreground text-sm">
              {t("workspaces.overview.totalThisWeek")}
            </p>
          </div>
          {children}
        </div>
      </ListItemContent>
    </ListItem>
  );
};

/** How many of the chart colours stay apart side by side; the rest of a larger
 *  team shares one grey. */
const PERSON_COLOR_COUNT = 5;
const personColor = (place: number) =>
  place === -1 ? "var(--muted-foreground)" : `var(--chart-${place + 1})`;

type Person = {
  color: string;
  daily: readonly DailyMinutes[];
  image: string | null;
  minutes: number;
  name: string;
  userId: string;
};

const mostHoursFirst = (
  a: { minutes: number; userId: string },
  b: { minutes: number; userId: string },
) => b.minutes - a.minutes || (a.userId < b.userId ? -1 : 1);

/** The team, most hours first. A colour belongs to the person, not to their
 *  place in the list, so logging an hour does not recolour the week. */
const toPeople = (members: TeamWeek["members"]): Person[] => {
  const people = members
    .map((member) => ({
      daily: member.daily,
      image: member.image,
      minutes: sumMinutes(member.daily),
      name: getDisplayName(member.name, member.email) ?? UNKNOWN_AUTHOR_LABEL,
      userId: member.userId,
    }))
    .toSorted(mostHoursFirst);
  const colored = people
    .slice(0, PERSON_COLOR_COUNT)
    .map(({ userId }) => userId)
    .toSorted();
  return people.map((person) => ({
    ...person,
    color: personColor(colored.indexOf(person.userId)),
  }));
};

type OverviewTeamTimeProps = {
  /** How many the matter's team is, once known. */
  people: number | undefined;
  view: QueryView<TeamWeek, unknown>;
  weekStart: Temporal.PlainDate;
  workspaceId: string;
};

/** The team's week on this matter: its hours, its days, then its people. */
export const OverviewTeamTime = ({
  people,
  view,
  weekStart,
  workspaceId,
}: OverviewTeamTimeProps) => {
  const t = useTranslations();
  return (
    <TimeGroup
      title={t("workspaces.overview.timeAndTeam")}
      workspaceId={workspaceId}
    >
      <OverviewTimeRead kind="team" people={people} view={view}>
        {({ members, totalTeamMinutes }) => (
          <TeamWeekList
            people={toPeople(members)}
            totalMinutes={totalTeamMinutes}
            weekStart={weekStart}
          />
        )}
      </OverviewTimeRead>
    </TimeGroup>
  );
};

type TeamWeekListProps = {
  people: readonly Person[];
  totalMinutes: number;
  weekStart: Temporal.PlainDate;
};

const TeamWeekList = ({
  people,
  totalMinutes,
  weekStart,
}: TeamWeekListProps) => {
  const hours = useHours();
  // Exactly one more person would take the line that says so.
  const shown =
    people.length > OVERVIEW_PEOPLE_SHOWN + 1
      ? people.slice(0, OVERVIEW_PEOPLE_SHOWN)
      : people;
  const t = useTranslations();
  const [pointedAt, setPointedAt] = useState<string | null>(null);
  return (
    <OverviewTimeList>
      <WeekTotal minutes={totalMinutes}>
        <WeekDays people={people} pointedAt={pointedAt} weekStart={weekStart} />
      </WeekTotal>
      {shown.map(({ color, image, minutes, name, userId }) => (
        <ListItem
          key={userId}
          onPointerEnter={() => setPointedAt(minutes > 0 ? userId : null)}
          onPointerLeave={() => setPointedAt(null)}
        >
          <ListItemContent>
            <UserIdentity
              image={image}
              name={name}
              nameClassName="text-sm font-normal"
            />
          </ListItemContent>
          {minutes > 0 && (
            <span className="flex shrink-0 items-center gap-2 text-sm">
              <PersonMark color={color} />
              {hours(minutes)}
            </span>
          )}
        </ListItem>
      ))}
      {shown.length < people.length && (
        <ListItem>
          <ListItemContent>
            <span className="text-muted-foreground text-sm">
              {t("common.otherPeople", {
                count: people.length - shown.length,
              })}
            </span>
          </ListItemContent>
        </ListItem>
      )}
    </OverviewTimeList>
  );
};

const PersonMark = ({ color }: { color: string }) => (
  <span
    aria-hidden="true"
    className="size-2.5 shrink-0 rounded-sm"
    style={{ backgroundColor: color }}
  />
);

type OverviewOwnTimeProps = {
  trend: ReactNode;
  view: QueryView<{ totalMinutes: number }, unknown>;
  workspaceId: string;
};

export const OverviewOwnTime = ({
  trend,
  view,
  workspaceId,
}: OverviewOwnTimeProps) => {
  const t = useTranslations();
  return (
    <TimeGroup
      title={t("workspaces.overview.timeThisWeek")}
      workspaceId={workspaceId}
    >
      <OverviewTimeRead kind="own" view={view}>
        {({ totalMinutes }) => (
          <OverviewTimeList>
            <WeekTotal minutes={totalMinutes}>{trend}</WeekTotal>
          </OverviewTimeList>
        )}
      </OverviewTimeRead>
    </TimeGroup>
  );
};

type WeekDaysProps = {
  people: readonly Person[];
  /** The person whose part stands out while the pointer is on their row. */
  pointedAt: string | null;
  weekStart: Temporal.PlainDate;
};

/** The week's seven days, each as tall as its hours and split by person. */
const WeekDays = ({ people, pointedAt, weekStart }: WeekDaysProps) => {
  const format = useFormatter();
  const hours = useHours();
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = weekStart.add({ days: index });
    const key = date.toString();
    const parts = people
      .map(({ color, daily, name, userId }) => ({
        color,
        minutes: sumMinutes(
          daily.filter(({ dateWorked }) => dateWorked === key),
        ),
        name,
        userId,
      }))
      .filter(({ minutes }) => minutes > 0);
    let minutes = 0;
    for (const part of parts) {
      minutes += part.minutes;
    }
    return {
      epoch: date.toZonedDateTime({ timeZone: "UTC" }).epochMilliseconds,
      key,
      minutes,
      parts,
    };
  });
  const longest = maxOf([...days.map(({ minutes }) => minutes), 1]);
  return (
    <ol className={OVERVIEW_WEEK_DAYS_CLASS}>
      {days.map(({ epoch, key, minutes, parts }) => {
        const bar = (
          <span className={OVERVIEW_WEEK_DAY_CLASS}>
            <span
              aria-hidden="true"
              className="flex min-h-20 flex-1 flex-col items-center justify-end"
            >
              {minutes === 0 ? (
                <span className="bg-muted h-0.5 w-full max-w-6 rounded-sm" />
              ) : (
                <span
                  className="flex w-full max-w-6 flex-col-reverse gap-0.5 overflow-hidden rounded-t-sm"
                  style={{
                    height: `${Math.max(8, (minutes / longest) * 100)}%`,
                  }}
                >
                  {parts.map((part) => (
                    <span
                      className={cn(
                        "min-h-0.5 w-full transition-opacity",
                        pointedAt !== null &&
                          pointedAt !== part.userId &&
                          "opacity-20",
                      )}
                      key={part.userId}
                      style={{
                        backgroundColor: part.color,
                        flexGrow: part.minutes,
                      }}
                    />
                  ))}
                </span>
              )}
            </span>
            <span className="text-muted-foreground text-center text-xs font-normal">
              {format.dateTime(epoch, { timeZone: "UTC", weekday: "short" })}
            </span>
          </span>
        );
        if (minutes === 0) {
          return <li key={key}>{bar}</li>;
        }
        return (
          <li key={key}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button className="flex size-full" variant="plain">
                    {bar}
                    <span className="sr-only">{hours(minutes)}</span>
                  </Button>
                }
              />
              <TooltipPopup>
                <span className="flex min-w-40 flex-col gap-1.5 py-1">
                  <span className="flex justify-between gap-6 font-medium">
                    <span>
                      {format.dateTime(epoch, {
                        ...DAY_AND_MONTH_FORMAT,
                        timeZone: "UTC",
                      })}
                    </span>
                    <span>{hours(minutes)}</span>
                  </span>
                  {parts.map((part) => (
                    <span className="flex items-center gap-2" key={part.userId}>
                      <PersonMark color={part.color} />
                      <span className="min-w-0 flex-1">{part.name}</span>
                      <span>{hours(part.minutes)}</span>
                    </span>
                  ))}
                </span>
              </TooltipPopup>
            </Tooltip>
          </li>
        );
      })}
    </ol>
  );
};
