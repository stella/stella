import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { isPanic, panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { Dialog, DialogPanel, DialogPopup, DialogTitle } from "@stll/ui/dialog";
import { PlusIcon } from "@stll/ui/icons";

import {
  ManualTimeEntryForm,
  type ManualTimeEntryValues,
} from "@/components/billing/manual-time-entry-form";
import {
  changedTimeEntryValues,
  emptyTimeEntryValues,
} from "@/components/billing/manual-time-entry.logic";
import { timeEntryNarrativeExcerpt } from "@/components/billing/time-entry-copy.logic";
import {
  ENDED_EDIT_KEYS,
  type EndedEdit,
  useReadAgain,
} from "@/components/billing/use-read-again";
import type { RecordedDay } from "@/components/billing/use-time-entry-dates";
import { CollectionEmpty } from "@/components/collection-empty";
import { EmptyScreen } from "@/components/empty-screen";
import { TimePreview } from "@/components/empty-screen-scenes";
import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { isRecordChanged, writtenUnlessChanged } from "@/lib/errors/api";
import type { DayReading } from "@/lib/organization/day-reading";
import { queryViewError } from "@/lib/query-view.logic";
import {
  useDeleteTimeEntry,
  useUpdateTimeEntry,
} from "@/lib/workspaces/mutations/time-entries";
import { timeEntryOptions } from "@/lib/workspaces/queries/time-entries";
import type { SeenTimeEntry } from "@/lib/workspaces/time-entries-api";
import { isTimeEntryRateRequired } from "@/lib/workspaces/time-entry-rate-error.logic";
import { TimeSuggestionsLane } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/time-suggestions-lane";

import { BillingMonthSkeleton } from "./billing-page.pending";
import { PersonalMonth } from "./personal-month";
import type {
  PersonalEntry,
  PersonalTimesheetView,
} from "./use-personal-timesheet";
import { useSuggestionDecisions } from "./use-suggestion-decisions";
import type { SuggestionOfDay } from "./use-suggestion-decisions";

type PersonalTimesheetProps = {
  /** Opens the form on a day; null for a member who cannot log time. */
  onLogTime: ((date: string) => void) | null;
  onShowDate: (date: string) => void;
  /** Why time cannot be logged on a day; null when it can. */
  refusalOf: (date: string) => string | null;
  timesheet: PersonalTimesheetView;
  day: DayReading;
  workspaceId: string;
};

type TimesheetDialog =
  | { type: "closed" }
  /** The values the form opened with: a live update must not look edited. */
  | {
      type: "edit";
      seen: SeenTimeEntry;
      opened: ManualTimeEntryValues;
      /** What the person had changed when the entry was read again. */
      kept?: Partial<ManualTimeEntryValues>;
      /** What someone else has changed since the form first opened. */
      stored?: Partial<ManualTimeEntryValues>;
      /** Handed in or gone meanwhile: only what was typed is left. */
      ended?: EndedEdit;
      recorded: RecordedDay;
      /** The zone the form opened in; its day is sent with that. */
      timezoneId: string;
    }
  | { type: "accept"; target: SuggestionOfDay; narrative: string };

type EditedEntry = Pick<
  PersonalEntry,
  | "id"
  | "updatedAt"
  | "dateWorked"
  | "durationMinutes"
  | "narrative"
  | "narrativeLanguage"
  | "billable"
  | "timezoneId"
>;

const editDialogOf = (
  entry: EditedEntry,
  timezoneId: string,
): Extract<TimesheetDialog, { type: "edit" }> => ({
  type: "edit",
  seen: { id: entry.id, updatedAt: entry.updatedAt },
  opened: {
    dateWorked: entry.dateWorked,
    durationMinutes: entry.durationMinutes,
    narrative: entry.narrative,
    narrativeLanguage: entry.narrativeLanguage,
    billable: entry.billable,
  },
  recorded: {
    dateWorked: entry.dateWorked,
    timezoneId: entry.timezoneId,
  },
  timezoneId,
});

/** The zone a dialog keeps while it is open, whatever the clock does. */
const dialogTimezone = (dialog: TimesheetDialog, current: string) => {
  switch (dialog.type) {
    case "edit":
      return dialog.timezoneId;
    case "accept":
      return dialog.target.timezoneId;
    case "closed":
      return current;
    default:
      dialog satisfies never;
      return panic("Unhandled timesheet dialog state");
  }
};

/** The member's own time on the matter in one month, day by day. */
export const PersonalTimesheet = ({
  onLogTime,
  onShowDate,
  refusalOf,
  timesheet,
  day,
  workspaceId,
}: PersonalTimesheetProps) => {
  const { today } = day;
  const t = useTranslations();
  const tBilling = useTranslations("billing");
  const tCommon = useTranslations("common");
  const timezoneId = Temporal.Now.timeZoneId();
  const userId = useAuthenticatedUser().id;
  const [dialog, setDialog] = useState<TimesheetDialog>({ type: "closed" });
  // Counts the entries read again under an open form, which starts afresh.
  const [revision, setRevision] = useState(0);
  const [deleting, setDeleting] = useState<{
    seen: SeenTimeEntry;
    narrative: string;
  } | null>(null);
  const {
    entries: entriesView,
    isCurrent,
    keepSuggestionDay,
    setSuggestionDate,
    suggestionDay,
    suggestions,
  } = timesheet;
  const entries = entriesView.type === "items" ? entriesView.items : [];
  const editingEntry =
    dialog.type === "edit"
      ? entries.find((entry) => entry.id === dialog.seen.id)
      : undefined;

  const queryClient = useQueryClient();
  const submitGuard = useSingleFlight();
  const readAgain = useReadAgain();
  const updateEntry = useUpdateTimeEntry(
    dialog.type === "edit" ? dialog.seen.id : null,
  );
  const deleteEntry = useDeleteTimeEntry();
  const decisions = useSuggestionDecisions(workspaceId);

  /** The entry changed under the form: its new values, and what was typed. */
  const reopenEdit = async (
    edit: Extract<TimesheetDialog, { type: "edit" }>,
    values: ManualTimeEntryValues,
  ) => {
    // By id: the entry may have left the month shown here.
    const again = await readAgain({
      refused: edit.seen.updatedAt,
      read: async () =>
        (await queryClient.query({
          ...timeEntryOptions(workspaceId, edit.seen.id),
          staleTime: 0,
        })) ?? undefined,
      missing: "gone",
    });
    if (again.type === "unread") {
      return;
    }
    if (again.type === "ended") {
      setDialog({ ...edit, ended: again.reason });
      return;
    }
    const reopened = editDialogOf(again.stored, edit.timezoneId);
    setDialog({
      ...reopened,
      kept: changedTimeEntryValues(edit.opened, values),
      stored: {
        ...edit.stored,
        ...changedTimeEntryValues(edit.opened, reopened.opened),
      },
    });
    setRevision((count) => count + 1);
  };

  const write = async (values: ManualTimeEntryValues) => {
    if (dialog.type === "edit") {
      const changed = changedTimeEntryValues(dialog.opened, values);
      if (Object.keys(changed).length > 0) {
        await updateEntry.mutateAsync({
          workspaceId,
          seen: dialog.seen,
          timezoneId: dialog.timezoneId,
          ...changed,
        });
      }
    } else if (dialog.type === "accept") {
      await decisions.accept(dialog.target, values);
    }
  };

  const submit = async (values: ManualTimeEntryValues) => {
    const written = await Result.tryPromise({
      try: async () => await write(values),
      catch: (error) => error,
    });
    if (written.isOk()) {
      setDialog({ type: "closed" });
      return undefined;
    }
    const { error } = written;
    if (isTimeEntryRateRequired(error)) {
      return Result.err(error);
    }
    if (dialog.type === "edit" && isRecordChanged(error)) {
      await reopenEdit(dialog, values);
      return undefined;
    }
    if (isPanic(error)) {
      return panic("The timesheet dialog could not submit", error);
    }
    return undefined;
  };

  const submitOnce = async (values: Parameters<typeof submit>[0]) =>
    await submitGuard.run(async () => await submit(values));

  const confirmDelete = async () => {
    if (deleting === null) {
      return "done" as const;
    }
    // After a change the question was about the old entry: it closes, and the
    // write has said why.
    await writtenUnlessChanged(
      async () =>
        await deleteEntry.mutateAsync({ workspaceId, seen: deleting.seen }),
    );
    return "done" as const;
  };

  const pending = updateEntry.isPending || decisions.isPending;
  const dialogTitle = (() => {
    switch (dialog.type) {
      case "edit":
        return tBilling("editEntry");
      case "accept":
      case "closed":
        return tBilling("suggestions.title");
      default:
        dialog satisfies never;
        return panic("Unhandled timesheet dialog state");
    }
  })();
  const formDefaults = ((): ManualTimeEntryValues => {
    switch (dialog.type) {
      case "edit":
        return dialog.opened;
      case "accept":
        return {
          dateWorked: dialog.target.date,
          durationMinutes: dialog.target.suggestion.durationMinutes,
          narrative: dialog.narrative,
          narrativeLanguage: null,
          billable: dialog.target.suggestion.billableByDefault,
        };
      case "closed":
        return emptyTimeEntryValues(today);
      default:
        dialog satisfies never;
        return panic("Unhandled timesheet dialog state");
    }
  })();

  const suggestionsLane = isCurrent && onLogTime !== null && (
    <TimeSuggestionsLane
      acceptRefusal={refusalOf(suggestionDay.date)}
      busyFingerprints={decisions.busy}
      day={day}
      date={suggestionDay.date}
      onAccept={(suggestion, narrative) => {
        keepSuggestionDay();
        detached(
          decisions
            .accept(
              { suggestion, ...suggestionDay },
              {
                durationMinutes: suggestion.durationMinutes,
                narrative,
                narrativeLanguage: null,
                billable: suggestion.billableByDefault,
              },
            )
            .catch(decisions.reportMissingRate),
          "personal-timesheet.accept-suggestion",
        );
      }}
      onDismiss={(suggestion) => {
        keepSuggestionDay();
        detached(
          decisions
            .dismiss({ suggestion, ...suggestionDay })
            .catch(decisions.reportMissingRate),
          "personal-timesheet.dismiss-suggestion",
        );
      }}
      onEdit={(suggestion, narrative) => {
        keepSuggestionDay();
        setDialog({
          type: "accept",
          target: { suggestion, ...suggestionDay },
          narrative,
        });
      }}
      onSelectDate={setSuggestionDate}
      view={suggestions}
    />
  );

  // An edit that lost its entry stays open, also when that was the only one.
  return (
    <>
      {timesheet.isDeciding && <BillingMonthSkeleton />}
      {timesheet.isUnused && (
        <>
          <CollectionEmpty
            elsewhere={null}
            filters={null}
            layout="page"
            noRecords={
              <EmptyScreen
                description={tBilling("month.timeDescription")}
                disabledReason={refusalOf(today) ?? undefined}
                icon={PlusIcon}
                label={tCommon("logTime")}
                onClick={() => onLogTime?.(today)}
                preview={<TimePreview />}
              />
            }
            search={null}
          />
          {/* Nothing is suggested here; only a failed read has to say so. */}
          {queryViewError(suggestions) !== undefined && suggestionsLane}
          {timesheet.recentFailure !== null && (
            <SettledQueryViewFeedback view={timesheet.recentFailure} />
          )}
        </>
      )}
      {!timesheet.isDeciding && !timesheet.isUnused && (
        <PersonalMonth
          onDelete={({ id, narrative, updatedAt }) =>
            setDeleting({ seen: { id, updatedAt }, narrative })
          }
          onEdit={(entry) => setDialog(editDialogOf(entry, timezoneId))}
          onLogTime={onLogTime}
          onShowDate={onShowDate}
          refusalOf={refusalOf}
          suggestions={suggestionsLane}
          timesheet={timesheet}
        />
      )}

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
            <DialogTitle>{dialogTitle}</DialogTitle>
            <ManualTimeEntryForm
              recordedDay={dialog.type === "edit" ? dialog.recorded : null}
              key={revision}
              timezoneId={dialogTimezone(dialog, timezoneId)}
              dateLocked={dialog.type === "accept"}
              defaultValues={formDefaults}
              editedValues={dialog.type === "edit" ? dialog.kept : undefined}
              storedValues={dialog.type === "edit" ? dialog.stored : undefined}
              refusal={
                dialog.type === "edit" && dialog.ended
                  ? t(ENDED_EDIT_KEYS[dialog.ended])
                  : undefined
              }
              onCancel={() => setDialog({ type: "closed" })}
              onSubmit={submitOnce}
              pending={pending}
              workspaceId={workspaceId}
              userId={editingEntry?.userId ?? userId}
              activityCode={editingEntry?.activityCode ?? null}
            />
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      {deleting !== null && (
        <DestructiveConfirm
          cancelLabel={tCommon("cancel")}
          confirmLabel={tCommon("delete")}
          describeFailure={() => null}
          description={tCommon("deleteConfirmDescription", {
            name: timeEntryNarrativeExcerpt(deleting.narrative),
          })}
          onConfirm={confirmDelete}
          onOpenChange={(open) => {
            if (!open) {
              setDeleting(null);
            }
          }}
          open
          title={tCommon("delete")}
        />
      )}
    </>
  );
};
