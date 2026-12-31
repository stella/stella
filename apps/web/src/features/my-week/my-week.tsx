import { useId, useState } from "react";
import type { ReactNode } from "react";

import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isPanic, panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { TimeSubmitRefusal } from "@stll/api-contract/time-entries";
import { Button } from "@stll/ui/button";
import { FaceLabelPending } from "@stll/ui/control-face";
import { Dialog, DialogPanel, DialogPopup, DialogTitle } from "@stll/ui/dialog";
import { PlusIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { ScrollArea } from "@stll/ui/scroll-area";

import { plainDateEpoch } from "@/components/billing/format-plain-date";
import {
  ManualTimeEntryForm,
  type ManualTimeEntryValues,
} from "@/components/billing/manual-time-entry-form";
import {
  changedTimeEntryValues,
  emptyTimeEntryValues,
} from "@/components/billing/manual-time-entry.logic";
import {
  ENDED_EDIT_KEYS,
  type EndedEdit,
  useReadAgain,
} from "@/components/billing/use-read-again";
import { useTimeEntryDates } from "@/components/billing/use-time-entry-dates";
import { weekOf } from "@/components/billing/work-week.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  MatterCombobox,
  type MatterOption,
} from "@/components/workspaces/matter-combobox";
import { MoveEntryField } from "@/features/my-week/move-entry-field";
import { type MyTimeEntry, MyWeekDay } from "@/features/my-week/my-week-day";
import {
  MY_WEEK_LONG_DAY,
  MyWeekDayShell,
  MyWeekEntriesSkeleton,
} from "@/features/my-week/my-week-day.pending";
import { MyWeekHeader } from "@/features/my-week/my-week-header";
import {
  pendingCountByDay,
  weekTotals,
} from "@/features/my-week/my-week.logic";
import { PendingApprovalsLink } from "@/features/my-week/pending-approvals-link";
import {
  SUBMIT_REFUSAL_KEYS,
  SubmitWeekActions,
} from "@/features/my-week/submit-week";
import {
  type SuggestionTarget,
  useMyWeekActions,
} from "@/features/my-week/use-my-week-actions";
import { WeekStrip } from "@/features/my-week/week-strip";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import { isRecordChanged } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { formatMinutes } from "@/lib/workspaces/format-duration";
import { myTimeEntriesInfiniteOptions } from "@/lib/workspaces/queries/my-time-entries";
import { myTimeSuggestionsOptions } from "@/lib/workspaces/queries/my-time-suggestions";
import { timeEntryOptions } from "@/lib/workspaces/queries/time-entries";
import { isTimeEntryRateRequired } from "@/lib/workspaces/time-entry-rate-error.logic";

type MyWeekProps = {
  organizationId: string;
  userId: string;
  timezoneId: string;
  /** The opened day; its Monday-to-Sunday week is the one shown. */
  date: string;
  onSelectDate: (date: string) => void;
  onToday: () => void;
  /** Starts a timer, beside logging time by hand. */
  startTimer?: ReactNode;
};

type WeekDialog =
  | { type: "closed" }
  | { type: "create"; date: string; matter: MatterOption | null }
  | {
      type: "edit";
      entry: MyTimeEntry;
      /** What the person had changed when the entry was read again. */
      kept?: Partial<ManualTimeEntryValues>;
      /** What someone else has changed since the form first opened. */
      stored?: Partial<ManualTimeEntryValues>;
      /** Where someone else moved the entry while it was moved here. */
      movedTo?: MatterOption | undefined;
      /** Handed in or gone meanwhile: only what was typed is left. */
      ended?: EndedEdit;
      /** Where a draft goes on save; null when the entry cannot move. */
      matter: MatterOption | null;
    }
  | { type: "accept"; target: SuggestionTarget; narrative: string };

const dialogDefaults = (dialog: WeekDialog): ManualTimeEntryValues => {
  switch (dialog.type) {
    case "create":
      return emptyTimeEntryValues(dialog.date);
    case "accept":
      return {
        dateWorked: dialog.target.date,
        durationMinutes: dialog.target.suggestion.durationMinutes,
        narrative: dialog.narrative,
        narrativeLanguage: null,
        billable: dialog.target.suggestion.billableByDefault,
      };
    case "edit":
      return {
        dateWorked: dialog.entry.dateWorked,
        durationMinutes: dialog.entry.durationMinutes,
        narrative: dialog.entry.narrative,
        narrativeLanguage: dialog.entry.narrativeLanguage,
        billable: dialog.entry.billable,
      };
    case "closed":
      return panic("A closed week dialog has no form");
    default:
      dialog satisfies never;
      return panic("Unhandled week dialog state");
  }
};

/** A draft in a matter can move to another; reviewed or internal time stays. */
const movableMatterOf = (entry: MyTimeEntry): MatterOption | null =>
  entry.status === "draft" && entry.workspaceId !== null
    ? {
        id: entry.workspaceId,
        name: entry.workspaceName,
        clientName: null,
        color: null,
      }
    : null;

type EditDialog = Extract<WeekDialog, { type: "edit" }>;

/** The edit of an entry as stored now, with what was typed over it. */
const reopenedEdit = (
  edit: EditDialog,
  current: MyTimeEntry,
  values: ManualTimeEntryValues,
): EditDialog => {
  const movedHere = edit.matter?.id !== edit.entry.workspaceId;
  const movedThere = current.workspaceId !== edit.entry.workspaceId;
  return {
    type: "edit",
    entry: current,
    kept: changedTimeEntryValues(edit.entry, values),
    stored: { ...edit.stored, ...changedTimeEntryValues(edit.entry, current) },
    matter: movedHere ? edit.matter : movableMatterOf(current),
    movedTo:
      movedHere && movedThere
        ? (movableMatterOf(current) ?? undefined)
        : edit.movedTo,
  };
};

/** What the form needs to know about an entry already recorded. */
const editFormProps = (dialog: WeekDialog) =>
  dialog.type === "edit"
    ? {
        recordedDay: dialog.entry,
        moved:
          dialog.matter !== null &&
          dialog.matter.id !== dialog.entry.workspaceId,
        editedValues: dialog.kept,
        storedValues: dialog.stored,
        activityCode: dialog.entry.activityCode,
      }
    : { recordedDay: null, activityCode: null };

/** The matter whose rates price the entry once it is saved. */
const targetMatterId = (dialog: WeekDialog, matterId: string) =>
  dialog.type === "edit" ? (dialog.matter?.id ?? matterId) : matterId;

const dialogMatterId = (dialog: WeekDialog) => {
  switch (dialog.type) {
    case "create":
      return dialog.matter?.id ?? null;
    case "accept":
      return dialog.target.matter.id;
    case "edit":
      return dialog.entry.workspaceId;
    case "closed":
      return null;
    default:
      dialog satisfies never;
      return panic("Unhandled week dialog state");
  }
};

const useWeekData = ({
  organizationId,
  userId,
  timezoneId,
  date,
}: Omit<MyWeekProps, "onSelectDate" | "onToday">) => {
  const week = weekOf(date);
  const range = { startDate: week.start, endDate: week.end };
  const queryClient = useQueryClient();
  const entriesOptions = myTimeEntriesInfiniteOptions(
    organizationId,
    userId,
    range,
  );
  const entriesQuery = useInfiniteQuery(entriesOptions);
  const entriesView = queryView(entriesQuery);
  const suggestionsQuery = useQuery(
    myTimeSuggestionsOptions(organizationId, userId, {
      ...range,
      timezoneId,
    }),
  );
  const suggestionsView = queryView(suggestionsQuery);
  const failed =
    entriesView.type === "error" || suggestionsView.type === "error";
  let feedback = null;
  if (entriesView.type === "error") {
    feedback = <QueryViewFeedback view={entriesView} />;
  } else if (queryViewError(suggestionsView) !== undefined) {
    feedback = <QueryViewFeedback view={suggestionsView} />;
  } else if (
    queryViewError(entriesView) !== undefined &&
    !entriesQuery.isFetchNextPageError
  ) {
    feedback = <QueryViewFeedback view={entriesView} />;
  }
  const suggestionRange =
    suggestionsView.type === "items" ? suggestionsView.items : undefined;
  const pages = entriesView.type === "items" ? entriesView.items.pages : [];
  const ready = entriesView.type === "items" && suggestionRange !== undefined;
  // Every page carries the totals for the whole week; the first is enough.
  const firstPage = pages.at(0);
  const totals =
    firstPage === undefined ? undefined : weekTotals(firstPage.days);
  const entries: (typeof pages)[number]["items"][number][] = [];
  let hasDraft = false;
  for (const page of pages) {
    for (const entry of page.items) {
      if (entry.dateWorked === date) {
        entries.push(entry);
      }
      if (!hasDraft && entry.status === "draft") {
        hasDraft = true;
      }
    }
  }
  const loggedMinutes = totals?.byDay.get(date) ?? 0;
  // The week's entries are paged, and any page may hold the day's entries
  // (running timers count zero minutes), so no day is empty until all load.
  const entriesComplete = !entriesQuery.hasNextPage;
  const suggestionDay = suggestionRange?.days.find((day) => day.date === date);
  const suggestions = suggestionDay === undefined ? [] : suggestionDay.matters;
  // Submission covers the whole week, so drafts on pages not loaded yet count:
  // with a page left, the week may still hold some.
  const canSubmitWeek = entriesQuery.hasNextPage || hasDraft;
  return {
    canSubmitWeek,
    entries,
    entriesComplete,
    entriesQuery,
    failed,
    feedback,
    loggedMinutes,
    pendingByDay:
      suggestionRange === undefined
        ? undefined
        : pendingCountByDay(suggestionRange.days),
    /** The entry as stored now, for a write refused because it changed. */
    readEntry: async (seen: MyTimeEntry) => {
      // The person's own week follows an entry into another matter.
      const { pages: read } = await queryClient.infiniteQuery({
        ...entriesOptions,
        staleTime: 0,
      });
      const listed = read
        .flatMap(({ items }) => items)
        .find((entry) => entry.id === seen.id);
      if (listed !== undefined || seen.workspaceId === null) {
        return listed;
      }
      // It left the week shown here; its matter still knows it.
      const entry = await queryClient.query({
        ...timeEntryOptions(seen.workspaceId, seen.id),
        staleTime: 0,
      });
      return entry === null
        ? undefined
        : {
            ...seen,
            activityCode: entry.activityCode,
            billable: entry.billable,
            dateWorked: entry.dateWorked,
            durationMinutes: entry.durationMinutes,
            narrative: entry.narrative,
            narrativeLanguage: entry.narrativeLanguage,
            status: entry.status,
            timezoneId: entry.timezoneId,
            updatedAt: entry.updatedAt,
          };
    },
    ready,
    suggestions,
    totals,
    week,
  };
};

const TeamTimeReportLink = () => {
  const canReadTime = usePermissions({ timeEntry: ["read"] });
  const t = useTranslations("billing.timeReport");
  return canReadTime ? (
    <Button render={<Link to="/time/report" />} size="sm" variant="link">
      {t("title")}
    </Button>
  ) : null;
};

type LogTimeButtonProps = {
  /** Why time cannot be logged on the day; null when it can. */
  refusal: string | null;
  onClick: () => void;
};

const LogTimeButton = ({ refusal, onClick }: LogTimeButtonProps) => {
  const tCommon = useTranslations("common");
  return (
    <Button
      disabled={refusal !== null}
      disabledReason={refusal}
      onClick={onClick}
      size="sm"
    >
      <PlusIcon />
      {tCommon("logTime")}
    </Button>
  );
};

type LoadMoreEntriesProps = {
  entriesQuery: ReturnType<typeof useWeekData>["entriesQuery"];
};

const LoadMoreEntries = ({ entriesQuery }: LoadMoreEntriesProps) => {
  const t = useTranslations();
  const loadMore = async () => {
    const page = await entriesQuery.fetchNextPage();
    // Loaded entries stay; the failure is said, and the button stays to
    // retry.
    if (page.isFetchNextPageError) {
      notifyUserError(page.error, t("errors.actionFailed"));
    }
  };
  return (
    <div className="flex justify-center pb-4">
      <Button
        disabled={entriesQuery.isFetchingNextPage}
        disabledReason={t("common.loading")}
        onClick={() => detached(loadMore(), "my-week.next-page")}
        size="sm"
        variant="outline"
      >
        {t("common.loadMore")}
      </Button>
    </div>
  );
};

type NewEntryMatterProps = {
  disabled: boolean;
  matter: MatterOption | null;
  onCancel: () => void;
  onChange: (matter: MatterOption | null) => void;
  organizationId: string;
  userId: string;
};

/** Which matter new time goes to; the form below it waits for one. */
const NewEntryMatter = ({
  disabled,
  matter,
  onCancel,
  onChange,
  organizationId,
  userId,
}: NewEntryMatterProps) => {
  const fieldId = useId();
  const t = useTranslations("common");
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={disabled}>
      <Label htmlFor={fieldId}>{t("matter")}</Label>
      <MatterCombobox
        activeOrganizationId={organizationId}
        id={fieldId}
        onChange={onChange}
        userId={userId}
        value={matter}
      />
      {matter === null && (
        <Button className="w-full" onClick={onCancel} variant="ghost">
          {t("cancel")}
        </Button>
      )}
    </fieldset>
  );
};

const DIALOG_TITLE_KEYS = {
  create: "common.logTime",
  // The popup keeps a title while it closes.
  closed: "common.logTime",
  edit: "billing.editEntry",
  accept: "billing.suggestions.title",
} as const satisfies Record<WeekDialog["type"], TranslationKey>;

export const MyWeek = ({
  organizationId,
  userId,
  timezoneId,
  date,
  onSelectDate,
  onToday,
  startTimer,
}: MyWeekProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const {
    canSubmitWeek,
    entries,
    entriesComplete,
    entriesQuery,
    failed,
    feedback,
    loggedMinutes,
    pendingByDay,
    readEntry,
    ready,
    suggestions,
    totals,
    week,
  } = useWeekData({ organizationId, userId, timezoneId, date });
  const canDecide = usePermissions({ timeEntry: ["create"] });
  const canEdit = usePermissions({ timeEntry: ["update"] });
  const canApprove = usePermissions({ timeEntry: ["approve"] });
  const logTimeRefusal = useTimeEntryDates({
    timezoneId,
    recordedDay: null,
  }).refusalOf(date);
  const submitGuard = useSingleFlight();
  const readAgain = useReadAgain();
  const [dialog, setDialog] = useState<WeekDialog>({ type: "closed" });
  // Counts the entries read again under an open form, which starts afresh.
  const [revision, setRevision] = useState(0);
  const actions = useMyWeekActions({
    organizationId,
    timezoneId,
    editedEntryId: dialog.type === "edit" ? dialog.entry.id : null,
  });
  const [refusals, setRefusals] = useState<
    ReadonlyMap<string, TimeSubmitRefusal>
  >(() => new Map());

  /** First day of the week whose submission was started here. */
  const [submittedWeek, setSubmittedWeek] = useState<string | null>(null);

  const matterId = dialogMatterId(dialog);
  const refusalNotes = new Map(
    [...refusals].map(([id, reason]) => [id, t(SUBMIT_REFUSAL_KEYS[reason])]),
  );

  const openCreate = () => setDialog({ type: "create", date, matter: null });

  /** The entry changed under the form: its new values, and what was typed. */
  const reopenEdit = async (
    edit: EditDialog,
    values: ManualTimeEntryValues,
  ) => {
    const again = await readAgain({
      refused: edit.entry.updatedAt,
      read: async () => await readEntry(edit.entry),
      missing: "gone",
    });
    switch (again.type) {
      case "unread":
        return;
      case "ended":
        setDialog({ ...edit, ended: again.reason });
        return;
      case "draft":
        setDialog(reopenedEdit(edit, again.stored, values));
        setRevision((count) => count + 1);
        return;
      default:
        again satisfies never;
        panic("Unhandled answer for a changed entry");
    }
  };

  const submitDialog = async (values: ManualTimeEntryValues) =>
    await submitGuard.run(async () => {
      const saved = await Result.tryPromise({
        try: async () => {
          switch (dialog.type) {
            case "create":
              if (dialog.matter === null) {
                return panic("Creating time requires a matter");
              }
              await actions.createEntry(dialog.matter.id, values);
              break;
            case "accept":
              await actions.accept(dialog.target, values);
              break;
            case "edit":
              await actions.editEntry(dialog.entry, values, dialog.matter?.id);
              break;
            case "closed":
              return panic("A closed week dialog cannot submit");
            default:
              dialog satisfies never;
              return panic("Unhandled week dialog state");
          }
          return undefined;
        },
        catch: (cause: unknown): unknown => cause,
      });
      if (Result.isError(saved)) {
        if (isTimeEntryRateRequired(saved.error)) {
          return Result.err(saved.error);
        }
        if (isPanic(saved.error)) {
          return panic("The week dialog could not submit", saved.error);
        }
        if (dialog.type === "edit" && isRecordChanged(saved.error)) {
          await reopenEdit(dialog, values);
        }
        // Every time write reports its own failure.
        return Result.ok(undefined);
      }
      setDialog({ type: "closed" });
      return Result.ok(undefined);
    });

  const logTime = canDecide && (
    <>
      {startTimer}
      <LogTimeButton onClick={openCreate} refusal={logTimeRefusal} />
    </>
  );

  const loadedDuration =
    loggedMinutes === 0 ? null : formatMinutes(loggedMinutes);
  const dayDuration = ready
    ? loadedDuration
    : !failed && <FaceLabelPending className="w-10" />;

  return (
    <>
      <MyWeekHeader
        actions={
          <>
            {/* Members approve what is assigned to them, so the link follows
                the queue, not the role; it shows nothing while none waits. */}
            <PendingApprovalsLink
              organizationId={organizationId}
              userId={userId}
            />
            {/* A week without a draft offers nothing to submit; one just
                submitted keeps the button, and the focus on it. */}
            {ready && (canSubmitWeek || submittedWeek === week.start) && (
              <SubmitWeekActions
                canApproveOwn={canApprove}
                canSubmit={canSubmitWeek}
                disabledReason={t("timesheets.week.noDraftEntries")}
                onRefusals={setRefusals}
                submit={async (request) => {
                  setSubmittedWeek(week.start);
                  return await actions.submitWeek(request);
                }}
                submitting={actions.submitting}
                week={week}
              />
            )}
          </>
        }
        date={date}
        timezoneId={timezoneId}
        link={<TeamTimeReportLink />}
        onSelectDate={onSelectDate}
        onToday={onToday}
        totals={totals}
      />
      <WeekStrip
        onSelectDate={onSelectDate}
        pendingByDay={pendingByDay}
        selectedDate={date}
        totals={totals}
        week={week}
      />
      <ScrollArea className="min-h-0 flex-1">
        {feedback !== null && (
          <div className="mx-auto flex w-full max-w-4xl flex-col items-start gap-3 p-4">
            {feedback}
          </div>
        )}
        {/* The day's title row is one element while its entries load and
            after, so a press on its action is never lost to a swap. */}
        <MyWeekDayShell
          action={logTime}
          dateLabel={format.dateTime(plainDateEpoch(date), MY_WEEK_LONG_DAY)}
          duration={dayDuration}
        >
          {ready && (
            <MyWeekDay
              busyFingerprints={actions.busyFingerprints}
              canDecide={canDecide}
              canEdit={canEdit}
              notes={refusalNotes}
              entries={entries}
              entriesComplete={entriesComplete}
              logTimeRefusal={logTimeRefusal}
              onAccept={(matter, suggestion, narrative) =>
                detached(
                  actions.fromRow(
                    actions.accept(
                      { matter, date, suggestion },
                      {
                        durationMinutes: suggestion.durationMinutes,
                        narrative,
                        narrativeLanguage: null,
                        billable: suggestion.billableByDefault,
                      },
                    ),
                  ),
                  "my-week.accept-suggestion",
                )
              }
              onDismiss={(matter, suggestion) =>
                detached(
                  actions.fromRow(
                    actions.dismiss({ matter, date, suggestion }),
                  ),
                  "my-week.dismiss-suggestion",
                )
              }
              onEdit={(matter, suggestion, narrative) =>
                setDialog({
                  type: "accept",
                  target: { matter, date, suggestion },
                  narrative,
                })
              }
              onEditEntry={(entry) =>
                setDialog({
                  type: "edit",
                  entry,
                  matter: movableMatterOf(entry),
                })
              }
              suggestions={suggestions}
            />
          )}
          {!ready && !failed && <MyWeekEntriesSkeleton />}
        </MyWeekDayShell>
        {entriesQuery.hasNextPage && (
          <LoadMoreEntries entriesQuery={entriesQuery} />
        )}
      </ScrollArea>
      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setDialog({ type: "closed" });
          }
        }}
        open={dialog.type !== "closed"}
      >
        <DialogPopup className="max-w-lg">
          <DialogPanel className="flex flex-col gap-4">
            <DialogTitle>{t(DIALOG_TITLE_KEYS[dialog.type])}</DialogTitle>
            {dialog.type === "create" && (
              <NewEntryMatter
                disabled={actions.pending || submitGuard.pending}
                matter={dialog.matter}
                onCancel={() => setDialog({ type: "closed" })}
                onChange={(matter) =>
                  setDialog({ type: "create", date: dialog.date, matter })
                }
                organizationId={organizationId}
                userId={userId}
              />
            )}
            {matterId !== null && (
              <ManualTimeEntryForm
                {...editFormProps(dialog)}
                timezoneId={timezoneId}
                dateLocked={dialog.type === "accept"}
                defaultValues={dialogDefaults(dialog)}
                refusal={
                  dialog.type === "edit" && dialog.ended
                    ? t(ENDED_EDIT_KEYS[dialog.ended])
                    : undefined
                }
                key={revision}
                leading={
                  dialog.type === "edit" && dialog.matter !== null ? (
                    <MoveEntryField
                      currentMatterId={matterId}
                      movedTo={dialog.movedTo}
                      onChange={(matter) => setDialog({ ...dialog, matter })}
                      organizationId={organizationId}
                      userId={userId}
                      value={dialog.matter}
                    />
                  ) : undefined
                }
                onCancel={() => setDialog({ type: "closed" })}
                onSubmit={submitDialog}
                pending={actions.pending || submitGuard.pending}
                userId={userId}
                workspaceId={targetMatterId(dialog, matterId)}
              />
            )}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
};
