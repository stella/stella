import { useRef, useState } from "react";
import type { UIEvent } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { isTaskStatus } from "@stll/api-contract";
import { CALENDAR_TASK_DATE } from "@stll/api-contract/entity-views";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import { CalendarIcon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { TASK_STATUS_DOT_COLORS } from "@/components/workspaces/tasks/task-detail-constants";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { getFirstWeekday, getWeekendDays } from "@/i18n/week";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import type { WebApiRoutes } from "@/lib/api";
import { normalizeOptionalArray } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { appToday } from "@/lib/local-iso-date";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { captureInvalidTaskOption } from "@/lib/task-option-telemetry";
import type { EntityKind, WorkspaceView } from "@/lib/types";
import { resourceMutation } from "@/lib/workspace-realtime";
import { useUpsertField } from "@/lib/workspaces/mutations/entities";
import {
  calendarTasksKeys,
  calendarTasksOptions,
} from "@/lib/workspaces/queries/calendar-tasks";
import {
  CALENDAR_MONTH_LABEL_ROW_CLASS,
  CALENDAR_MONTH_SCROLL_CLASS,
  CALENDAR_MONTH_WEEK_CLASS,
  CALENDAR_VIEW_CLASS,
  CALENDAR_WEEK_ROW_CLASS,
} from "@/routes/_protected.workspaces/$workspaceId/-components/calendar/calendar-view.pending";
import { ViewSetupPrompt } from "@/routes/_protected.workspaces/$workspaceId/-components/view-setup-prompt";

import { CalendarDayCell } from "./calendar-day-cell";
import { CalendarHeader } from "./calendar-header";
import {
  addUTCMonths,
  getCenteredMonthWindowStart,
  getMonthAnchors,
  getMonthWeekRows,
  getMonthWindowStartContaining,
  getUTCMonthKey,
  MONTH_WINDOW_SHIFT,
  startOfUTCMonth,
} from "./calendar-scroll.logic";
import type { MonthAnchor } from "./calendar-scroll.logic";
import {
  formatMonthYearLabel,
  getWeekdayLabels,
  getWeekDays,
  isInternalDateProperty,
  isTaskDateProperty,
} from "./calendar-utils";
import {
  getCalendarQueryRange,
  groupCalendarTasksByDate,
  toDayStartDateTime,
} from "./calendar-view.logic";
import { CalendarWeekHeader } from "./calendar-week-header";
import type { YearDot } from "./calendar-year-grid";
import { CalendarYearGrid } from "./calendar-year-grid";

type CalendarViewProps = {
  view: WorkspaceView<"calendar">;
  workspaceId: string;
};

type HandleDropParams = {
  date: string;
  entityId: string;
  kind: string;
};

export const useCalendarCreateTask = ({
  workspaceId,
  datePropertyId,
}: {
  workspaceId: string;
  datePropertyId: string | undefined;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const createTask = useIdempotentMutation({
    mutationFn: resourceMutation({
      mutation: "createTask",
      queryClient,
      mutationFn: async (
        {
          workspaceId: mutationWorkspaceId,
          body,
        }: {
          workspaceId: string;
          body: WebApiRoutes["tasks"][":workspaceId"]["put"]["body"];
        },
        request: IdempotentRequest,
      ) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: mutationWorkspaceId })
            .put(body, request),
        ),
    }),
  });
  const upsertField = useUpsertField();
  const isEditable =
    !!datePropertyId && !isInternalDateProperty(datePropertyId);
  const invalidateCalendarTasks = async () => {
    await queryClient.invalidateQueries({
      queryKey: calendarTasksKeys.all(workspaceId),
    });
  };
  return async (date: string, kind: EntityKind) => {
    if (!isEditable || kind !== "task") {
      return;
    }

    // Use the dedicated tasks endpoint so status/priority
    // are set correctly (the generic createEntities handler
    // does not set task defaults).
    const dueDate =
      datePropertyId === CALENDAR_TASK_DATE.DUE ? date : undefined;
    const startAt =
      datePropertyId === CALENDAR_TASK_DATE.START
        ? toDayStartDateTime(date)
        : undefined;
    const created = await Result.tryPromise(
      async () =>
        await createTask.mutateAsync({
          workspaceId,
          body: {
            name: "",
            ...(dueDate && { dueDate }),
            ...(startAt && { allDay: true, startAt }),
          },
        }),
    );
    if (Result.isError(created)) {
      notifyUserError(created.error, t("errors.actionFailed"));
      return;
    }
    const entityId = created.value.entityId;

    // Set custom date property if not using built-in due date
    if (!isTaskDateProperty(datePropertyId)) {
      upsertField.mutate(
        {
          workspaceId,
          propertyId: datePropertyId,
          expectedFieldId: "empty",
          entityId,
          content: {
            type: "date",
            version: 1,
            value: date,
          },
        },
        {
          onSuccess: () => {
            detached(
              invalidateCalendarTasks(),
              "calendar-view.invalidate-calendar-tasks",
            );
          },
        },
      );
    } else {
      await invalidateCalendarTasks();
    }

    useInspectorTabsStore
      .getState()
      .openTask({ taskId: entityId, workspaceId, isNew: true });
  };
};

export const CalendarView = ({ view, workspaceId }: CalendarViewProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const firstWeekday = getFirstWeekday(locale);
  const weekend = getWeekendDays(locale);
  const queryClient = useQueryClient();
  const weekdayLabels = getWeekdayLabels(locale);
  const { filters, sorts } = view.layout;
  const { datePropertyId, endDatePropertyId, additionalDatePropertyIds, mode } =
    view.layout;
  const upsertField = useUpsertField();
  const invalidateCalendarTasks = async () => {
    await queryClient.invalidateQueries({
      queryKey: calendarTasksKeys.all(workspaceId),
    });
  };

  const isEditable =
    !!datePropertyId && !isInternalDateProperty(datePropertyId);

  const handleCreate = useCalendarCreateTask({ workspaceId, datePropertyId });

  // Current viewport date (month/week navigation state)
  const [viewDate, setViewDate] = useState(appToday);
  // The window of months the month mode renders. Switching modes starts it
  // over around the month in view, which may have moved in another mode;
  // within month mode only anchored shifts and jumps move it.
  const [monthWindowStart, setMonthWindowStart] = useKeyedState(mode, () =>
    getCenteredMonthWindowStart(startOfUTCMonth(viewDate)),
  );
  const monthScrollRef = useRef<HTMLDivElement>(null);
  const monthAnchorRefs = useRef<Map<string, HTMLElement> | null>(null);
  monthAnchorRefs.current ??= new Map();
  const getCurrentViewDate = useLatestCallback(() => viewDate);
  const pendingScrollMonthKey = useRef<string | null>(null);
  const pendingScrollAdjustment = useRef<{
    key: string;
    top: number;
  } | null>(null);
  const isShiftingMonthWindow = useRef(false);

  const year = viewDate.year;
  const month = viewDate.month - 1;
  const monthWeeks = getMonthWeekRows(locale, monthWindowStart, appToday());
  const monthAnchors = getMonthAnchors(locale, monthWindowStart);

  const days = (() => {
    if (mode === "month") {
      return monthWeeks.flatMap((week) => week.days);
    }
    if (mode === "week") {
      return getWeekDays(viewDate, firstWeekday, weekend, appToday());
    }
    return [];
  })();

  // All date property IDs to show on the calendar
  const allDatePropertyIds = new Set([datePropertyId]);
  if (additionalDatePropertyIds) {
    for (const id of additionalDatePropertyIds) {
      allDatePropertyIds.add(id);
    }
  }
  const visibleDatePropertyIds = [...allDatePropertyIds];

  const queryRange = (() => {
    if (mode === "year") {
      return getCalendarQueryRange({
        type: "year",
        year,
      });
    }
    if (mode === "month") {
      return getCalendarQueryRange({
        type: "month",
        year,
        month,
        firstWeekday,
        weekend,
      });
    }
    return getCalendarQueryRange({
      type: "week",
      viewDate,
      firstWeekday,
      weekend,
    });
  })();

  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const calendarTasksQuery = useQuery({
    ...calendarTasksOptions(
      {
        workspaceId,
        filters,
        sorts,
        dateFrom: queryRange.dateFrom,
        dateTo: queryRange.dateTo,
        datePropertyIds: visibleDatePropertyIds,
        endDatePropertyId,
      },
      organizationId,
    ),
  });
  const calendarTasksView = queryView(calendarTasksQuery);
  const calendarTasks =
    calendarTasksView.type === "items" ? calendarTasksView.items : [];

  const hasInvalidYearTaskStatus =
    mode === "year" && calendarTasks.some((task) => !isTaskStatus(task.status));

  useExternalSyncEffect(() => {
    if (hasInvalidYearTaskStatus) {
      captureInvalidTaskOption("status");
    }
  }, [hasInvalidYearTaskStatus]);

  // Group tasks by date across all configured date properties
  const entitiesByDate = groupCalendarTasksByDate({
    tasks: calendarTasks,
    datePropertyIds: visibleDatePropertyIds,
    datePropertyId,
    endDatePropertyId,
  });
  const entriesForDate = (date: string) => {
    const entries = entitiesByDate.get(date);
    return normalizeOptionalArray(entries);
  };

  const navigatePrev = () => {
    if (mode === "month") {
      scrollToMonth(addUTCMonths(viewDate, -1));
      return;
    }

    setViewDate((d) => {
      if (mode === "year") {
        return d.subtract({ years: 1 });
      }
      return d.subtract({ days: 7 });
    });
  };

  const navigateNext = () => {
    if (mode === "month") {
      scrollToMonth(addUTCMonths(viewDate, 1));
      return;
    }

    setViewDate((d) => {
      if (mode === "year") {
        return d.add({ years: 1 });
      }
      return d.add({ days: 7 });
    });
  };

  const navigateToday = () => {
    const today = appToday();
    if (mode === "month") {
      scrollToMonth(today);
      return;
    }

    setViewDate(today);
  };

  const getVisibleMonthAnchor = () => {
    const container = monthScrollRef.current;
    if (!container) {
      return null;
    }

    const markerY = container.getBoundingClientRect().top + 48;
    let visible: { key: string; anchor: MonthAnchor; top: number } | null =
      null;

    for (const anchor of monthAnchors) {
      const element = monthAnchorRefs.current?.get(anchor.key);
      if (!element) {
        continue;
      }

      const top = element.getBoundingClientRect().top;
      if (top > markerY) {
        return visible ?? { key: anchor.key, anchor, top };
      }

      visible = { key: anchor.key, anchor, top };
    }

    return visible;
  };

  const updateVisibleMonth = () => {
    const anchor = getVisibleMonthAnchor();
    if (!anchor) {
      return;
    }

    if (anchor.anchor.year === year && anchor.anchor.month === month) {
      return;
    }

    setViewDate(
      Temporal.PlainDate.from({
        year: anchor.anchor.year,
        month: anchor.anchor.month + 1,
        day: 1,
      }),
    );
  };

  const shiftMonthWindow = (amount: number) => {
    if (isShiftingMonthWindow.current) {
      return;
    }

    const anchor = getVisibleMonthAnchor();
    if (anchor) {
      pendingScrollAdjustment.current = {
        key: anchor.key,
        top: anchor.top,
      };
    }

    isShiftingMonthWindow.current = true;
    setMonthWindowStart((start) => addUTCMonths(start, amount));
  };

  const handleMonthScroll = (event: UIEvent<HTMLDivElement>) => {
    updateVisibleMonth();

    const { clientHeight, scrollHeight, scrollTop } = event.currentTarget;
    if (scrollTop < clientHeight) {
      shiftMonthWindow(-MONTH_WINDOW_SHIFT);
      return;
    }

    if (scrollHeight - scrollTop - clientHeight < clientHeight) {
      shiftMonthWindow(MONTH_WINDOW_SHIFT);
    }
  };

  const scrollToMonth = (date: Temporal.PlainDate) => {
    const target = startOfUTCMonth(date);
    const targetKey = getUTCMonthKey(target);
    pendingScrollMonthKey.current = targetKey;
    setViewDate(target);

    setMonthWindowStart((start) =>
      getMonthWindowStartContaining(start, target),
    );

    const element = monthAnchorRefs.current?.get(targetKey);
    if (element) {
      element.scrollIntoView({ block: "start" });
      pendingScrollMonthKey.current = null;
    }
  };

  // A switch into month mode scrolls to the month in view; it primes the
  // target here, in the layout phase, for the sibling scroll effect below.
  useLayoutSyncEffect(() => {
    if (mode !== "month") {
      return;
    }

    pendingScrollMonthKey.current = getUTCMonthKey(
      startOfUTCMonth(getCurrentViewDate()),
    );
  }, [mode, getCurrentViewDate]);

  useLayoutSyncEffect(() => {
    const container = monthScrollRef.current;
    if (!container) {
      return;
    }

    const adjustment = pendingScrollAdjustment.current;
    if (adjustment) {
      const element = monthAnchorRefs.current?.get(adjustment.key);
      if (element) {
        container.scrollTop +=
          element.getBoundingClientRect().top - adjustment.top;
      }
      pendingScrollAdjustment.current = null;
      isShiftingMonthWindow.current = false;
    }

    const scrollKey = pendingScrollMonthKey.current;
    if (!scrollKey) {
      return;
    }

    const element = monthAnchorRefs.current?.get(scrollKey);
    if (!element) {
      return;
    }

    element.scrollIntoView({ block: "start" });
    pendingScrollMonthKey.current = null;
  }, [mode, monthWindowStart, viewDate]);

  const handleDrop = ({ date, entityId, kind }: HandleDropParams) => {
    if (!isEditable) {
      return;
    }
    const opened = calendarTasks.find((item) => item.taskId === entityId);
    if (!opened) {
      notifyUserProblem("expected", t("errors.apiCodes.versionConflict"));
      return;
    }
    if (datePropertyId === CALENDAR_TASK_DATE.DUE && kind === "task") {
      detached(
        (async () => {
          const requested = await Result.tryPromise(async () =>
            unwrapApiResponse(
              await api
                .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
                .patch({
                  taskId: toSafeId<"entity">(entityId),
                  expectedUpdatedAt: opened.updatedAt ?? opened.createdAt,
                  dueDate: date,
                }),
            ),
          );
          if (Result.isError(requested)) {
            getAnalytics().captureError(requested.error, {
              fingerprintKey: "CalendarView.handleDrop:failure",
              scope: {
                type: "handler",
                handlerId: "CalendarView.handleDrop:failure",
              },
            });
            notifyUserError(requested.error, t("errors.actionFailed"));
          }
          detached(
            invalidateCalendarTasks(),
            "calendar-view.invalidate-calendar-tasks",
          );
        })(),
        "calendar-view.patch",
      );
    } else if (datePropertyId === CALENDAR_TASK_DATE.START && kind === "task") {
      detached(
        (async () => {
          const requested = await Result.tryPromise(async () =>
            unwrapApiResponse(
              await api
                .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
                .patch({
                  taskId: toSafeId<"entity">(entityId),
                  expectedUpdatedAt: opened.updatedAt ?? opened.createdAt,
                  allDay: true,
                  startAt: toDayStartDateTime(date),
                }),
            ),
          );
          if (Result.isError(requested)) {
            getAnalytics().captureError(requested.error, {
              fingerprintKey: "CalendarView.handleDrop:failure-2",
              scope: {
                type: "handler",
                handlerId: "CalendarView.handleDrop:failure-2",
              },
            });
            notifyUserError(requested.error, t("errors.actionFailed"));
          }
          detached(
            invalidateCalendarTasks(),
            "calendar-view.invalidate-calendar-tasks",
          );
        })(),
        "calendar-view.patch",
      );
    } else if (isTaskDateProperty(datePropertyId)) {
      // Future-proofing for any new built-in task date pseudo-property.
      if (kind !== "task") {
        stellaToast.add({
          title: t("workspaces.views.calendar.dueDateTaskOnly"),
          type: "neutral",
        });
      } else {
        stellaToast.add({
          title: t("workspaces.views.calendar.noDates"),
          type: "neutral",
        });
      }
    } else {
      upsertField.mutate(
        {
          workspaceId,
          propertyId: datePropertyId,
          expectedFieldId:
            opened.fields.find((field) => field.propertyId === datePropertyId)
              ?.id ?? "empty",
          entityId,
          content: {
            type: "date",
            version: 1,
            value: date,
          },
        },
        {
          onSuccess: () => {
            detached(
              invalidateCalendarTasks(),
              "calendar-view.invalidate-calendar-tasks",
            );
          },
        },
      );
    }
  };

  // Build dots for year view
  const yearDots: YearDot[] = [];
  if (mode === "year") {
    for (const [date, entries] of entitiesByDate) {
      for (const { entity } of entries) {
        yearDots.push({
          date,
          color: isTaskStatus(entity.status)
            ? TASK_STATUS_DOT_COLORS[entity.status]
            : TASK_STATUS_DOT_COLORS.open,
        });
      }
    }
  }

  if (!datePropertyId) {
    return (
      <ViewSetupPrompt
        hint={t("workspaces.views.calendar.noDates")}
        icon={CalendarIcon}
        message={t("workspaces.views.calendar.showBy")}
      />
    );
  }

  // While the period's entries load, the calendar is already the calendar:
  // its header, weekdays and days stand, and the entries land in their days.
  if (calendarTasksView.type === "error") {
    return <QueryViewFeedback view={calendarTasksView} />;
  }

  const monthLabel = formatMonthYearLabel(locale, year, month);

  const headerLabel = (() => {
    if (mode === "year") {
      return String(year);
    }
    if (mode === "week") {
      const first = days.at(0);
      const last = days.at(-1);
      if (!first || !last) {
        return panic("Week view has no days to label");
      }
      return `${first.date} – ${last.date}`;
    }
    return monthLabel;
  })();

  return (
    <div
      aria-busy={calendarTasksView.type === "pending"}
      className={CALENDAR_VIEW_CLASS}
    >
      <SettledQueryViewFeedback view={calendarTasksView} />
      <CalendarHeader
        headerLabel={headerLabel}
        month={month}
        onNavigateNext={navigateNext}
        onNavigatePrev={navigatePrev}
        onNavigateToday={navigateToday}
        onSetViewDate={(date) => {
          if (mode === "month") {
            scrollToMonth(date);
            return;
          }

          setViewDate(date);
        }}
        year={year}
      />

      {(() => {
        if (mode === "year") {
          return (
            <CalendarYearGrid
              dots={yearDots}
              onMonthClick={(m) => {
                setViewDate(
                  Temporal.PlainDate.from({ year, month: m + 1, day: 1 }),
                );
                // Year grid doesn't set mode; the mode is controlled
                // by the view layout. Clicking a month navigates but
                // stays in year view.
              }}
              year={year}
            />
          );
        }
        if (mode === "month") {
          return (
            <>
              <CalendarWeekHeader
                firstWeekday={firstWeekday}
                weekdayLabels={weekdayLabels}
                weekend={weekend}
              />

              <div
                className={CALENDAR_MONTH_SCROLL_CLASS}
                onScroll={handleMonthScroll}
                ref={monthScrollRef}
              >
                <div className={CALENDAR_MONTH_LABEL_ROW_CLASS}>
                  <Button
                    onClick={() => scrollToMonth(viewDate)}
                    size="inline"
                    variant="muted"
                  >
                    <span className="text-xs font-medium">{monthLabel}</span>
                  </Button>
                </div>

                {monthWeeks.map((week) => (
                  <div className="contents" key={week.key}>
                    {week.anchors.map((anchor) => (
                      <div
                        className="bg-background/70 grid h-6 scroll-mt-7 grid-cols-7 border-b"
                        key={anchor.key}
                        ref={(element) => {
                          if (element) {
                            monthAnchorRefs.current?.set(anchor.key, element);
                            return;
                          }
                          monthAnchorRefs.current?.delete(anchor.key);
                        }}
                      >
                        <div
                          className="border-s-foreground/35 text-muted-foreground after:bg-foreground/35 relative flex items-center border-s-2 px-2 text-xs font-medium after:absolute after:-start-0.5 after:-bottom-px after:h-px after:w-0.5"
                          style={{
                            gridColumn: `${anchor.column + 1} / 8`,
                          }}
                        >
                          {anchor.label}
                        </div>
                      </div>
                    ))}
                    <div className={CALENDAR_MONTH_WEEK_CLASS}>
                      {week.days.map((day) => (
                        <CalendarDayCell
                          day={day}
                          entries={entriesForDate(day.date)}
                          isEditable={isEditable}
                          key={day.date}
                          mode="month"
                          onCreate={(kind) => {
                            detached(
                              handleCreate(day.date, kind),
                              "calendar-view.create-entry-month",
                            );
                          }}
                          onDrop={(entityId, kind) =>
                            handleDrop({ date: day.date, entityId, kind })
                          }
                          workspaceId={workspaceId}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </>
          );
        }
        return (
          <>
            <CalendarWeekHeader
              firstWeekday={firstWeekday}
              weekdayLabels={weekdayLabels}
              weekend={weekend}
            />

            <div className={CALENDAR_WEEK_ROW_CLASS}>
              {days.map((day) => (
                <CalendarDayCell
                  day={day}
                  entries={entriesForDate(day.date)}
                  isEditable={isEditable}
                  key={day.date}
                  mode={mode}
                  onCreate={(kind) => {
                    detached(
                      handleCreate(day.date, kind),
                      "calendar-view.create-entry-week",
                    );
                  }}
                  onDrop={(entityId, kind) =>
                    handleDrop({ date: day.date, entityId, kind })
                  }
                  workspaceId={workspaceId}
                />
              ))}
            </div>
          </>
        );
      })()}
    </div>
  );
};
