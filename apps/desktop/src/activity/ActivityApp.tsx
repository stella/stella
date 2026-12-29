import { useRef, useState } from "react";
import type { Dispatch, ReactElement, ReactNode, SetStateAction } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic } from "better-result";
import { useLocale, useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DayCalendar } from "@stll/ui/day-calendar";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import {
  LockKeyholeIcon,
  PauseIcon,
  Settings2Icon,
  ShieldAlertIcon,
} from "@stll/ui/icons";
import { MatterIcon } from "@stll/ui/matter-icon";
import { PreviewPane } from "@stll/ui/preview-pane";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { ClipboardSourceAppVisual } from "../clipboard/clipboard-types";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { WindowDragRegion } from "../shared/WindowDragRegion";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  isAwaitingAccount,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { appTotals } from "./activity-logic";
import type { TimedSegment } from "./activity-logic";
import { DELETION_ONLY_NOTICE } from "./activity-notices";
import { STOP_REASON_KEYS } from "./activity-outages";
import {
  ACTIVITY_CHANGED_EVENT,
  isActivityDaySnapshot,
} from "./activity-types";
import type { ActivityDaySnapshot } from "./activity-types";
import { BrowserQuestion, useBrowserQuestion } from "./ActivityBrowserQuestion";
import {
  CaptureDetailsControl,
  TitlesAccessStrip,
} from "./ActivityCaptureDetails";
import type { CaptureDetailsCommand } from "./ActivityCaptureDetails";
import { ActivityDisclosure, useStoredFact } from "./ActivityDisclosure";
import "./activity-calendar.css";
import { readStoredView, storeView } from "./activity-view";
import type { ActivityWindowView } from "./activity-view";
import {
  ActivityDayCalendar,
  useActivityDaySession,
} from "./ActivityDayCalendar";
import type {
  ActivityCalendarPreferences,
  ActivityDaySession,
  ActivityReviewStatus,
} from "./ActivityDayCalendar";
import {
  ActivityReview,
  ActivityReviewHeader,
  reviewDayLine,
} from "./ActivityReviewList";
import { ActivitySourceIcon } from "./ActivitySourceIcon";
import type { DayLine } from "./day-review-logic";
import "./welcome-preview.css";
import type { CaptureModeCommand } from "./capture-modes";
import previewApps from "./preview-apps.json" with { type: "json" };
import { titlesNeedAccessibility } from "./title-capture-logic";
import { useDurationLabel } from "./use-duration-label";

type ActivityView =
  | { type: "loading" }
  | { type: "failed" }
  | { readId: number; snapshot: ActivityDaySnapshot; type: "ready" };

type ActivityCommand =
  | CaptureDetailsCommand
  | CaptureModeCommand["command"]
  | "activity_copy_text"
  | "activity_open_settings"
  | "activity_set_recording_status"
  | "time_entry_open_day_time";

type RunCommand = (
  command: ActivityCommand,
  args?: Record<string, unknown>,
  onSuccess?: () => void,
  onFailure?: () => void,
) => void;

const reportActivityError = (
  operation: (typeof DESKTOP_TELEMETRY_OPERATIONS)[
    "activityRead" | "activitySubscribe" | "activityUpdate"],
  code: (typeof DESKTOP_TELEMETRY_ERROR_CODES)[
    "eventSubscriptionFailed" | "invalidResponse" | "invokeFailed"],
  rejection?: unknown,
) => {
  // Fixed codes only: nothing about what was recorded leaves the window.
  reportDesktopError({
    code,
    operation,
    ...rejectionReason(rejection),
    window: DESKTOP_TELEMETRY_WINDOWS.activity,
  });
};

// The window never scrolls as a whole: the page scrolls below the strip the
// window is dragged by, where macOS draws the window buttons, so nothing
// passes under them and the sticky header stops below them.
const ActivityShell = ({ children }: React.PropsWithChildren) => (
  <main className="bg-background text-foreground flex h-dvh flex-col">
    <WindowDragRegion />
    <ScrollArea className="mt-7 min-h-0 flex-1">
      <div className="mx-auto flex max-w-5xl flex-col gap-6 px-6 pt-3 pb-8">
        {children}
      </div>
    </ScrollArea>
  </main>
);

const ErrorLine = ({ message }: { message: string }) => (
  <p className="text-destructive text-sm" role="alert">
    {message}
  </p>
);

const PREVIEW_DATE = "2026-10-08";

const ActivityWelcomePreview = ({
  snapshot,
}: {
  snapshot: ActivityDaySnapshot;
}) => {
  const t = useTranslations("activity");
  const locale = useLocale();
  const timeZone = Temporal.Now.timeZoneId();
  const startMs = Temporal.PlainDate.from(PREVIEW_DATE).toZonedDateTime({
    plainTime: "09:00",
    timeZone,
  }).epochMilliseconds;
  const matter = {
    id: "riverside-lease",
    name: t("welcomePreviewMatter"),
    reference: null,
    color: "--option-teal",
    clientName: null,
    signals: {
      lastWorkedAt: null,
      newlyAssignedAt: null,
      upcomingDeadline: null,
    },
    billableByDefault: true,
  };
  let cursor = startMs;
  const segments: TimedSegment[] = [];
  for (const { appIdentifier, appName, minutes } of previewApps) {
    const segmentStartMs = cursor;
    cursor += minutes * 60_000;
    segments.push({
      appIdentifier,
      appName,
      startMs: segmentStartMs,
      endMs: cursor,
      matterId: matter.id,
      document: null,
      windowTitle: null,
      browserHost: null,
      call: false,
    });
  }
  const newest = segments.at(-1);
  if (!newest) {
    return panic("The activity preview must contain sample apps");
  }
  return (
    <PreviewPane
      aria-hidden="true"
      inert
      data-activity-preview=""
      className="pointer-events-none w-full p-0 [&>div]:h-auto [&>div]:p-4"
    >
      <div className="flex flex-col gap-4">
        <DayCalendar
          ariaLabel={t("title")}
          columns={[
            {
              blocks: segments.map((segment) => ({
                accessibleLabel: segment.appName,
                endMs: segment.endMs,
                id: segment.appIdentifier,
                kind: "segment",
                startMs: segment.startMs,
                title: (
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ActivitySourceIcon
                      appIdentifier={segment.appIdentifier}
                      sourceAppVisuals={snapshot.sourceAppVisuals}
                    />
                    <TruncatedText hint={false} render={<bdi />}>
                      {segment.appName}
                    </TruncatedText>
                  </span>
                ),
                tone: {
                  color: matter.color,
                  matterId: matter.id,
                  type: "matter",
                },
              })),
              id: "activity",
              label: t("title"),
              rangeSelection: { type: "disabled" },
              type: "blocks",
            },
            {
              blocks: [
                {
                  accessibleLabel: matter.name,
                  endMs: cursor,
                  id: "entry",
                  kind: "entry",
                  startMs,
                  state: "suggestion",
                  onActivate: () =>
                    panic("Static activity previews cannot open suggestions"),
                  title: matter.name,
                  tone: {
                    color: matter.color,
                    matterId: matter.id,
                    type: "matter",
                  },
                },
              ],
              id: "entries",
              label: t("timeEntries"),
              rangeSelection: { type: "disabled" },
              type: "blocks",
            },
          ]}
          date={PREVIEW_DATE}
          granularity={15}
          hours={{ endHour: 10, startHour: 9 }}
          locale={locale}
          nowMs={startMs - 1}
          onSelectRange={() =>
            panic("Static activity previews cannot select ranges")
          }
          selection={null}
          timeZone={timeZone}
        />
        <div data-activity-preview-totals="">
          <AppTotals
            segments={segments}
            sourceAppVisuals={snapshot.sourceAppVisuals}
            sampleDuration={{
              identifier: newest.appIdentifier,
              durationMs: newest.endMs - newest.startMs - 60_000,
            }}
          />
        </div>
        <div
          data-activity-preview-matter=""
          className="flex flex-wrap items-center gap-2 rounded-xl border px-4 py-3 text-sm font-medium"
        >
          <MatterIcon matter={matter} className="size-4 shrink-0" />
          <bdi>{matter.name}</bdi>
          <span className="text-muted-foreground ms-auto text-sm font-normal tabular-nums">
            <Duration durationMs={cursor - startMs} />
          </span>
        </div>
      </div>
    </PreviewPane>
  );
};

type ActivityWelcomeProps = {
  onStart: () => void;
  onCommand: RunCommand;
  snapshot: ActivityDaySnapshot;
};

const ActivityWelcome = ({
  onStart,
  onCommand,
  snapshot,
}: ActivityWelcomeProps) => {
  const t = useTranslations("activity");
  const stored = useStoredFact();
  return (
    <section className="flex flex-col gap-4 rounded-2xl border p-6">
      <Heading level={2} variant="section">
        {t("welcomeTitle")}
      </Heading>
      <ActivityWelcomePreview snapshot={snapshot} />

      <ul className="text-muted-foreground flex flex-col gap-2 text-sm">
        <li className="flex items-start gap-2">
          <LockKeyholeIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0"
          />
          {stored}
        </li>
        <li className="flex items-start gap-2">
          <PauseIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t("disclosure.control")}
        </li>
      </ul>
      {/* The same facts, in the same words, as setup's Activity step. */}
      <Collapsible>
        {/* Its label lines up with the text above, not its box. */}
        <CollapsibleTrigger
          render={<Button className="-ms-3.5" size="touch" variant="muted" />}
        >
          {t("welcomeLearnMore")}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <ActivityDisclosure />
        </CollapsiblePanel>
      </Collapsible>
      <CaptureDetailsControl
        onCommand={onCommand}
        settings={snapshot}
        description="collapsed"
      />
      <div>
        <Button onClick={onStart}>{t("welcomeStart")}</Button>
      </div>
    </section>
  );
};

/** Saved activity that cannot be opened; recovery lives in the settings. */
const DeletionOnlyNotice = ({
  keyStatus,
  onOpenSettings,
}: {
  keyStatus: ActivityDaySnapshot["deletionStatus"];
  onOpenSettings: () => void;
}) => {
  const t = useTranslations("activity");
  return (
    <section className="flex flex-col gap-4 rounded-2xl border p-6">
      <div className="flex gap-3">
        <ShieldAlertIcon
          aria-hidden="true"
          className="text-destructive mt-0.5 size-4 shrink-0"
        />
        <p className="text-sm leading-relaxed">
          {t(DELETION_ONLY_NOTICE[keyStatus])}
        </p>
      </div>
      <div>
        <OpenSettingsButton onOpen={onOpenSettings} />
      </div>
    </section>
  );
};

const OpenSettingsButton = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslations("activity");
  return (
    <Button onClick={onOpen} variant="outline">
      <Settings2Icon aria-hidden="true" />
      {t("settings")}
    </Button>
  );
};

type DayContentProps = {
  /** Why titles are not recorded, or the day's one-time question about a
   * browser (`captureNotice`). */
  captureNotice: React.ReactNode;
  header: React.ReactNode;
  preferences: ActivityCalendarPreferences;
  onPreferencesChange: (preferences: ActivityCalendarPreferences) => void;
  onCommand: RunCommand;
  snapshot: ActivityDaySnapshot;
  session: ActivityDaySession;
  reviewVisible: boolean;
};

const DayContent = ({
  captureNotice,
  header,
  preferences,
  onPreferencesChange,
  onCommand,
  snapshot,
  session,
  reviewVisible,
}: DayContentProps) => {
  const t = useTranslations("activity");
  // One notice at a time: a stop comes first, since nothing else can change
  // while it lasts.
  let notice: React.ReactNode = captureNotice;
  if (snapshot.stoppedReason !== null) {
    notice = (
      <p role="status" className="bg-muted rounded-lg px-3 py-2 text-sm">
        {t("stoppedNotice", {
          reason: t(STOP_REASON_KEYS[snapshot.stoppedReason]),
        })}
        {snapshot.stoppedReason === "notAvailable"
          ? ` ${t("notAvailableHint")}`
          : null}
      </p>
    );
  }
  if (snapshot.unreadable && !reviewVisible) {
    return (
      <>
        {header}
        {notice}
        <p className="text-muted-foreground text-sm">{t("unreadableDay")}</p>
      </>
    );
  }
  // A day with nothing recorded still shows its grid: an entry can be drawn
  // on it, and today's fills in as work is recorded.
  return (
    <ActivityDayCalendar
      session={session}
      header={header}
      notice={notice}
      onCaptureCommand={onCommand}
      snapshot={snapshot}
      preferences={preferences}
      onPreferencesChange={onPreferencesChange}
      onCopy={(text, onSettled) =>
        onCommand(
          "activity_copy_text",
          { text },
          () => onSettled(true),
          () => onSettled(false),
        )
      }
    />
  );
};

type DayViewProps = {
  readId: number;
  snapshot: ActivityDaySnapshot;
  view: ActivityWindowView;
  /** Why titles are not recorded, or the browser question, shown under
   * either view's header while Activity is not stopped. */
  captureNotice: ReactNode;
  header: (line: { line: DayLine; onRetry: () => void }) => ReactNode;
  calendar: (header: ReactNode, session: ActivityDaySession) => ReactElement;
  onReviewStatusChange: (status: ActivityReviewStatus) => void;
  onOpenTimesheet: () => void;
  onOpenSettings: () => void;
};

/** The day in the chosen view, both views on the one review of the day, under
 * a header that knows its totals. */
const DayView = ({
  readId,
  snapshot,
  view,
  captureNotice,
  header,
  calendar,
  onReviewStatusChange,
  onOpenTimesheet,
  onOpenSettings,
}: DayViewProps): ReactElement => {
  const session = useActivityDaySession({
    readId,
    onOpenDayTime: onOpenTimesheet,
    onReviewStatusChange,
    snapshot,
  });
  const top = header({
    line: reviewDayLine(session, snapshot),
    onRetry: session.elsewhere.onRetry,
  });
  if (view === "calendar") {
    return calendar(top, session);
  }
  return (
    <>
      {top}
      <ActivityReview
        captureNotice={captureNotice}
        onOpenSettings={onOpenSettings}
        onOpenTimesheet={onOpenTimesheet}
        session={session}
        snapshot={snapshot}
      />
    </>
  );
};

const Duration = ({ durationMs }: { durationMs: number }) =>
  useDurationLabel()(durationMs);

type AppTotalsProps = {
  sampleDuration?: { identifier: string; durationMs: number };
  sourceAppVisuals: readonly ClipboardSourceAppVisual[];
  segments: readonly TimedSegment[];
};

const AppTotals = ({
  sampleDuration,
  segments,
  sourceAppVisuals,
}: AppTotalsProps) => {
  const t = useTranslations("activity");
  return (
    <section className="flex flex-col gap-2">
      <Heading level={3} variant="label">
        {t("byApp")}
      </Heading>
      <ul className="flex flex-col divide-y rounded-xl border">
        {appTotals(segments).map((app) => (
          <li
            className="flex items-center gap-3 px-4 py-2"
            key={app.identifier}
          >
            <ActivitySourceIcon
              appIdentifier={app.identifier}
              sourceAppVisuals={sourceAppVisuals}
            />
            <TruncatedText className="flex-1 text-sm" render={<bdi />}>
              {app.name}
            </TruncatedText>
            <span className="text-muted-foreground text-sm tabular-nums">
              {sampleDuration?.identifier === app.identifier ? (
                <span className="inline-grid">
                  <span
                    data-activity-preview-duration-before=""
                    className="col-start-1 row-start-1"
                  >
                    <Duration durationMs={sampleDuration.durationMs} />
                  </span>
                  <span
                    data-activity-preview-duration-after=""
                    className="col-start-1 row-start-1"
                  >
                    <Duration durationMs={app.durationMs} />
                  </span>
                </span>
              ) : (
                <Duration durationMs={app.durationMs} />
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
};

const useActivityDay = (
  date: string | null,
  setError: Dispatch<SetStateAction<string | null>>,
) => {
  const t = useTranslations("activity");
  const [view, setView] = useState<ActivityView>({ type: "loading" });
  const requestId = useRef(0);
  const errorRead = t("errorRead");

  useExternalSyncEffect(() => {
    let disposed = false;
    const readDay = () => {
      requestId.current += 1;
      const current = requestId.current;
      invoke<unknown>("activity_get_day", { date })
        .then((value) => {
          if (disposed || current !== requestId.current) {
            return undefined;
          }
          if (!isActivityDaySnapshot(value)) {
            reportActivityError(
              DESKTOP_TELEMETRY_OPERATIONS.activityRead,
              DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
            );
            setView((previousView) =>
              previousView.type === "ready" ? previousView : { type: "failed" },
            );
            setError(errorRead);
            return undefined;
          }
          setView({ readId: current, snapshot: value, type: "ready" });
          // Only the read's own error: a failed change still needs saying.
          setError((shown) => (shown === errorRead ? null : shown));
          return undefined;
        })
        .catch((error: unknown) => {
          if (
            disposed ||
            current !== requestId.current ||
            isAwaitingAccount(error)
          ) {
            return;
          }
          reportActivityError(
            DESKTOP_TELEMETRY_OPERATIONS.activityRead,
            DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
            error,
          );
          setView((previousView) =>
            previousView.type === "ready" ? previousView : { type: "failed" },
          );
          setError(errorRead);
        });
    };
    readDay();
    const stopListening = subscribeDesktopEvent({
      event: ACTIVITY_CHANGED_EVENT,
      handler: readDay,
      onError: (rejection) => {
        reportActivityError(
          DESKTOP_TELEMETRY_OPERATIONS.activitySubscribe,
          DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          rejection,
        );
      },
      onSubscribed: readDay,
    });
    return () => {
      disposed = true;
      stopListening();
    };
  }, [date, errorRead, setError]);

  return view;
};

const ActivityApp = () => {
  const t = useTranslations("activity");
  const [date, setDate] = useState<string | null>(null);
  const [errorMessage, setError] = useState<string | null>(null);
  const [reviewStatus, setReviewStatus] =
    useState<ActivityReviewStatus>("editing");
  const view = useActivityDay(date, setError);
  const browserQuestion = useBrowserQuestion();
  const [windowView, setWindowView] =
    useState<ActivityWindowView>(readStoredView);
  const chooseView = (next: ActivityWindowView) => {
    storeView(next);
    setWindowView(next);
  };
  const [preferences, setPreferences] = useState<ActivityCalendarPreferences>({
    granularity: 30,
  });
  const errorRead = t("errorRead");
  const tSettings = useTranslations("settings");
  // Every other command changes a setting.
  const commandError = (command: ActivityCommand) => {
    if (command === "activity_copy_text") {
      return t("errorCopy");
    }
    if (command === "time_entry_open_day_time") {
      return tSettings("errorOpenStellaWeb");
    }
    return t("errorUpdate");
  };

  const runCommand: RunCommand = (command, args, onSuccess, onFailure) => {
    setError(null);
    invoke(command, args ?? {})
      .then(() => {
        onSuccess?.();
        return undefined;
      })
      .catch((error: unknown) => {
        onFailure?.();
        reportActivityError(
          DESKTOP_TELEMETRY_OPERATIONS.activityUpdate,
          DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          error,
        );
        setError(commandError(command));
      });
  };
  const openSettings = () => runCommand("activity_open_settings");

  switch (view.type) {
    case "loading":
      return <main className="bg-background h-dvh" />;
    case "failed":
      return (
        <ActivityShell>
          <p className="text-muted-foreground text-sm" role="alert">
            {errorRead}
          </p>
        </ActivityShell>
      );
    case "ready":
      break;
    default:
      view satisfies never;
      return panic("Unhandled activity view");
  }

  const { snapshot } = view;
  // Without Accessibility no title is recorded, so a question about a
  // browser's titles waits until access is fixed.
  const captureNotice = titlesNeedAccessibility(snapshot) ? (
    <TitlesAccessStrip onCommand={runCommand} />
  ) : (
    <BrowserQuestion
      onCommand={runCommand}
      snapshot={snapshot}
      state={browserQuestion}
    />
  );
  const reviewVisible =
    reviewStatus !== "editing" ||
    snapshot.pendingBatch !== null ||
    snapshot.closedBatches?.some((batch) => batch.entries.length > 0) === true;
  if (snapshot.persistence === "initializing" && !reviewVisible) {
    // The store announces itself with a change event once it is open.
    return <main className="bg-background h-dvh" />;
  }
  if (snapshot.persistence === "deletionOnly" && !reviewVisible) {
    return (
      <ActivityShell>
        <DeletionOnlyNotice
          keyStatus={snapshot.deletionStatus}
          onOpenSettings={openSettings}
        />
        {errorMessage ? <ErrorLine message={errorMessage} /> : null}
      </ActivityShell>
    );
  }
  // The first open: nothing recorded yet and recording off. Once there is
  // history, the review shows it with a way to start again.
  if (
    snapshot.recordingStatus === "off" &&
    !reviewVisible &&
    snapshot.deletionStatus !== "pending" &&
    snapshot.segments.length === 0 &&
    snapshot.date === snapshot.today
  ) {
    return (
      <ActivityShell>
        <ActivityWelcome
          onCommand={runCommand}
          snapshot={snapshot}
          onStart={() =>
            runCommand("activity_set_recording_status", {
              status: "recording",
            })
          }
        />
        {errorMessage ? <ErrorLine message={errorMessage} /> : null}
      </ActivityShell>
    );
  }

  return (
    <ActivityShell>
      {errorMessage ? <ErrorLine message={errorMessage} /> : null}
      {snapshot.deletionStatus === "incompatible" ? (
        <ErrorLine message={t("incompatibleActivity")} />
      ) : null}
      <DayView
        key={snapshot.date}
        readId={view.readId}
        captureNotice={captureNotice}
        snapshot={snapshot}
        view={windowView}
        onReviewStatusChange={setReviewStatus}
        onOpenSettings={openSettings}
        onOpenTimesheet={() =>
          runCommand("time_entry_open_day_time", { date: snapshot.date })
        }
        header={(line) => (
          <ActivityReviewHeader
            navigationDisabled={reviewStatus === "submitting"}
            onNavigate={(next) =>
              setDate(next === snapshot.today ? null : next)
            }
            onOpenSettings={openSettings}
            onRecordingChange={(choice) =>
              runCommand("activity_set_recording_status", choice)
            }
            onViewChange={chooseView}
            snapshot={snapshot}
            line={line}
            view={windowView}
          />
        )}
        calendar={(header, session) => (
          <DayContent
            preferences={preferences}
            onPreferencesChange={setPreferences}
            reviewVisible={reviewVisible}
            session={session}
            captureNotice={captureNotice}
            header={header}
            onCommand={runCommand}
            snapshot={snapshot}
          />
        )}
      />
    </ActivityShell>
  );
};

export default ActivityApp;
