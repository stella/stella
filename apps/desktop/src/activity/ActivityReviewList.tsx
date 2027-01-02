import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { panic } from "better-result";
import { useFormatter, useLocale, useTranslations } from "use-intl";

import { DESKTOP_TIME_ENTRY_NARRATIVE_MAX_LENGTH } from "@stll/api-contract/desktop-time-entries";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { Heading } from "@stll/ui/heading";
import {
  AppWindowIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FileTextIcon,
  GlobeIcon,
  PlusIcon,
  ShieldAlertIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";
import { ListItemStatus } from "@stll/ui/list";
import {
  Popover,
  PopoverDescription,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "@stll/ui/popover";
import { ItemRow, RowsEmpty, RowsPanel, RowsSection } from "@stll/ui/rows";
import type { RowAction, RowMedia } from "@stll/ui/rows";
import { SearchField } from "@stll/ui/search-field";
import { Skeleton } from "@stll/ui/skeleton";
import { Textarea } from "@stll/ui/textarea";
import { TimeField, TimeFieldGroup } from "@stll/ui/time-field";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";

import {
  combinedSuggestion,
  manualDefaultRange,
  manualSuggestion,
  wallClockTime,
  withMovedEdge,
} from "./activity-calendar-logic";
import type { ActivitySuggestion, RangeEdge } from "./activity-calendar-logic";
import { calendarDate, MINUTE_MS, shiftDate } from "./activity-logic";
import { NEWER_DAY_KEYS } from "./activity-newer-day";
import { outageRanges, STOP_REASON_KEYS } from "./activity-outages";
import { useActivityTime } from "./activity-time";
import type { ActivityDaySnapshot } from "./activity-types";
import type { ActivityWindowView } from "./activity-view";
import {
  MatterLearningNotice,
  SubmissionFeedback,
} from "./ActivityDayCalendar";
import type { ActivityDaySession } from "./ActivityDayCalendar";
import { ActivitySentFacts, useStoredFact } from "./ActivityDisclosure";
import { ActivityRecordingControl } from "./ActivityRecordingControl";
import {
  billingBlockedReason,
  DraftAssistStrip,
  entryWorkedMinutes,
  MatchReasonNote,
  RecordedElsewhereNote,
  refusesMatter,
} from "./ActivitySuggestionCard";
import { dayLine, entriesInDayOrder } from "./day-review-logic";
import type {
  DayEntriesRead,
  DayLine,
  DayLineTimesheet,
  WorkSessionKind,
} from "./day-review-logic";
import { MatterPicker } from "./MatterPicker";
import {
  useBilledLabel,
  useDurationLabel,
  useMinutesLabel,
} from "./use-duration-label";
import { WorkedMinutesField } from "./WorkedMinutesField";

/** Rows past this many offer a search over them. */
const SEARCH_FROM_ROWS = 7;

/** The day's line from its review: one reading for the header and the
 * review's empty state, so the two always agree. */
export const reviewDayLine = (
  session: ActivityDaySession,
  snapshot: ActivityDaySnapshot,
): DayLine =>
  dayLine({
    segments: session.review.day.segments,
    skippedMs: session.review.skippedItems.reduce(
      (total, { durationMs }) => total + durationMs,
      0,
    ),
    outages:
      snapshot.outages.status === "read"
        ? outageRanges(snapshot.outages)
        : null,
    dayEntries: session.elsewhere.dayEntries,
  });

/** The recorded day as one bar: what is entered, what is left, and what was
 * skipped. The figures beside it say the same, so it stays decorative. */
const DayBar = ({ line }: { line: DayLine }) => {
  if (line.recordedMs === 0) {
    return null;
  }
  const share = (durationMs: number) =>
    `${String((durationMs / line.recordedMs) * 100)}%`;
  return (
    <div
      aria-hidden="true"
      className="bg-muted flex h-1.5 gap-px overflow-hidden rounded-full"
      data-activity-day-bar=""
    >
      <span
        className="bg-foreground"
        style={{ width: share(line.recordedMs - line.unassignedMs) }}
      />
      <span
        className="bg-(--option-blue)"
        style={{ width: share(line.unassignedMs - line.skippedMs) }}
      />
    </div>
  );
};

/** What is left of the day to enter, large; under it the day's split and
 * what the timesheet holds. A part with nothing in it is left out. */
const DayLineSummary = ({
  line,
  onRetry,
}: {
  line: DayLine;
  onRetry: () => void;
}) => {
  const t = useTranslations("activity");
  const duration = useDurationLabel();
  const { timesheet } = line;
  // A part with no time says so in minutes, never "under a minute".
  const amount = (durationMs: number) =>
    durationMs === 0
      ? t("durationMinutes", { minutes: 0 })
      : duration(durationMs);
  const fromTimesheet = (
    minutes: (read: Extract<DayLineTimesheet, { type: "ready" }>) => number,
  ) => {
    switch (timesheet.type) {
      case "loading":
        return "…";
      case "failed":
        return t("dayLine.unknown");
      case "ready":
        return amount(minutes(timesheet) * MINUTE_MS);
      default:
        timesheet satisfies never;
        return panic("Unknown day line timesheet");
    }
  };
  const leftMs = line.unassignedMs - line.skippedMs;
  const parts = [
    {
      key: "recorded",
      text: t("dayLine.recorded", { duration: amount(line.recordedMs) }),
    },
    {
      key: "entered",
      text: t("dayLine.entered", {
        duration: fromTimesheet(({ enteredMinutes }) => enteredMinutes),
      }),
    },
    {
      key: "billed",
      text: t("dayLine.billed", {
        duration: fromTimesheet(({ billedMinutes }) => billedMinutes),
      }),
    },
    ...(line.skippedMs === 0
      ? []
      : [
          {
            key: "skipped",
            text: t("dayLine.skipped", { duration: amount(line.skippedMs) }),
          },
        ]),
    ...(line.missingMs === 0
      ? []
      : [
          {
            key: "missing",
            text: t("dayLine.missing", {
              duration:
                line.missingMs === null
                  ? t("dayLine.unknown")
                  : amount(line.missingMs),
            }),
          },
        ]),
  ];
  return (
    <div className="flex flex-col gap-2.5">
      {line.recordedMs === 0 ? null : (
        <p
          className="flex items-baseline gap-2 tabular-nums"
          data-activity-day-left=""
        >
          <span className="text-3xl font-light tracking-tight">
            {leftMs === 0 ? t("dayLine.nothingLeft") : amount(leftMs)}
          </span>
          {leftMs === 0 ? null : (
            <span className="text-muted-foreground text-sm">
              {t("dayLine.left")}
            </span>
          )}
        </p>
      )}
      <DayBar line={line} />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <ul
          aria-busy={timesheet.type === "loading"}
          aria-label={t("dayLine.label")}
          className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-0.5 text-xs tabular-nums"
          data-activity-day-line=""
        >
          {parts.map(({ key, text }) => (
            <li data-part={key} key={key}>
              {text}
            </li>
          ))}
        </ul>
        {timesheet.type === "failed" ? (
          <Button onClick={onRetry} size="xs" variant="link">
            {t("retry")}
          </Button>
        ) : null}
      </div>
    </div>
  );
};

const RecordingState = ({ snapshot }: { snapshot: ActivityDaySnapshot }) => {
  const t = useTranslations("activity");
  if (snapshot.stoppedReason !== null) {
    return (
      <ListItemStatus className="text-sm" tone="destructive">
        {t("review.notRecording")}
      </ListItemStatus>
    );
  }
  const { label, tone } = (
    {
      off: { label: t("review.off"), tone: "neutral" },
      paused: { label: t("paused"), tone: "warning" },
      recording: { label: t("recording"), tone: "success" },
    } as const
  )[snapshot.recordingStatus];
  // Recorded work kept only in memory does not survive a restart.
  return (
    <ListItemStatus className="text-sm" tone={tone}>
      {snapshot.persistence === "memoryOnly" &&
      snapshot.recordingStatus !== "off"
        ? `${label} · ${t("memoryOnly")}`
        : label}
    </ListItemStatus>
  );
};

/** What Activity keeps and what it sends, behind one labelled button. */
const PrivacyButton = () => {
  const t = useTranslations("activity");
  const tSettings = useTranslations("settings");
  const stored = useStoredFact();
  return (
    <Popover>
      <PopoverTrigger render={<Button size="sm" variant="ghost" />}>
        {tSettings("privacy")}
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-80" side="bottom">
        <PopoverTitle>{stored}</PopoverTitle>
        <PopoverDescription>{t("disclosure.sentTitle")}</PopoverDescription>
        <ul className="mt-2 flex flex-col gap-1.5 text-xs">
          <ActivitySentFacts />
        </ul>
      </PopoverPopup>
    </Popover>
  );
};

type RecordingChoice = Parameters<
  ComponentProps<typeof ActivityRecordingControl>["onChange"]
>[0];

type ActivityReviewHeaderProps = {
  snapshot: ActivityDaySnapshot;
  view: ActivityWindowView;
  onViewChange: (view: ActivityWindowView) => void;
  onNavigate: (date: string) => void;
  onRecordingChange: (choice: RecordingChoice) => void;
  onOpenSettings: () => void;
  navigationDisabled: boolean;
  /** The day reconciled with the timesheet, once its review is known, and
   * how to read the timesheet again. */
  line: { line: DayLine; onRetry: () => void } | null;
};

/**
 * The window's header: the day, whether Activity records now, how much of
 * the day is left to enter, and how to see it.
 * It stays in view while the list scrolls.
 */
export const ActivityReviewHeader = ({
  snapshot,
  view,
  onViewChange,
  onNavigate,
  onRecordingChange,
  onOpenSettings,
  navigationDisabled,
  line,
}: ActivityReviewHeaderProps) => {
  const t = useTranslations("activity");
  const format = useFormatter();
  const today = snapshot.date === snapshot.today;
  const dayLabel = format.dateTime(calendarDate(snapshot.date), {
    day: "numeric",
    month: "long",
  });
  return (
    <header className="bg-background sticky top-0 z-10 flex flex-col gap-4 pt-1 pb-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <nav
          aria-label={t("dayNavigation")}
          className="-ms-2 me-auto flex items-center"
        >
          <Button
            aria-label={t("previousDay")}
            disabled={
              navigationDisabled || snapshot.date <= snapshot.earliestDate
            }
            disabledReason={
              navigationDisabled ? t("creatingDrafts") : t("earliestDayReached")
            }
            onClick={() => onNavigate(shiftDate(snapshot.date, -1))}
            size="icon-sm"
            variant="ghost"
          >
            <ChevronLeftIcon aria-hidden="true" className="rtl:rotate-180" />
          </Button>
          <Heading className="px-1" level={1} variant="section">
            {today
              ? t("review.todayDate", { date: dayLabel })
              : format.dateTime(calendarDate(snapshot.date), {
                  dateStyle: "full",
                })}
          </Heading>
          <Button
            aria-label={t("nextDay")}
            disabled={
              navigationDisabled || snapshot.date >= snapshot.latestDate
            }
            disabledReason={
              navigationDisabled ? t("creatingDrafts") : t("latestDayReached")
            }
            onClick={() => onNavigate(shiftDate(snapshot.date, 1))}
            size="icon-sm"
            variant="ghost"
          >
            <ChevronRightIcon aria-hidden="true" className="rtl:rotate-180" />
          </Button>
          {today ? null : (
            <Button
              disabled={navigationDisabled}
              disabledReason={t("creatingDrafts")}
              onClick={() => onNavigate(snapshot.today)}
              size="sm"
              variant="ghost"
            >
              {t("today")}
            </Button>
          )}
        </nav>
        <RecordingState snapshot={snapshot} />
        {snapshot.recordingStatus === "off" &&
        snapshot.stoppedReason === null ? (
          <Button
            onClick={() => onRecordingChange({ status: "recording" })}
            size="sm"
            variant="outline"
          >
            {t("welcomeStart")}
          </Button>
        ) : (
          <ActivityRecordingControl
            onChange={onRecordingChange}
            state={snapshot}
          />
        )}
        <div className="flex items-center">
          <PrivacyButton />
          <Button onClick={onOpenSettings} size="sm" variant="ghost">
            {t("settings")}
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-64 flex-1">
          {line === null ? null : (
            <DayLineSummary line={line.line} onRetry={line.onRetry} />
          )}
        </div>
        <ToggleGroup<ActivityWindowView>
          aria-label={t("review.viewLabel")}
          className="ms-auto"
          onValueChange={([next]) => {
            if (next !== undefined) {
              onViewChange(next);
            }
          }}
          size="sm"
          value={[view]}
        >
          <ToggleGroupItem<ActivityWindowView> value="review">
            {t("review.viewReview")}
          </ToggleGroupItem>
          <ToggleGroupItem<ActivityWindowView> value="calendar">
            {t("review.viewCalendar")}
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
    </header>
  );
};

const SESSION_ICONS = {
  app: AppWindowIcon,
  call: AppWindowIcon,
  document: FileTextIcon,
  site: GlobeIcon,
  window: AppWindowIcon,
} as const satisfies Record<WorkSessionKind, LucideIcon>;

/** What a review row shows of a suggestion: its most recognizable name,
 * the app its work was in, and that app's own icon when there is one. */
const useRowFace = (
  sourceAppVisuals: ActivityDaySnapshot["sourceAppVisuals"],
) => {
  const t = useTranslations("activity");
  return (suggestion: ActivitySuggestion) => {
    const app = suggestion.apps.at(0);
    const appName = app?.name ?? "";
    const kind = suggestion.session?.kind ?? "document";
    const evidenceTitle = suggestion.evidence.at(0)?.details.at(0)?.title;
    let title = suggestion.session?.title ?? evidenceTitle ?? appName;
    if (kind === "call") {
      title = t("review.call", { app: appName });
    }
    const iconDataUrl = sourceAppVisuals.find(
      ({ key }) => key === app?.identifier,
    )?.iconDataUrl;
    const media: RowMedia =
      iconDataUrl === null || iconDataUrl === undefined
        ? { icon: SESSION_ICONS[kind], type: "icon" }
        : { alt: appName, src: iconDataUrl, type: "image" };
    // The app is named once: as the title when the work is the app itself,
    // else before the time.
    const where = kind === "call" || title === appName ? null : appName;
    return { media, title, where };
  };
};

/** The document a row's work was in, for a rule that files it. */
const documentPath = (suggestion: ActivitySuggestion) =>
  suggestion.segments.find(({ document }) => document !== null)?.document ??
  null;

type EntryEditorProps = {
  session: ActivityDaySession;
  suggestion: ActivitySuggestion;
  onCreate: () => void;
  onSkip: (() => void) | null;
  /** What the left button says: Skip for a row, Cancel where nothing is
   * skipped. */
  skipLabel?: string | undefined;
  /** Whether the entry can teach a rule for its document: never for rows
   * combined, whose documents differ. */
  offerRule?: boolean | undefined;
  /** The time fields of an entry added by hand, above the matter. */
  times?: React.ReactNode;
};

/**
 * A row opened into the entry it becomes, through the day's own review: the
 * same edits, stella AI drafts under the same consent, the firm's rounding,
 * and the confirmed batch that saves it. Create confirms exactly what is
 * shown.
 */
const EntryEditor = ({
  session,
  suggestion,
  onCreate,
  onSkip,
  skipLabel,
  offerRule = true,
  times,
}: EntryEditorProps) => {
  const t = useTranslations("activity");
  const tOnboarding = useTranslations("onboarding");
  const billed = useBilledLabel();
  const minutesLabel = useMinutesLabel();
  const { editingDisabledReason, narratives, review } = session;
  const edit = narratives.editFor(suggestion);
  const assist = narratives.view(suggestion);
  const document = documentPath(suggestion);
  // A rule can only be kept once this computer's learning has been read;
  // until then, or when it cannot be, the offer waits and the notice above
  // the list says why.
  const canRemember =
    offerRule &&
    document !== null &&
    review.learning.learningStore.state.type === "ready";
  const [remember, setRemember] = useState(false);
  const worked = entryWorkedMinutes(suggestion, edit);
  // Only a billable entry bills time.
  const billedHint =
    session.billing.type === "known" && edit.billable === true
      ? t("review.bills", {
          billed: billed(worked, session.billing.minimumUnitMinutes),
        })
      : null;
  const createDisabledReason = (() => {
    if (editingDisabledReason !== undefined) {
      return editingDisabledReason;
    }
    if (edit.matter === null) {
      return t("chooseMatterForEntry");
    }
    const billing = billingBlockedReason(edit.billable, t);
    if (billing !== undefined) {
      return billing;
    }
    if (refusesMatter(assist)) {
      return t("aiDraftRefused");
    }
    if (edit.narrative.trim().length === 0) {
      return t("writeDescription");
    }
    return worked > 0 ? undefined : t("entryNeedsDuration");
  })();
  const create = () => {
    if (remember && canRemember && edit.matter !== null) {
      const matterId = edit.matter.id;
      review.learning.learningStore.update((current) => ({
        ...current,
        rules: [
          ...current.rules,
          {
            field: "documentPath",
            id: crypto.randomUUID(),
            matterId,
            op: "equals",
            value: document,
          },
        ],
      }));
    }
    onCreate();
  };
  return (
    <RowsPanel>
      <div className="flex flex-col gap-3" data-activity-entry-editor="">
        <div className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-3 text-sm">
          {times}
          <span className="text-muted-foreground text-xs">
            {t("entryMatter")}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <MatterPicker
              candidates={review.matters}
              disabledReason={editingDisabledReason}
              label={edit.matter?.name ?? t("chooseMatter")}
              onChoose={(matter) => session.chooseMatter(suggestion, matter)}
            />
            {canRemember ? (
              <Label className="text-muted-foreground flex items-center gap-2 text-xs font-normal">
                <Checkbox
                  checked={remember}
                  onCheckedChange={(checked) => setRemember(checked)}
                />
                {t("review.rememberForDocument")}
              </Label>
            ) : null}
          </div>
          {edit.matter !== null && edit.matter.id === suggestion.matter?.id ? (
            <div className="col-start-2 empty:hidden">
              <MatchReasonNote suggestion={suggestion} />
            </div>
          ) : null}
          {edit.matter === null ? null : (
            <div className="col-start-2 empty:hidden">
              <RecordedElsewhereNote
                matterId={edit.matter.id}
                notice={{
                  ...session.elsewhere,
                  draftedEntries: review.draftedEntries,
                }}
              />
            </div>
          )}
          <span className="text-muted-foreground text-xs">
            {t("review.duration")}
          </span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {/* A manual entry claims the length of its range; recorded work
                claims what the member says was worked. */}
            {suggestion.type === "matched" ? (
              <WorkedMinutesField
                disabled={editingDisabledReason !== undefined}
                onChange={(change) => narratives.update(suggestion, change)}
                recordedMinutes={suggestion.workedMinutes}
                workedMinutes={edit.workedMinutes}
                workedText={edit.workedText}
              />
            ) : (
              <span className="tabular-nums">{minutesLabel(worked)}</span>
            )}
            {billedHint === null ? null : (
              <span className="text-muted-foreground text-xs tabular-nums">
                {billedHint}
              </span>
            )}
          </div>
          <span className="text-muted-foreground self-start pt-2 text-xs">
            {t("entryNarrative")}
          </span>
          <div className="flex flex-col gap-1.5">
            <Textarea
              aria-label={t("entryNarrative")}
              className="min-h-16 resize-none"
              disabled={editingDisabledReason !== undefined}
              maxLength={DESKTOP_TIME_ENTRY_NARRATIVE_MAX_LENGTH}
              onChange={(event) =>
                narratives.update(suggestion, { narrative: event.target.value })
              }
              rows={2}
              value={edit.narrative}
            />
            <DraftAssistStrip
              onAcceptProposal={() => narratives.acceptProposal(suggestion)}
              onAllow={narratives.allow}
              onDismissProposal={() => narratives.dismissProposal(suggestion)}
              onDraft={() => narratives.draft(suggestion)}
              onRefine={(steer, rememberSteer) =>
                narratives.refine(suggestion, steer, rememberSteer)
              }
              onRestoreTemplate={() => narratives.restoreTemplate(suggestion)}
              onUndo={() => narratives.undo(suggestion)}
              view={assist}
            />
          </div>
          <span className="text-muted-foreground text-xs">
            {t("entryBillable")}
          </span>
          <Checkbox
            aria-label={t("entryBillable")}
            checked={edit.billable === true}
            disabled={
              editingDisabledReason !== undefined ||
              typeof edit.billable !== "boolean"
            }
            onCheckedChange={(checked) =>
              narratives.update(suggestion, { billable: checked })
            }
          />
        </div>
        <div className="flex items-center justify-between gap-3">
          {onSkip === null ? (
            <span />
          ) : (
            // Its label lines up with the field labels above, not its box.
            <Button
              className="-ms-2.5"
              onClick={onSkip}
              size="sm"
              variant="ghost"
            >
              {skipLabel ?? tOnboarding("skip")}
            </Button>
          )}
          <Button
            disabled={createDisabledReason !== undefined}
            disabledReason={createDisabledReason}
            onClick={create}
            size="sm"
          >
            {t("review.createEntry")}
          </Button>
        </div>
      </div>
    </RowsPanel>
  );
};

type ReviewRowProps = {
  session: ActivityDaySession;
  suggestion: ActivitySuggestion;
  sourceAppVisuals: ActivityDaySnapshot["sourceAppVisuals"];
  open: boolean;
  /** Whether the row is picked to combine with others. */
  selected: boolean;
  onSelect: (selected: boolean) => void;
  onOpen: () => void;
  onCreate: () => void;
  onSkip: () => void;
};

/** One piece of work, and the entry it becomes once opened. */
const ReviewRow = ({
  session,
  suggestion,
  sourceAppVisuals,
  open,
  selected,
  onSelect,
  onOpen,
  onCreate,
  onSkip,
}: ReviewRowProps) => {
  const t = useTranslations("activity");
  const duration = useDurationLabel();
  const { range: timeRange } = useActivityTime();
  const face = useRowFace(sourceAppVisuals)(suggestion);
  const description = [
    face.where,
    timeRange(suggestion.startMs, suggestion.endMs),
    suggestion.runs.length > 1
      ? t("review.sessions", { count: suggestion.runs.length })
      : null,
    suggestion.matter === null
      ? null
      : t("review.suggestedMatter", { matter: suggestion.matter.name }),
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <>
      <ItemRow
        actions={
          open
            ? undefined
            : [
                {
                  disabledReason: session.entryBlockedReason,
                  kind: "button",
                  label: t("review.makeEntry"),
                  onPress: onOpen,
                },
              ]
        }
        description={description}
        media={face.media}
        selection={{
          checked: selected,
          disabled: session.entryBlockedReason !== undefined,
          label: t("review.selectRow", { title: face.title }),
          onChange: onSelect,
        }}
        title={face.title}
        value={duration(suggestion.durationMs)}
      />
      {open ? (
        <EntryEditor
          onCreate={onCreate}
          onSkip={onSkip}
          session={session}
          suggestion={suggestion}
        />
      ) : null}
    </>
  );
};

/** A section's row count, none when it lists no rows. */
const rowCount = (count: number, format: ReturnType<typeof useFormatter>) =>
  count > 0 ? format.number(count) : undefined;

/**
 * Rows picked to become one entry: picked by their checkboxes, then opened
 * together as one entry that holds all their time. A row the day no longer
 * offers counts as not picked; a row skipped or saved on its own is
 * forgotten, so it never comes back picked.
 */
const useRowCombining = (session: ActivityDaySession) => {
  const t = useTranslations("activity");
  const duration = useDurationLabel();
  const [pickedIds, setPickedIds] = useState<readonly string[]>([]);
  /** The rows the open entry holds, as picked when it opened. */
  const [openIds, setOpenIds] = useState<readonly string[] | null>(null);
  const { review } = session;
  const selectable = [...review.reviewItems, ...review.shortItems];
  const picked = selectable.filter(({ id }) => pickedIds.includes(id));
  const parts =
    openIds === null
      ? []
      : selectable
          .filter(({ id }) => openIds.includes(id))
          // `filter` gives a fresh array: older WebViews lack `toSorted`.
          .sort((left, right) => left.startMs - right.startMs);
  const open =
    parts.length >= 2 ? { entry: combinedSuggestion(parts), parts } : null;
  const { accept } = session.acceptance(() => {
    setOpenIds(null);
    setPickedIds([]);
  });
  return {
    open,
    /** Whether rows are picked to combine or open as one entry. */
    active: open !== null || picked.length >= 2,
    isSelected: ({ id }: ActivitySuggestion) => pickedIds.includes(id),
    select: ({ id }: ActivitySuggestion, selected: boolean) =>
      setPickedIds((current) =>
        selected ? [...current, id] : current.filter((other) => other !== id),
      ),
    create: () => {
      if (open !== null) {
        accept(open.entry);
      }
    },
    cancel: () => setOpenIds(null),
    /** Drops a row skipped or saved on its own from the picks and from the
     * open entry, which closes once it holds fewer than two rows. */
    forget: ({ id }: ActivitySuggestion) => {
      setPickedIds((current) => current.filter((other) => other !== id));
      setOpenIds((current) => {
        const rest = current?.filter((other) => other !== id) ?? null;
        return rest === null || rest.length < 2 ? null : rest;
      });
    },
    /** The section's action while two rows or more are picked; `onStart`
     * closes whatever single row is open. */
    action: (onStart: () => void): RowAction | undefined =>
      open === null && picked.length >= 2
        ? {
            disabledReason: session.entryBlockedReason,
            kind: "button",
            label: t("review.combineSelected", {
              count: picked.length,
              duration: duration(
                picked.reduce((sum, { durationMs }) => sum + durationMs, 0),
              ),
            }),
            onPress: () => {
              setOpenIds(picked.map(({ id }) => id));
              onStart();
            },
          }
        : undefined,
  };
};

/** The rows a combined entry holds, named as the list names them. */
const CombinedParts = ({
  face,
  parts,
}: {
  face: ReturnType<typeof useRowFace>;
  parts: readonly ActivitySuggestion[];
}) => {
  const t = useTranslations("activity");
  const format = useFormatter();
  return (
    <>
      <span className="text-muted-foreground self-start text-xs">
        {t("review.combines")}
      </span>
      <p className="text-sm" data-activity-combined-parts="">
        {format.list(
          parts.map((part) => face(part).title),
          { type: "conjunction" },
        )}
      </p>
    </>
  );
};

/** Time worked that Activity did not record: a range the member sets, with
 * the same entry editor. The range is the claim. */
const ManualEntry = ({
  session,
  snapshot,
  onDone,
}: {
  session: ActivityDaySession;
  snapshot: ActivityDaySnapshot;
  onDone: () => void;
}) => {
  const t = useTranslations("activity");
  const locale = useLocale();
  const { timeZone } = session;
  // Each opening is its own entry: what one left behind never prefills the
  // next.
  const [id] = useState(() => `manual:review:${crypto.randomUUID()}`);
  const [range, setRange] = useState(() =>
    manualDefaultRange({
      date: snapshot.date,
      nowMs: session.nowMs,
      timeZone,
      today: snapshot.today,
    }),
  );
  const suggestion = manualSuggestion({
    id,
    range,
    segments: session.review.day.segments,
  });
  const { accept } = session.acceptance(onDone);
  const move = (edge: RangeEdge) => (time: { hour: number; minute: number }) =>
    setRange((current) =>
      withMovedEdge({
        date: snapshot.date,
        edge,
        range: current,
        time,
        timeZone,
      }),
    );
  return (
    <RowsSection title={t("review.addManually")}>
      <EntryEditor
        onCreate={() => accept(suggestion)}
        onSkip={onDone}
        session={session}
        suggestion={suggestion}
        times={
          <>
            <span className="text-muted-foreground text-xs">
              {t("review.time")}
            </span>
            <TimeFieldGroup>
              <TimeField
                disabled={session.editingDisabledReason !== undefined}
                label={t("entryStart")}
                locale={locale}
                onChange={move("start")}
                time={wallClockTime(range.startMs, timeZone)}
              />
              <TimeField
                disabled={session.editingDisabledReason !== undefined}
                label={t("entryEnd")}
                locale={locale}
                onChange={move("end")}
                time={wallClockTime(range.endMs, timeZone)}
              />
            </TimeFieldGroup>
          </>
        }
      />
    </RowsSection>
  );
};

/** One prominent notice above the list, with the action that helps. */
const ReviewNotice = ({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action: { label: string; onPress: () => void };
}) => (
  <RowsSection>
    <ItemRow
      actions={[{ kind: "button", ...action }]}
      description={description}
      media={{ icon: ShieldAlertIcon, type: "icon" }}
      title={title}
    />
  </RowsSection>
);

/** What stands between the member and the list: a stop, why titles are
 * not recorded or the browser question, matters or rules that could not be
 * read, and a batch to retry. */
const ReviewNotices = ({
  snapshot,
  session,
  captureNotice,
  onOpenSettings,
}: Pick<
  ActivityReviewProps,
  "captureNotice" | "onOpenSettings" | "session" | "snapshot"
>) => {
  const t = useTranslations("activity");
  const { review } = session;
  return (
    <>
      {snapshot.newerFormatDay === null ? null : (
        <p
          className="text-muted-foreground text-sm"
          data-activity-newer-format-day=""
        >
          {t(NEWER_DAY_KEYS[snapshot.newerFormatDay].notice)}
        </p>
      )}
      {snapshot.stoppedReason === null ? null : (
        <ReviewNotice
          action={{ label: t("settings"), onPress: onOpenSettings }}
          description={`${t("stoppedNotice", {
            reason: t(STOP_REASON_KEYS[snapshot.stoppedReason]),
          })}${snapshot.stoppedReason === "notAvailable" ? ` ${t("notAvailableHint")}` : ""}`}
          title={t("review.stoppedTitle")}
        />
      )}
      {snapshot.stoppedReason === null ? captureNotice : null}
      {review.candidates.type === "failed" &&
      snapshot.stoppedReason === null ? (
        <ReviewNotice
          action={{ label: t("retry"), onPress: review.refreshCandidates }}
          description={t("candidatesFailed")}
          title={t("review.mattersUnavailable")}
        />
      ) : null}
      <MatterLearningNotice day={review.day} learning={review.learning} />
      <SubmissionFeedback
        closed={session.closed}
        errorMessage={session.errorMessage}
        onRetry={() => {
          if (session.submission.type === "retry") {
            session.submitBatch(session.submission);
          }
        }}
        submission={session.submission}
      />
    </>
  );
};

/** The rows' place while the day's matching settles. */
const MatchingRows = () => {
  const t = useTranslations("activity");
  return (
    <RowsSection title={t("review.toReview")}>
      <RowsPanel>
        <div aria-busy="true" className="flex flex-col gap-3">
          <Skeleton className="h-9 rounded-md" />
          <Skeleton className="h-9 rounded-md" />
          <Skeleton className="h-9 rounded-md" />
        </div>
      </RowsPanel>
    </RowsSection>
  );
};

type ActivityReviewProps = {
  snapshot: ActivityDaySnapshot;
  session: ActivityDaySession;
  /** Why titles are not recorded, or the browser question; a stop notice
   * takes its place. */
  captureNotice: React.ReactNode;
  onOpenTimesheet: () => void;
  onOpenSettings: () => void;
};

/**
 * The Review view: the day's recorded work as rows to turn into time
 * entries in day order, one opened at a time into its entry. Skipped
 * work stays recoverable; work too brief to review alone waits in its own
 * group.
 */
export const ActivityReview = ({
  snapshot,
  session,
  captureNotice,
  onOpenTimesheet,
  onOpenSettings,
}: ActivityReviewProps) => {
  const t = useTranslations("activity");
  const tTranscribe = useTranslations("transcribe");
  const format = useFormatter();
  const duration = useDurationLabel();
  const [openId, setOpenId] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const [showShort, setShowShort] = useState(false);
  const [showSkipped, setShowSkipped] = useState(false);
  const [query, setQuery] = useState("");
  const face = useRowFace(snapshot.sourceAppVisuals);
  const { review } = session;
  const items = review.reviewItems;
  const combining = useRowCombining(session);
  const line = reviewDayLine(session, snapshot);
  const today = snapshot.date === snapshot.today;

  // The search is offered only on a long list; a query left behind when the
  // list shrinks filters nothing.
  const searching = items.length >= SEARCH_FROM_ROWS;
  const needle = searching ? query.trim().toLocaleLowerCase() : "";
  const shown =
    needle === ""
      ? items
      : items.filter((suggestion) =>
          [face(suggestion).title, suggestion.matter?.name ?? ""].some((text) =>
            text.toLocaleLowerCase().includes(needle),
          ),
        );
  // The next row is the next one in sight: never one the search hides or
  // inside the closed short activities.
  const queue = showShort ? [...shown, ...review.shortItems] : shown;
  const { entryBlockedReason } = session;
  const openNext = (after: ActivitySuggestion) => {
    combining.forget(after);
    const index = queue.findIndex(({ id }) => id === after.id);
    const next = queue.slice(index + 1).find(({ id }) => id !== after.id);
    setOpenId(entryBlockedReason === undefined ? (next?.id ?? null) : null);
  };
  const { accept } = session.acceptance(openNext);
  // Opening a row never asks stella AI for anything: a draft waits for the
  // card's own Draft action. One editor at a time: it closes a combined one.
  const open = (suggestion: ActivitySuggestion) => {
    combining.cancel();
    setOpenId(suggestion.id);
  };
  const row = (suggestion: ActivitySuggestion) => (
    <ReviewRow
      key={suggestion.id}
      onCreate={() => accept(suggestion)}
      onOpen={() => open(suggestion)}
      onSkip={() => {
        session.skip(suggestion);
        openNext(suggestion);
      }}
      onSelect={(picked) => combining.select(suggestion, picked)}
      open={openId === suggestion.id}
      selected={combining.isSelected(suggestion)}
      session={session}
      sourceAppVisuals={snapshot.sourceAppVisuals}
      suggestion={suggestion}
    />
  );
  const notices = (
    <ReviewNotices
      captureNotice={captureNotice}
      onOpenSettings={onOpenSettings}
      session={session}
      snapshot={snapshot}
    />
  );

  // A day that cannot be read is never an empty or a reviewed one.
  if (snapshot.unreadable) {
    return (
      <div className="flex flex-col gap-6">
        {notices}
        <RowsSection title={t("review.toReview")}>
          <RowsEmpty message={t("unreadableDay")} />
        </RowsSection>
      </div>
    );
  }

  const nothingRecorded = line.recordedMs === 0;
  // Rows wait for the day's matching, as the calendar's blocks do.
  if (session.matching && !nothingRecorded) {
    return (
      <div className="flex flex-col gap-6">
        {notices}
        <MatchingRows />
      </div>
    );
  }
  // Nothing left in sight: caught up only when nothing was skipped either,
  // as the header's totals say.
  const allSeen =
    !nothingRecorded && items.length === 0 && review.shortItems.length === 0;
  const caughtUp = allSeen && review.skippedItems.length === 0;
  let emptyMessage: string | null = null;
  let emptyTitle = t("review.toReview");
  if (nothingRecorded) {
    emptyMessage = today
      ? t("review.recordingEmptyBody")
      : t("review.emptyPastDay");
    if (today) {
      emptyTitle = t("review.recordingEmptyTitle");
    }
  } else if (caughtUp) {
    emptyMessage = t("review.caughtUpBody");
    emptyTitle = t("review.caughtUpTitle");
  } else if (allSeen) {
    emptyMessage = t("review.allSkippedBody");
    emptyTitle = t("review.allSkippedTitle");
  }
  const shortMs = review.shortItems.reduce(
    (total, suggestion) => total + suggestion.durationMs,
    0,
  );
  const firstToReview = shown.at(0);
  // Two rows or more picked: the section's one action combines them.
  let sectionAction = combining.action(() => setOpenId(null));
  if (
    sectionAction === undefined &&
    openId === null &&
    combining.open === null &&
    firstToReview !== undefined
  ) {
    sectionAction = {
      disabledReason: entryBlockedReason,
      kind: "button",
      label: t("review.reviewNext"),
      onPress: () => open(firstToReview),
    };
  }

  return (
    <div className="flex flex-col gap-6">
      {notices}
      {emptyMessage === null ? null : (
        <RowsSection title={emptyTitle}>
          <RowsEmpty message={emptyMessage} />
        </RowsSection>
      )}
      {/* With only short activities left, they wait below with nothing
          above them to review, unless some are picked to combine. */}
      {emptyMessage === null && (items.length > 0 || combining.active) ? (
        <RowsSection
          action={sectionAction}
          count={rowCount(items.length, format)}
          title={t("review.toReview")}
        >
          {combining.open === null ? null : (
            <EntryEditor
              offerRule={false}
              onCreate={combining.create}
              onSkip={combining.cancel}
              session={session}
              skipLabel={t("cancel")}
              suggestion={combining.open.entry}
              times={<CombinedParts face={face} parts={combining.open.parts} />}
            />
          )}
          {searching ? (
            <RowsPanel>
              <SearchField
                aria-label={t("review.search")}
                clearLabel={tTranscribe("matter.clearSearch")}
                onValueChange={setQuery}
                placeholder={t("review.search")}
                value={query}
              />
            </RowsPanel>
          ) : null}
          {shown.map(row)}
          {items.length > 0 && shown.length === 0 ? (
            <RowsEmpty message={t("review.noMatches")} />
          ) : null}
        </RowsSection>
      ) : null}
      {review.shortItems.length > 0 ? (
        <ToggledSection
          label={t("review.shortActivities", { duration: duration(shortMs) })}
          onToggle={() => setShowShort((current) => !current)}
          open={showShort}
          title={t("review.shortActivitiesTitle")}
        >
          {review.shortItems.map(row)}
        </ToggledSection>
      ) : null}
      {review.skippedItems.length > 0 ? (
        <ToggledSection
          label={t("review.skipped", {
            count: review.skippedItems.length,
          })}
          onToggle={() => setShowSkipped((current) => !current)}
          open={showSkipped}
          title={t("review.skippedTitle")}
        >
          {review.skippedItems.map((suggestion) => {
            const { media, title } = face(suggestion);
            return (
              <ItemRow
                actions={[
                  {
                    kind: "button",
                    label: t("review.putBack"),
                    onPress: () => session.restore(suggestion.id),
                  },
                ]}
                key={suggestion.id}
                media={media}
                title={title}
                value={duration(suggestion.durationMs)}
              />
            );
          })}
        </ToggledSection>
      ) : null}
      {manual ? (
        <ManualEntry
          onDone={() => setManual(false)}
          session={session}
          snapshot={snapshot}
        />
      ) : (
        <div>
          <Button
            className="-ms-2"
            disabled={session.editingDisabledReason !== undefined}
            disabledReason={session.editingDisabledReason}
            onClick={() => setManual(true)}
            size="sm"
            variant="ghost"
          >
            <PlusIcon aria-hidden="true" />
            {t("review.addManually")}
          </Button>
        </div>
      )}
      <DayEntriesSection
        dayEntries={session.elsewhere.dayEntries}
        draftedEntries={session.review.draftedEntries}
        onOpenTimesheet={onOpenTimesheet}
        onRetry={session.elsewhere.onRetry}
      />
    </div>
  );
};

type DayEntriesSectionProps = {
  dayEntries: DayEntriesRead;
  /** The entries this computer created, which place its own in the day. */
  draftedEntries: Parameters<typeof entriesInDayOrder>[1];
  onOpenTimesheet: () => void;
  onRetry: () => void;
};

/** The day's time entries as the timesheet holds them now, from this
 * computer, another one or the web: what the day line counts as entered. */
const DayEntriesSection = ({
  dayEntries,
  draftedEntries,
  onOpenTimesheet,
  onRetry,
}: DayEntriesSectionProps) => {
  const t = useTranslations("activity");
  const format = useFormatter();
  const minutesLabel = useMinutesLabel();
  const entryTime = (worked: number, billed: number) =>
    billed === 0
      ? t("review.entryNotBilled", { worked: minutesLabel(worked) })
      : t("review.entryBilled", {
          worked: minutesLabel(worked),
          billed: minutesLabel(billed),
        });
  let content: ReactNode;
  let count: string | undefined;
  switch (dayEntries.type) {
    case "loading":
      content = <MatchingRows />;
      break;
    case "failed":
      content = (
        <RowsEmpty
          action={{ kind: "button", label: t("retry"), onPress: onRetry }}
          message={t("review.timeEntriesUnread")}
        />
      );
      break;
    case "ready":
      count = format.number(dayEntries.entries.length);
      content =
        dayEntries.entries.length === 0 ? (
          <RowsEmpty message={t("review.timeEntriesEmpty")} />
        ) : (
          entriesInDayOrder(dayEntries.entries, draftedEntries).map((entry) => (
            <ItemRow
              badge={entry.matterReference}
              description={entry.narrative}
              key={entry.id}
              title={entry.matterName}
              value={entryTime(entry.durationMinutes, entry.billedMinutes)}
            />
          ))
        );
      break;
    default:
      dayEntries satisfies never;
      return panic("Unknown day entries read");
  }
  return (
    <RowsSection
      action={{
        icon: LeavesAppMark,
        kind: "button",
        label: t("review.openTimesheet"),
        onPress: onOpenTimesheet,
      }}
      count={count}
      title={t("timeEntries")}
    >
      {content}
    </RowsSection>
  );
};

/** A group that waits closed behind one quiet line until asked for. */
const ToggledSection = ({
  label,
  title,
  open,
  onToggle,
  children,
}: React.PropsWithChildren<{
  label: string;
  title: string;
  open: boolean;
  onToggle: () => void;
}>) => {
  const t = useTranslations("activity");
  if (!open) {
    return (
      <div>
        <Button
          aria-expanded={false}
          className="-ms-2"
          onClick={onToggle}
          size="sm"
          variant="ghost"
        >
          <ChevronRightIcon aria-hidden="true" className="rtl:rotate-180" />
          {label}
        </Button>
      </div>
    );
  }
  return (
    <RowsSection
      action={{
        kind: "button",
        label: t("review.showLess"),
        onPress: onToggle,
      }}
      title={title}
    >
      {children}
    </RowsSection>
  );
};
