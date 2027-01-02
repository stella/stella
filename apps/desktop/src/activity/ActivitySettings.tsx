import { useRef, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic } from "better-result";
import { useFormatter, useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { ShieldAlertIcon } from "@stll/ui/icons";
import {
  List,
  ListEmpty,
  ListGroup,
  ListGroupAction,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemContent,
  ListItemDescription,
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";
import type { StatusTone } from "@stll/ui/list";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import {
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import { Skeleton } from "@stll/ui/skeleton";
import { Switch } from "@stll/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";

import type { DesktopMessages } from "../i18n/index";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { useSettingChanges } from "../shared/use-setting-changes";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  isAwaitingAccount,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { calendarDate, shiftDate } from "./activity-logic";
import { DELETION_ONLY_NOTICE } from "./activity-notices";
import { STOP_REASON_KEYS } from "./activity-outages";
import {
  ACTIVITY_CHANGED_EVENT,
  ACTIVITY_RETENTIONS,
  isActivityDeletionOutcome,
  isActivitySettingsSnapshot,
} from "./activity-types";
import type {
  ActivityAppExclusion,
  ActivityCalendarSource,
  ActivityDeletionOutcome,
  ActivityDeletionStatus,
  ActivityRetention,
  ActivitySettingsSnapshot,
} from "./activity-types";
import { TitlesAccessStrip } from "./ActivityCaptureDetails";
import type { CaptureDetailsCommand } from "./ActivityCaptureDetails";
import {
  ActivityRecordingActions,
  useRecordingPauseNote,
} from "./ActivityRecordingControl";
import { ActivityScopedExclusions } from "./ActivityScopedExclusions";
import { ActivitySourceIcon } from "./ActivitySourceIcon";
import {
  aiDraftsChoice,
  draftConsentSwitch,
  hasConsentToWithdraw,
} from "./billing-draft-logic";
import { useBillingDraftSettings } from "./billing-draft-settings";
import type { BillingDraftSettings } from "./billing-draft-settings";
import type { DraftConsentStatus } from "./billing-draft-transport";
import {
  CAPTURE_MODES,
  captureModeApps,
  captureModeCommands,
  effectiveCaptureMode,
  isBrowserApp,
  isPasswordManagerApp,
  titlesAvailable,
} from "./capture-modes";
import type { CaptureMode, CaptureModeCommand } from "./capture-modes";
import { DraftConsentRefused, useDraftConsentText } from "./DraftConsent";
import { MatterRulesSettings } from "./MatterRulesSettings";

type ActivitySettingsView =
  | { type: "loading" }
  | { type: "failed" }
  | { settings: ActivitySettingsSnapshot; type: "ready" };

type ActivityDialog =
  | { type: "closed" }
  | { date: string; type: "deleteDay" }
  | { type: "deleteAll" }
  | { days: number; type: "deleteOtherAccountHistory" }
  | { type: "eraseMissingKeyAll" }
  | { type: "eraseUnrecoverableOtherAccounts" }
  | { type: "eraseUnreadableAll" }
  | { app: ActivityAppExclusion; type: "excludeApp" };

type ActivitySettingsCommand =
  | CaptureDetailsCommand
  | CaptureModeCommand["command"]
  | "activity_delete_all"
  | "activity_delete_day"
  | "activity_delete_other_account_history"
  | "activity_exclude_app"
  | "activity_set_calendar_source"
  | "activity_set_detect_calls"
  | "activity_set_recording_status"
  | "activity_set_retention"
  | "activity_set_scoped_exclusion";

type RunCommand = (
  command: ActivitySettingsCommand,
  args?: Record<string, unknown>,
  onSuccess?: () => void,
  /** Told why, or null when another dialog or the page already says it;
   *  answers whether it shows the message, or the page does. */
  onFailure?: (message: string | null) => "shown" | "page",
) => void;

const CAPTURE_MODE_LABEL_KEYS = {
  titles: "captureModeTitles",
  appOnly: "captureModeAppOnly",
  nothing: "captureModeNothing",
} as const satisfies Record<CaptureMode, keyof DesktopMessages["activity"]>;

const RETENTION_LABEL_KEYS = {
  month: "retentionMonth",
  quarter: "retentionQuarter",
  week: "retentionWeek",
} as const satisfies Record<ActivityRetention, string>;

/** What a deletion says when a part stayed, by what makes it deletable. */
const KEPT_PART_KEYS = {
  newerDaysKept: "newerPartKept",
  unmergedDaysKept: "unmergedPartKept",
} as const satisfies Record<
  Exclude<ActivityDeletionOutcome, "deleted">,
  keyof DesktopMessages["activity"]
>;

const BLOCKED_DELETION_NOTICE = {
  available: "pendingActivityProtected",
  pending: "pendingActivityProtected",
  unavailable: "errorRead",
  keyMissing: "deletionOnly",
  unreadable: "unreadableEraseNotice",
  incompatible: "incompatibleActivity",
} as const satisfies Record<
  ActivityDeletionStatus,
  keyof DesktopMessages["activity"]
>;

const DELETION_FAILURES = [
  "incompatible",
  "keyMissing",
  "pendingBatch",
  "unavailable",
  "unreadable",
] as const;

type DeletionFailure = (typeof DELETION_FAILURES)[number];

/** The typed failure a deletion command rejected with, if any. */
function deletionFailure(error: unknown): DeletionFailure | null {
  if (typeof error !== "object" || error === null || !("type" in error)) {
    return null;
  }
  const { type } = error;
  return DELETION_FAILURES.find((failure) => failure === type) ?? null;
}

function reportSettingsError(
  operation: (typeof DESKTOP_TELEMETRY_OPERATIONS)[
    "activityRead" | "activitySubscribe" | "activityUpdate"],
  code: (typeof DESKTOP_TELEMETRY_ERROR_CODES)[
    "eventSubscriptionFailed" | "invalidResponse" | "invokeFailed"],
  rejection?: unknown,
) {
  // Fixed codes only: nothing about what was recorded leaves the window.
  reportDesktopError({
    code,
    operation,
    ...rejectionReason(rejection),
    window: DESKTOP_TELEMETRY_WINDOWS.main,
  });
}

function useActivitySettings(
  date: string | null,
  setError: Dispatch<SetStateAction<string | null>>,
) {
  const t = useTranslations("activity");
  const [view, setView] = useState<ActivitySettingsView>({ type: "loading" });
  const requestId = useRef(0);
  const errorRead = t("errorRead");

  useExternalSyncEffect(() => {
    let disposed = false;
    const fail = (
      code: (typeof DESKTOP_TELEMETRY_ERROR_CODES)[
        "invalidResponse" | "invokeFailed"],
      rejection?: unknown,
    ) => {
      reportSettingsError(
        DESKTOP_TELEMETRY_OPERATIONS.activityRead,
        code,
        rejection,
      );
      setView((previousView) =>
        previousView.type === "ready" ? previousView : { type: "failed" },
      );
      setError(errorRead);
    };
    const read = () => {
      requestId.current += 1;
      const current = requestId.current;
      invoke<unknown>("activity_get_settings", { date })
        .then((value) => {
          if (disposed || current !== requestId.current) {
            return undefined;
          }
          if (!isActivitySettingsSnapshot(value)) {
            fail(DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse);
            return undefined;
          }
          setView({ settings: value, type: "ready" });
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
          fail(DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed, error);
        });
    };
    read();
    const stopListening = subscribeDesktopEvent({
      event: ACTIVITY_CHANGED_EVENT,
      handler: read,
      onError: (rejection) => {
        reportSettingsError(
          DESKTOP_TELEMETRY_OPERATIONS.activitySubscribe,
          DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          rejection,
        );
      },
      onSubscribed: read,
    });
    return () => {
      disposed = true;
      stopListening();
    };
  }, [date, errorRead, setError]);

  return view;
}

const ErrorLine = ({ message }: { message: string }) => (
  <p className="text-destructive text-sm" role="alert">
    {message}
  </p>
);

type SettingsSectionProps = {
  onCommand: RunCommand;
  settings: ActivitySettingsSnapshot;
};

const CAPTURE_DETAILS_ROW_ID = "activity-capture-details";

const BROWSER_TITLES_MANAGED_ID =
  "activity-capture-modes-browser-titles-managed";

const PASSWORD_MANAGER_NOTE_ID = "activity-capture-modes-password-managers";

/** Why one app's titles cannot be chosen, when the list says so. */
const titlesUnavailableNoteId = (
  settings: ActivitySettingsSnapshot,
  identifier: string,
): string | undefined => {
  if (!settings.captureDetails) {
    return "activity-capture-modes-details-off";
  }
  if (isPasswordManagerApp(identifier)) {
    return PASSWORD_MANAGER_NOTE_ID;
  }
  return titlesAvailable(settings, identifier)
    ? undefined
    : BROWSER_TITLES_MANAGED_ID;
};

/** Why details are not recorded although the setting is on, under its row:
 * the Activity window's own strip when Accessibility access is missing. */
const DetailsAccessFooter = ({
  access,
  onCommand,
}: {
  access: ActivitySettingsSnapshot["detailsAccess"];
  onCommand: RunCommand;
}) => {
  const t = useTranslations("activity");
  // Under managed policy the row itself says details are off.
  switch (access) {
    case "disabled":
    case "ready":
    case "managed":
      return null;
    case "accessibilityRequired":
      return <TitlesAccessStrip onCommand={onCommand} />;
    case "unavailable":
      return (
        <p className="text-muted-foreground text-xs">
          {t("detailsUnavailable")}
        </p>
      );
    default:
      access satisfies never;
      return panic("Unhandled activity details access");
  }
};

const RecordingSettings = ({ onCommand, settings }: SettingsSectionProps) => {
  const t = useTranslations("activity");
  const detectCallsIds = settingsRowIds("activity-detect-calls");
  const calendarIds = settingsRowIds("activity-calendar-events");
  const captureDetailsIds = settingsRowIds(CAPTURE_DETAILS_ROW_ID);
  return (
    <SettingsSection>
      <RecordingStatusRow onCommand={onCommand} settings={settings} />
      <SettingsRow
        description={t("detectCallsDescription")}
        id="activity-detect-calls"
        interaction="label"
        title={t("detectCalls")}
      >
        <Switch
          aria-describedby={detectCallsIds.description}
          aria-labelledby={detectCallsIds.label}
          id={detectCallsIds.control}
          checked={settings.detectCalls}
          onCheckedChange={(enabled) =>
            onCommand("activity_set_detect_calls", { enabled })
          }
        />
      </SettingsRow>
      <SettingsRow
        description={t("calendarEventsDescription")}
        id="activity-calendar-events"
        interaction="label"
        title={t("calendarEvents")}
      >
        <Switch
          aria-describedby={calendarIds.description}
          aria-labelledby={calendarIds.label}
          id={calendarIds.control}
          checked={settings.calendarSource !== "off"}
          onCheckedChange={(enabled) =>
            onCommand("activity_set_calendar_source", {
              source: enabled ? "microsoft365" : "off",
            } satisfies { source: ActivityCalendarSource })
          }
        />
      </SettingsRow>
      {/* Managed policy leaves nothing to choose; the row says who decided. */}
      {settings.detailsAccess === "managed" ? (
        <SettingsRow
          description={t("detailsManaged")}
          id={CAPTURE_DETAILS_ROW_ID}
          title={t("captureDetails")}
        />
      ) : (
        <SettingsRow
          description={t(
            settings.captureDetails
              ? "captureDetailsDescription"
              : "captureDetailsOffDescription",
          )}
          footer={
            <DetailsAccessFooter
              access={settings.detailsAccess}
              onCommand={onCommand}
            />
          }
          id={CAPTURE_DETAILS_ROW_ID}
          interaction="label"
          title={t("captureDetails")}
        >
          <Switch
            aria-describedby={captureDetailsIds.description}
            aria-labelledby={captureDetailsIds.label}
            id={captureDetailsIds.control}
            checked={settings.captureDetails}
            onCheckedChange={(enabled) =>
              onCommand("activity_set_capture_details", { enabled })
            }
          />
        </SettingsRow>
      )}
      {/* stella AI drafts send the titles recorded above, so they follow. */}
      <BillingDraftConsentSettings />
    </SettingsSection>
  );
};

/** What the recording row says: its state, as a dot and a word, and the one
 *  fact that goes with it. */
type RecordingStatus = {
  label: string;
  note: string | null;
  tone: StatusTone;
};

const useRecordingStatus = (
  settings: ActivitySettingsSnapshot,
): RecordingStatus => {
  const t = useTranslations("activity");
  const pauseNote = useRecordingPauseNote(settings);
  if (settings.stoppedReason !== null) {
    return {
      label: t("notRecording"),
      note: t(STOP_REASON_KEYS[settings.stoppedReason]),
      tone: "destructive",
    };
  }
  if (settings.recordingStatus === "paused") {
    return { label: t("paused"), note: pauseNote, tone: "warning" };
  }
  return {
    label: t("recording"),
    note: t(settings.persistence === "memoryOnly" ? "memoryOnly" : "encrypted"),
    tone: "success",
  };
};

/** The page's first row: whether Activity records now, with pause and resume
 *  as its control. Nothing before Activity is set up. */
const RecordingStatusRow = ({ onCommand, settings }: SettingsSectionProps) => {
  const status = useRecordingStatus(settings);
  if (settings.recordingStatus === "off") {
    return null;
  }
  return (
    <SettingsRow
      description={
        status.note === null ? null : <span role="status">{status.note}</span>
      }
      id="activity-recording"
      title={
        <ListItemStatus
          className="text-foreground text-sm font-medium"
          tone={status.tone}
        >
          {status.label}
        </ListItemStatus>
      }
    >
      <ActivityRecordingActions
        onChange={(choice) =>
          onCommand("activity_set_recording_status", choice)
        }
        state={settings}
      />
    </SettingsRow>
  );
};

type CaptureModeListProps = SettingsSectionProps & {
  onDateChange: (date: string) => void;
  onExclude: (app: ActivityAppExclusion) => void;
};

/**
 * What is recorded per app, in words: the chosen day's apps and every app
 * with a saved choice, each with one segmented choice written from the
 * saved lists. It is the only per-app list, so the saved lists never show
 * twice. The day's deletion sits with the other deletions under History.
 */
const CaptureModeList = ({
  onCommand,
  onDateChange,
  onExclude,
  settings,
}: CaptureModeListProps) => {
  const t = useTranslations("activity");
  const format = useFormatter();
  const locale = useLocale();
  // Apps changed here stay listed until another day is chosen, even once
  // their last saved choice is undone.
  const [kept, setKept] = useState<ActivityAppExclusion[]>([]);
  const days: string[] = [];
  for (
    let day = settings.latestDate;
    day >= settings.earliestDate;
    day = shiftDate(day, -1)
  ) {
    days.push(day);
  }
  if (!days.includes(settings.date)) {
    days.push(settings.date);
  }
  const apps = captureModeApps(settings.apps, settings, locale, [
    ...settings.scopedExclusions.map(({ app }) => app),
    ...kept,
  ]);
  // Each listed app's mode as read; a choice shows on its row at once.
  const {
    change,
    saving,
    values: modes,
  } = useSettingChanges<ReadonlyMap<string, CaptureMode>, string>(
    new Map(
      apps.map(({ identifier }) => [
        identifier,
        effectiveCaptureMode(settings, identifier),
      ]),
    ),
    { version: settings },
  );
  const keep = (app: ActivityAppExclusion) =>
    setKept((previous) =>
      previous.some(({ identifier }) => identifier === app.identifier)
        ? previous
        : [...previous, app],
    );
  const choose = (app: ActivityAppExclusion, target: CaptureMode) => {
    // Every choice is worked out from the stored lists, so one made while
    // this row still saves would undo or race it: it is ignored instead.
    if (saving(app.identifier)) {
      return;
    }
    if (target === "nothing") {
      keep(app);
      onExclude(app);
      return;
    }
    const [first, ...rest] = captureModeCommands(settings, app, target);
    if (first === undefined) {
      return;
    }
    keep(app);
    // One at a time and in order, stopping at the first refusal.
    const send = (
      next: CaptureModeCommand,
      remaining: CaptureModeCommand[],
      settle: (taken: boolean) => void,
    ) => {
      onCommand(
        next.command,
        next.args,
        () => {
          const [following, ...after] = remaining;
          if (following === undefined) {
            settle(true);
            return;
          }
          send(following, after, settle);
        },
        () => {
          settle(false);
          return "page";
        },
      );
    };
    change(
      app.identifier,
      (shown) => new Map(shown).set(app.identifier, target),
      async () =>
        await new Promise<boolean>((resolve) => {
          send(first, rest, resolve);
        }),
    );
  };
  const captureModes = (
    <ListGroup aria-labelledby="activity-capture-modes-label">
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle id="activity-capture-modes-label">
            {t("captureModesTitle")}
          </ListGroupTitle>
        </ListGroupHeading>
        <ListGroupAction>
          <Select
            onValueChange={(day) => {
              if (typeof day === "string") {
                setKept([]);
                onDateChange(day);
              }
            }}
            value={settings.date}
          >
            <SelectTrigger aria-label={t("dayNavigation")} className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {days.map((day) => (
                <SelectItem key={day} value={day}>
                  {day === settings.today
                    ? t("today")
                    : format.dateTime(calendarDate(day), {
                        dateStyle: "long",
                      })}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </ListGroupAction>
      </ListGroupHeader>
      <List aria-labelledby="activity-capture-modes-label">
        {apps.length === 0 ? <ListEmpty>{t("empty")}</ListEmpty> : null}
        {apps.map((app) => (
          <CaptureModeRow
            app={app}
            key={app.identifier}
            mode={
              modes.get(app.identifier) ??
              effectiveCaptureMode(settings, app.identifier)
            }
            onChoose={(target) => choose(app, target)}
            settings={settings}
          />
        ))}
      </List>
      <CaptureModeNotes apps={apps} settings={settings} />
    </ListGroup>
  );
  return (
    <>
      {captureModes}
      <ActivityScopedExclusions
        apps={apps}
        date={settings.date}
        onSetRule={(rule, enabled, onSuccess, onFailure) =>
          onCommand(
            "activity_set_scoped_exclusion",
            { app: rule.app, keyword: rule.keyword, enabled },
            onSuccess,
            () => {
              onFailure();
              return "page";
            },
          )
        }
        rules={settings.scopedExclusions}
      />
    </>
  );
};

/** The quiet lines under the per-app list: why titles cannot be chosen,
 *  and what browsers and password managers keep. Each is said only where a
 *  listed app needs it. */
const CaptureModeNotes = ({
  apps,
  settings,
}: {
  apps: readonly ActivityAppExclusion[];
  settings: ActivitySettingsSnapshot;
}) => {
  const t = useTranslations("activity");
  const browsers = apps.some((app) => isBrowserApp(settings, app.identifier));
  const notes = [
    settings.captureDetails
      ? null
      : {
          id: "activity-capture-modes-details-off",
          text: t(
            settings.detailsAccess === "managed"
              ? "detailsManaged"
              : "captureModesDetailsOff",
          ),
        },
    // Managed policy leaves no browser titles to choose; the note says who
    // decided.
    browsers && settings.browserTitlesManaged && settings.captureDetails
      ? { id: BROWSER_TITLES_MANAGED_ID, text: t("browserTitlesManaged") }
      : null,
    browsers ? { id: undefined, text: t("browserPrivacyNote") } : null,
    settings.captureDetails &&
    apps.some((app) => isPasswordManagerApp(app.identifier))
      ? { id: PASSWORD_MANAGER_NOTE_ID, text: t("passwordManagerNote") }
      : null,
  ].filter((note) => note !== null);
  if (notes.length === 0) {
    return null;
  }
  return (
    <div className="text-muted-foreground flex flex-col gap-1 px-1 text-xs text-pretty">
      {notes.map(({ id, text }) => (
        <p id={id} key={text}>
          {text}
        </p>
      ))}
    </div>
  );
};

type CaptureModeRowProps = {
  app: ActivityAppExclusion;
  /** The mode shown: the one read, or one just chosen. */
  mode: CaptureMode;
  onChoose: (target: CaptureMode) => void;
  settings: ActivitySettingsSnapshot;
};

const CaptureModeRow = ({
  app,
  mode,
  onChoose,
  settings,
}: CaptureModeRowProps) => {
  const t = useTranslations("activity");
  const browser = isBrowserApp(settings, app.identifier);
  return (
    <ListItem>
      {/* One line while the name keeps its minimum width beside the choice;
       * the choice wraps under the name only when the row is too narrow,
       * so the width decides, whatever the locale. A 16px icon instead of
       * the 32px tile leaves the name room in the 480px window. */}
      <div className="flex w-full flex-wrap items-center justify-end gap-x-2 gap-y-2">
        <div className="flex min-w-0 grow basis-20 items-center gap-2">
          <ActivitySourceIcon
            appIdentifier={app.identifier}
            sourceAppVisuals={settings.sourceAppVisuals}
          />
          <ListItemContent>
            <ListItemTitle title={app.name}>{app.name}</ListItemTitle>
            {browser ? (
              <ListItemDescription>
                {t("captureModeBrowser")}
              </ListItemDescription>
            ) : null}
            {isPasswordManagerApp(app.identifier) ? (
              <ListItemDescription>
                {t("captureModePasswordManager")}
              </ListItemDescription>
            ) : null}
          </ListItemContent>
        </div>
        <ToggleGroup<CaptureMode>
          aria-describedby={titlesUnavailableNoteId(settings, app.identifier)}
          aria-label={t("captureModeLabel", { name: app.name })}
          onValueChange={(next) => {
            // Pressing the chosen item again empties the group; it still
            // confirms that choice, which keeps an undecided browser's
            // "app only" as made.
            const chosen = next[0] ?? mode;
            if (chosen !== "nothing" || mode !== "nothing") {
              onChoose(chosen);
            }
          }}
          size="default"
          value={[mode]}
        >
          {CAPTURE_MODES.map((option) => (
            <ToggleGroupItem<CaptureMode>
              disabled={
                option === "titles" &&
                !titlesAvailable(settings, app.identifier)
              }
              key={option}
              value={option}
            >
              {t(
                browser && option === "titles"
                  ? "captureModeBrowserTitles"
                  : CAPTURE_MODE_LABEL_KEYS[option],
              )}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
    </ListItem>
  );
};

type HistorySettingsProps = SettingsSectionProps & {
  deletionDisabled: boolean;
  onDeleteAll: () => void;
  onDeleteDay: () => void;
  otherAccountHistory: ReactNode;
};

/**
 * How long activity is kept and every deletion, last on the page: the
 * chosen day's, all of it, and other accounts' history. Each row names what
 * it deletes; its button says only Delete and is named in full for
 * assistive technology.
 */
const HistorySettings = ({
  deletionDisabled,
  onCommand,
  onDeleteAll,
  onDeleteDay,
  otherAccountHistory,
  settings,
}: HistorySettingsProps) => {
  const t = useTranslations("activity");
  const tClipboard = useTranslations("clipboardSettings");
  const format = useFormatter();
  const retentionIds = settingsRowIds("activity-retention");
  const blockedReason = t(BLOCKED_DELETION_NOTICE[settings.deletionStatus]);
  const unreadable = settings.deletionStatus === "unreadable";
  return (
    <SettingsSection title={tClipboard("history")}>
      <SettingsRow id="activity-retention" title={t("retention")}>
        <Select
          onValueChange={(retention) => {
            onCommand("activity_set_retention", { retention });
          }}
          value={settings.retention}
        >
          <SelectTrigger aria-labelledby={retentionIds.label} className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {ACTIVITY_RETENTIONS.map((retention) => (
              <SelectItem key={retention} value={retention}>
                {t(RETENTION_LABEL_KEYS[retention])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </SettingsRow>
      <SettingsRow
        title={t("dayActivity", {
          date: format.dateTime(calendarDate(settings.date), {
            dateStyle: "long",
          }),
        })}
      >
        <Button
          aria-label={t("deleteDay")}
          disabled={deletionDisabled}
          disabledReason={blockedReason}
          onClick={onDeleteDay}
          variant="outline"
        >
          {t("delete")}
        </Button>
      </SettingsRow>
      <SettingsRow
        description={
          deletionDisabled && settings.deletionStatus !== "incompatible"
            ? blockedReason
            : null
        }
        title={t("allActivity")}
      >
        <Button
          aria-label={unreadable ? undefined : t("deleteAll")}
          disabled={deletionDisabled && !unreadable}
          disabledReason={blockedReason}
          onClick={onDeleteAll}
          variant="outline"
        >
          {unreadable ? t("unreadableEraseAction") : t("delete")}
        </Button>
      </SettingsRow>
      {otherAccountHistory}
    </SettingsSection>
  );
};

type OtherAccountHistoryProps = {
  days: number;
  onDelete: () => void;
  disabledReason: string | undefined;
};

/** Saved days other accounts left on this computer, as a row; none when
 *  there are none. */
const OtherAccountHistory = ({
  days,
  onDelete,
  disabledReason,
}: OtherAccountHistoryProps) => {
  const t = useTranslations("activity");
  if (days === 0) {
    return null;
  }
  return (
    <SettingsRow
      description={t("otherAccountHistory", { days })}
      title={t("otherAccounts")}
    >
      <Button
        aria-label={t("deleteOtherAccountHistory")}
        disabled={disabledReason !== undefined}
        disabledReason={disabledReason}
        onClick={onDelete}
        variant="outline"
      >
        {t("delete")}
      </Button>
    </SettingsRow>
  );
};

type DeletionOnlyNoticeProps = {
  onErase: () => void;
  keyStatus: ActivityDeletionStatus;
};

const DeletionOnlyNotice = ({
  onErase,
  keyStatus,
}: DeletionOnlyNoticeProps) => {
  const t = useTranslations("activity");
  return (
    <section className="flex flex-col gap-4 rounded-2xl border p-4">
      <div className="flex gap-3">
        <ShieldAlertIcon
          aria-hidden="true"
          className="text-destructive mt-0.5 size-4 shrink-0"
        />
        <p className="text-sm leading-relaxed">
          {t(DELETION_ONLY_NOTICE[keyStatus])}
        </p>
      </div>
      {keyStatus === "keyMissing" || keyStatus === "unreadable" ? (
        <div>
          <Button onClick={onErase} variant="destructive">
            {keyStatus === "unreadable"
              ? t("unreadableEraseAction")
              : t("deleteAll")}
          </Button>
        </div>
      ) : null}
    </section>
  );
};

type ActivityDialogViewProps = {
  deletionStatus: ActivityDeletionStatus;
  dialog: ActivityDialog;
  sourceAppVisuals: ActivitySettingsSnapshot["sourceAppVisuals"];
  onClose: () => void;
  onCommand: RunCommand;
};

const ActivityDialogView = ({
  deletionStatus,
  dialog,
  sourceAppVisuals,
  onClose,
  onCommand,
}: ActivityDialogViewProps) => {
  const t = useTranslations("activity");
  const format = useFormatter();
  const run = async (
    command: ActivitySettingsCommand,
    args: Record<string, unknown>,
  ) =>
    await new Promise<DestructiveConfirmOutcome>((resolve) => {
      onCommand(
        command,
        args,
        () => resolve("done"),
        (message) => {
          resolve(message === null ? "keep-open" : { type: "failed", message });
          return "shown";
        },
      );
    });
  const shared = {
    cancelLabel: t("cancel"),
    describeFailure: () => t("errorUpdate"),
    onOpenChange: (open: boolean) => {
      if (!open) {
        onClose();
      }
    },
    open: true,
  };
  if (deletionStatus === "incompatible") {
    return null;
  }
  switch (dialog.type) {
    case "closed":
      return null;
    case "deleteDay":
      return (
        <DestructiveConfirm
          {...shared}
          confirmLabel={t("deleteDay")}
          key={dialog.type}
          description={t("deleteDayConfirmation", {
            date: format.dateTime(calendarDate(dialog.date), {
              dateStyle: "long",
            }),
          })}
          onConfirm={async () =>
            await run("activity_delete_day", { date: dialog.date })
          }
          title={t("deleteDay")}
        />
      );
    case "excludeApp":
      return (
        <DestructiveConfirm
          {...shared}
          key={dialog.type}
          confirmLabel={t("deleteHistory")}
          description={t("excludeAppConfirmation", { name: dialog.app.name })}
          onConfirm={async () =>
            await run("activity_exclude_app", {
              ...dialog.app,
              history: "delete",
            })
          }
          alternative={{
            label: t("keepHistory"),
            onConfirm: async () =>
              await run("activity_exclude_app", {
                ...dialog.app,
                history: "keep",
              }),
          }}
          title={
            <span className="flex items-center gap-2">
              <ActivitySourceIcon
                appIdentifier={dialog.app.identifier}
                sourceAppVisuals={sourceAppVisuals}
              />
              {t("excludeApp", { name: dialog.app.name })}
            </span>
          }
        />
      );
    case "deleteOtherAccountHistory":
      return (
        <DestructiveConfirm
          {...shared}
          confirmLabel={t("deleteOtherAccountHistory")}
          key={dialog.type}
          description={t("deleteOtherAccountHistoryConfirmation", {
            days: dialog.days,
          })}
          onConfirm={async () =>
            await run("activity_delete_other_account_history", {
              recovery: "preserve",
            })
          }
          title={t("deleteOtherAccountHistory")}
        />
      );
    case "eraseMissingKeyAll":
      return (
        <DestructiveConfirm
          {...shared}
          confirmLabel={t("deleteAll")}
          key={dialog.type}
          description={t("missingKeyEraseConfirmation")}
          onConfirm={async () =>
            await run("activity_delete_all", { recovery: "discardMissingKey" })
          }
          title={t("deleteAll")}
        />
      );
    case "eraseUnreadableAll":
      return (
        <DestructiveConfirm
          {...shared}
          confirmLabel={t("unreadableEraseAction")}
          key={dialog.type}
          description={t("unreadableEraseConfirmation")}
          onConfirm={async () =>
            await run("activity_delete_all", { recovery: "discardUnreadable" })
          }
          title={t("unreadableEraseAction")}
        />
      );
    case "eraseUnrecoverableOtherAccounts":
      return (
        <DestructiveConfirm
          {...shared}
          confirmLabel={t("deleteOtherAccountHistory")}
          key={dialog.type}
          description={t("unrecoverableOtherHistoryConfirmation")}
          onConfirm={async () =>
            await run("activity_delete_other_account_history", {
              recovery: "discardUnrecoverable",
            })
          }
          title={t("deleteOtherAccountHistory")}
        />
      );
    case "deleteAll":
      return (
        <DestructiveConfirm
          {...shared}
          confirmLabel={t("deleteAll")}
          key={dialog.type}
          description={t("deleteAllConfirmation")}
          onConfirm={async () =>
            await run("activity_delete_all", { recovery: "preserve" })
          }
          title={t("deleteAll")}
        />
      );
    default:
      dialog satisfies never;
      return panic("Unhandled activity dialog");
  }
};

/** Holds the Activity tab's shape while its access or settings load: the
 *  recording section's rows, then the per-app list. */
export const ActivitySettingsSkeleton = () => (
  <div aria-busy="true" className="flex flex-col gap-6">
    <Skeleton className="h-72 rounded-xl" />
    <Skeleton className="h-44 rounded-xl" />
  </div>
);

/**
 * The Settings window's Activity tab: every activity setting, exclusions,
 * deletion and recovery. It reads `activity_get_settings`, never the day
 * timeline, and reads again on every activity change.
 */
export const ActivitySettingsPane = () => {
  const t = useTranslations("activity");
  const tClipboard = useTranslations("clipboardSettings");
  const [date, setDate] = useState<string | null>(null);
  const [errorMessage, setError] = useState<string | null>(null);
  const [noticeMessage, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<ActivityDialog>({ type: "closed" });
  const view = useActivitySettings(date, setError);

  const runCommand: RunCommand = (command, args, onSuccess, onFailure) => {
    const commandArgs = args ?? {};
    const fail = (message: string) => {
      if (onFailure?.(message) !== "shown") {
        setError(message);
      }
    };
    const deletionStatus =
      view.type === "ready" ? view.settings.deletionStatus : "unavailable";
    const confirmedRecoveryErase =
      (command === "activity_delete_all" &&
        (commandArgs["recovery"] === "discardMissingKey" ||
          commandArgs["recovery"] === "discardUnreadable")) ||
      (command === "activity_delete_other_account_history" &&
        commandArgs["recovery"] === "discardUnrecoverable");
    const inactiveRecoveryPreflight =
      command === "activity_delete_other_account_history" &&
      commandArgs["recovery"] === "preserve" &&
      (deletionStatus === "keyMissing" || deletionStatus === "unreadable");
    if (
      deletionStatus !== "available" &&
      !confirmedRecoveryErase &&
      !inactiveRecoveryPreflight &&
      (command === "activity_delete_day" ||
        command === "activity_delete_all" ||
        command === "activity_delete_other_account_history" ||
        (command === "activity_exclude_app" &&
          commandArgs["history"] === "delete"))
    ) {
      fail(t(BLOCKED_DELETION_NOTICE[deletionStatus]));
      return;
    }
    setError(null);
    setNotice(null);
    invoke<unknown>(command, commandArgs)
      .then((outcome) => {
        if (isActivityDeletionOutcome(outcome) && outcome !== "deleted") {
          setNotice(t(KEPT_PART_KEYS[outcome]));
        }
        onSuccess?.();
        return undefined;
      })
      .catch((error: unknown) => {
        reportSettingsError(
          DESKTOP_TELEMETRY_OPERATIONS.activityUpdate,
          DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          error,
        );
        const failure = deletionFailure(error);
        switch (failure) {
          case "incompatible":
            onFailure?.(null);
            setDialog({ type: "closed" });
            setError(t("incompatibleActivity"));
            return;
          case "keyMissing":
          case "unreadable":
            if (command === "activity_delete_other_account_history") {
              onFailure?.(null);
              setDialog({ type: "eraseUnrecoverableOtherAccounts" });
              return;
            }
            if (
              command === "activity_delete_all" ||
              // The damaged day may be one the page cannot show.
              (command === "activity_exclude_app" && failure === "unreadable")
            ) {
              onFailure?.(null);
              setDialog({
                type:
                  failure === "unreadable"
                    ? "eraseUnreadableAll"
                    : "eraseMissingKeyAll",
              });
              return;
            }
            fail(
              t(
                failure === "unreadable"
                  ? "unreadableEraseNotice"
                  : "deletionOnly",
              ),
            );
            return;
          case "pendingBatch":
            fail(t("pendingActivityProtected"));
            return;
          case "unavailable":
            // Excluding an app also saves a setting: what failed is a change.
            fail(
              t(
                command === "activity_exclude_app"
                  ? "errorUpdate"
                  : "errorRead",
              ),
            );
            return;
          case null:
            fail(t("errorUpdate"));
            return;
          default:
            failure satisfies never;
            panic("Unhandled activity deletion failure");
        }
      });
  };

  switch (view.type) {
    case "loading":
      return <ActivitySettingsSkeleton />;
    case "failed":
      return <ErrorLine message={t("errorRead")} />;
    case "ready":
      break;
    default:
      view satisfies never;
      return panic("Unhandled activity settings view");
  }

  const { settings } = view;
  if (settings.persistence === "initializing") {
    // The store announces itself with a change event once it is open.
    return <ActivitySettingsSkeleton />;
  }
  const deletionDisabled = settings.deletionStatus !== "available";
  const otherAccountHistory = (
    <OtherAccountHistory
      days={settings.otherAccountHistoryDays}
      disabledReason={
        deletionDisabled &&
        settings.deletionStatus !== "keyMissing" &&
        settings.deletionStatus !== "unreadable"
          ? t(BLOCKED_DELETION_NOTICE[settings.deletionStatus])
          : undefined
      }
      onDelete={() =>
        setDialog({
          days: settings.otherAccountHistoryDays,
          type: "deleteOtherAccountHistory",
        })
      }
    />
  );
  const dialogView = (
    <ActivityDialogView
      deletionStatus={settings.deletionStatus}
      dialog={dialog}
      sourceAppVisuals={settings.sourceAppVisuals}
      onClose={() => setDialog({ type: "closed" })}
      onCommand={runCommand}
    />
  );
  const notice = noticeMessage ? (
    <p
      className="text-muted-foreground text-sm"
      data-activity-newer-part-kept=""
    >
      {noticeMessage}
    </p>
  ) : null;
  if (settings.persistence === "deletionOnly") {
    return (
      <div className="flex flex-col gap-6">
        <DeletionOnlyNotice
          keyStatus={settings.deletionStatus}
          onErase={() =>
            setDialog({
              type:
                settings.deletionStatus === "unreadable"
                  ? "eraseUnreadableAll"
                  : "eraseMissingKeyAll",
            })
          }
        />
        {settings.otherAccountHistoryDays > 0 || notice ? (
          <SettingsSection title={tClipboard("history")}>
            {otherAccountHistory}
            {notice}
          </SettingsSection>
        ) : null}
        {errorMessage ? <ErrorLine message={errorMessage} /> : null}
        {dialogView}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {errorMessage ? <ErrorLine message={errorMessage} /> : null}
      {settings.deletionStatus === "incompatible" ? (
        <ErrorLine message={t("incompatibleActivity")} />
      ) : null}
      <RecordingSettings onCommand={runCommand} settings={settings} />
      <CaptureModeList
        onCommand={runCommand}
        onDateChange={(next) => setDate(next === settings.today ? null : next)}
        onExclude={(app) => setDialog({ app, type: "excludeApp" })}
        settings={settings}
      />
      <MatterRulesSettings date={settings.date} />
      <HistorySettings
        deletionDisabled={deletionDisabled}
        onCommand={runCommand}
        onDeleteAll={() =>
          setDialog({
            type:
              settings.deletionStatus === "unreadable"
                ? "eraseUnreadableAll"
                : "deleteAll",
          })
        }
        onDeleteDay={() =>
          setDialog({ date: settings.date, type: "deleteDay" })
        }
        otherAccountHistory={otherAccountHistory}
        settings={settings}
      />
      {notice}
      {dialogView}
    </div>
  );
};

/**
 * Consent to stella AI drafts, kept on the server, as one row: what drafts
 * do, what a draft sends on hover or focus, and a switch that gives or
 * withdraws it.
 * Withdrawing stays possible whenever consent exists, even where the firm
 * has drafting off; it applies in this window at once and is sent again
 * until the server confirms it. The row is always there: while the settings
 * are read, or where the choice does not apply, it is greyed out and says so.
 */
const BillingDraftConsentSettings = () => {
  const t = useTranslations("activity");
  const { settings, setConsent, setPreference } = useBillingDraftSettings(true);
  const ids = settingsRowIds(AI_DRAFTS_ROW_ID);
  if (settings.type !== "ready" || aiDraftsChoice(settings) === "notOffered") {
    return (
      <SettingsRow
        description={t(lockedDraftsLine(settings))}
        disabled
        id={AI_DRAFTS_ROW_ID}
        title={t("billingDraftsTitle")}
      >
        <Switch
          aria-describedby={ids.description}
          aria-labelledby={ids.label}
          checked={false}
          disabled
          id={ids.control}
        />
      </SettingsRow>
    );
  }
  const managed = settings.policy === "managedOff";
  const { consent, preference } = settings;
  const { checked, disabled } = draftConsentSwitch(consent);
  return (
    <>
      <SettingsRow
        description={
          <BillingDraftsLine
            // Managed policy and a withdrawal on its way send nothing more.
            sends={!managed && !isWithdrawing(consent)}
            text={t(
              managed && consent === "granted"
                ? "billingDraftsManaged"
                : draftsLine(consent),
            )}
          />
        }
        footer={
          consent === "grant-refused" ? (
            <div className="text-xs">
              <DraftConsentRefused />
            </div>
          ) : null
        }
        // The text holds what a draft sends, so a press on it gives no
        // consent: only the switch does.
        id={AI_DRAFTS_ROW_ID}
        title={t("billingDraftsTitle")}
      >
        {consent === "withdrawal-unconfirmed" ? (
          <Button
            onClick={() => {
              void setConsent("revoked");
            }}
            variant="outline"
          >
            {t("retry")}
          </Button>
        ) : null}
        <Switch
          aria-describedby={ids.description}
          aria-labelledby={ids.label}
          checked={checked}
          disabled={disabled}
          id={ids.control}
          onCheckedChange={(enabled) => {
            void setConsent(enabled ? "granted" : "revoked");
          }}
        />
      </SettingsRow>
      {preference === null || !hasConsentToWithdraw(consent) ? null : (
        <SettingsRow
          depth="nested"
          description={<bdi>{preference}</bdi>}
          title={t("billingDraftsPreference")}
        >
          <Button
            onClick={() => {
              void setPreference(null);
            }}
            variant="outline"
          >
            {t("billingDraftsForgetPreference")}
          </Button>
        </SettingsRow>
      )}
    </>
  );
};

const AI_DRAFTS_ROW_ID = "activity-ai-drafts";

/** A withdrawal applies here at once, before the server confirms it. */
const isWithdrawing = (consent: DraftConsentStatus) =>
  consent === "pending-withdrawal" || consent === "withdrawal-unconfirmed";

/** Why the drafts switch cannot be used, or what drafts do while the settings
 *  are still being read. */
const lockedDraftsLine = (settings: BillingDraftSettings) => {
  switch (settings.type) {
    case "loading":
    case "unavailable":
      return "billingDraftsGranted";
    // A read that failed is said, not shown as a choice that does not apply.
    case "failed":
      return "billingDraftsUnavailable";
    case "ready":
      return settings.policy === "managedOff"
        ? "billingDraftsManaged"
        : "billingDraftsOff";
    default:
      settings satisfies never;
      return panic("Unknown stella AI draft settings.");
  }
};

/** What drafts do while consent is in this state. */
const draftsLine = (consent: DraftConsentStatus) => {
  if (isWithdrawing(consent)) {
    return "billingDraftsWithdrawPending";
  }
  return consent === "granted"
    ? "billingDraftsGranted"
    : "billingDraftsRevoked";
};

/** The drafts row's line: what drafts do in this state, then what a draft
 *  sends, in a card on the dotted words, wherever a draft can be sent. */
const BillingDraftsLine = ({
  sends,
  text,
}: {
  sends: boolean;
  text: string;
}) => {
  const t = useTranslations("activity");
  const consentText = useDraftConsentText();
  return (
    <>
      <span>{text}</span>
      {sends ? (
        <>
          {" "}
          <DottedDetail detail={consentText} title={t("aiDraftWhatIsSent")}>
            {t("aiDraftWhatIsSent")}
          </DottedDetail>
        </>
      ) : null}
    </>
  );
};
