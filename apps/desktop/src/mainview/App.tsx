import { startTransition, useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useLocale, useTranslations } from "use-intl";

import { displayLanguageName } from "@stll/locales";
import { Temporal } from "@stll/time";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { BanIcon } from "@stll/ui/icons";
import { ListItemStatus } from "@stll/ui/list";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  SettingsPanel,
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";
import { cn } from "@stll/ui/utils";

import { ACTIVITY_CHANGED_EVENT } from "../activity/activity-types";
import {
  ActivitySettingsPane,
  ActivitySettingsSkeleton,
} from "../activity/ActivitySettings";
import {
  isSupportedLanguage,
  setPreferredLanguage,
  SUPPORTED_LANGUAGES,
} from "../i18n";
import type { SupportedLanguage } from "../i18n";
import { NEVER_REQUESTED } from "../onboarding/onboarding-types";
import { accountExpiryDelay } from "../shared/account-expiry";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { disconnectStepAfter } from "../shared/disconnect-step";
import type { DisconnectStep } from "../shared/disconnect-step";
import { DisconnectDialog } from "../shared/DisconnectDialog";
import { PERMISSIONS } from "../shared/permissions";
import { isAppSnapshot } from "../shared/rpc";
import type {
  AppSnapshot,
  DesktopNotificationPreferences,
  DesktopUpdateSnapshot,
  DocumentRecoverySnapshot,
  RecoveryTarget,
} from "../shared/rpc";
import { DESKTOP_PLATFORM } from "../shared/use-clipboard-shortcut";
import { useDictationAvailability } from "../shared/use-dictation-availability";
import { useSettingChanges } from "../shared/use-setting-changes";
import { WindowDragRegion } from "../shared/WindowDragRegion";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { accountDisplay, accountStatusTone } from "./account-presentation";
import type { DesktopAccountState } from "./account-presentation";
import { AccountAvatar } from "./AccountAvatar";
import { AgentSubscriptionsSection } from "./AgentSubscriptionsSection";
import type { AgentSettingsFocus } from "./AgentSubscriptionsSection";
import { AppearanceSetting } from "./AppearanceSetting";
import { ClipboardSettingsSections } from "./ClipboardSettings";
import { DictationSetting } from "./DictationSetting";
import { KeepAwakeSection } from "./KeepAwakeSection";
import { LocalLinkedFoldersSection } from "./LocalLinkedFoldersSection";
import { LocalMcpSection } from "./LocalMcpSection";
import { LocalSkillFoldersSection } from "./LocalSkillFoldersSection";
import { reportMainSubscriptionFailure } from "./main-telemetry";
import { NativeStatusMemoryProvider } from "./native-status-memory";
import { PermissionsSection } from "./PermissionsSection";
import { SettingsPageHeader } from "./settings-layout";
import { settingsView, SIDEBAR_PAGES } from "./settings-pages";
import type { SettingsPage } from "./settings-pages";
import { SettingsSidebar } from "./SettingsSidebar";
import { ShortcutSetting } from "./ShortcutSetting";
import { SigningDriverSection } from "./SigningDriverSection";
import { AppVersionRow, useUpdateCheck } from "./UpdateCheck";
import type { UpdateCheck } from "./UpdateCheck";

const DEFAULT_NOTIFICATION_PREFERENCES = {
  documentReady: true,
  revisionCreated: true,
  syncIssues: true,
} satisfies DesktopNotificationPreferences;

type NotificationPreferenceKey = keyof DesktopNotificationPreferences;

const NOTIFICATION_PREFERENCE_KEYS = [
  "documentReady",
  "syncIssues",
  "revisionCreated",
] as const satisfies readonly NotificationPreferenceKey[];

type MissingNotificationPreferenceKey = Exclude<
  NotificationPreferenceKey,
  (typeof NOTIFICATION_PREFERENCE_KEYS)[number]
>;

true satisfies MissingNotificationPreferenceKey extends never ? true : never;

const isMacDesktop = navigator.userAgent.includes("Mac");

/** The view a new window was opened for: `#tab` or `#tab/focus`. */
const getInitialView = () => {
  const [tab, focus] = window.location.hash.replace(/^#/u, "").split("/");
  return settingsView({ tab, focus });
};

/** The permissions the Permissions page lists; open at login is an app
 *  setting on General. */
const PERMISSIONS_PAGE_ROWS = PERMISSIONS.filter(
  (permission) => permission !== "openAtLogin",
);

const DocumentRecovery = ({
  recovery,
  onRefresh,
}: {
  recovery: DocumentRecoverySnapshot;
  onRefresh: () => void;
}) => {
  const t = useTranslations("settings");
  const [error, setError] = useState<string | null>(null);
  // A second press while the same action runs is ignored.
  const { act: run } = useSettingChanges<null, RecoveryTarget | "retry">(null);
  const act = async (target: RecoveryTarget | "retry") =>
    await run(target, async () => {
      const result = await Result.tryPromise(async () =>
        target === "retry"
          ? invoke<AppSnapshot>("get_state").then(() => onRefresh())
          : invoke("open_recovery_folder", { target }),
      );
      setError(result.isErr() ? t("recoveryError") : null);
      return result.isOk();
    });
  if (
    !recovery.edits.length &&
    !recovery.unassigned &&
    !recovery.pending &&
    recovery.access === "available"
  ) {
    return null;
  }
  return (
    <SettingsSection title={t("recoveryTitle")}>
      <SettingsPanel inset="flush">
        <div className="space-y-3 px-4 py-3 text-sm">
          {recovery.edits.length ? (
            <>
              <p className="text-muted-foreground">{t("recoveryBody")}</p>
              <ul className="space-y-1">
                {recovery.edits.map((edit) => (
                  <li key={edit.id} className="wrap-break-word">
                    <BidiText>{edit.fileName}</BidiText>
                    {edit.status === "pending"
                      ? ` (${t("recoveryFilePending")})`
                      : ""}
                  </li>
                ))}
              </ul>
              <Button
                onClick={() => {
                  void act("account");
                }}
                variant="outline"
              >
                {t("recoveryOpenFolder")}
              </Button>
            </>
          ) : null}
          {recovery.access === "signInRequired" ? (
            <p className="text-muted-foreground">{t("recoverySignIn")}</p>
          ) : null}
          {recovery.unassigned ? (
            <>
              <p className="text-muted-foreground">{t("recoveryUnassigned")}</p>
              <Button
                onClick={() => {
                  void act("unassigned");
                }}
                variant="outline"
              >
                {t("recoveryOpenUnassigned")}
              </Button>
            </>
          ) : null}
          {recovery.pending ? (
            <>
              <p className="text-muted-foreground">{t("recoveryPending")}</p>
              <Button
                onClick={() => {
                  void act("retry");
                }}
                variant="outline"
              >
                {t("tryAgain")}
              </Button>
            </>
          ) : null}
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      </SettingsPanel>
    </SettingsSection>
  );
};

type TelemetryPreferenceState =
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "ready"; enabled: boolean }
  | { status: "saving"; enabled: boolean };

const TelemetryToggle = () => {
  const [attempt, setAttempt] = useState(0);
  return (
    <TelemetryPreferenceControl
      key={attempt}
      onRetry={() => setAttempt((current) => current + 1)}
    />
  );
};

const TelemetryPreferenceControl = ({ onRetry }: { onRetry: () => void }) => {
  const t = useTranslations("settings");
  const [preference, setPreference] = useState<TelemetryPreferenceState>({
    status: "loading",
  });
  const [error, setError] = useState<"read" | "save" | null>(null);

  useMountEffect(() => {
    let disposed = false;
    const loadPreference = async () => {
      const result = await Result.tryPromise(async () =>
        invoke<boolean>("get_desktop_telemetry_enabled"),
      );
      if (disposed) {
        return;
      }
      if (Result.isError(result)) {
        setPreference({ status: "unavailable" });
        setError("read");
        return;
      }
      setPreference({ status: "ready", enabled: result.value });
      setError(null);
    };
    void loadPreference();
    return () => {
      disposed = true;
    };
  });

  const savePreference = async (enabled: boolean) => {
    if (preference.status !== "ready") {
      return;
    }
    const previousEnabled = preference.enabled;
    setPreference({ status: "saving", enabled: previousEnabled });
    setError(null);
    const result = await Result.tryPromise(async () =>
      invoke<boolean>("set_desktop_telemetry_enabled", { enabled }),
    );
    if (Result.isError(result)) {
      setPreference({ status: "ready", enabled: previousEnabled });
      setError("save");
      return;
    }
    setPreference({ status: "ready", enabled: result.value });
  };

  const ids = settingsRowIds("desktop-telemetry");
  return (
    <SettingsRow
      description={t("sendCrashReportsDescription")}
      footer={
        error ? (
          <div className="flex items-center justify-between gap-4">
            <p className="text-destructive-foreground text-xs" role="alert">
              {t(
                error === "read" ? "errorReadTelemetry" : "errorSaveTelemetry",
              )}
            </p>
            {error === "read" ? (
              <Button onClick={onRetry} variant="outline">
                {t("tryAgain")}
              </Button>
            ) : null}
          </div>
        ) : null
      }
      id="desktop-telemetry"
      title={t("sendCrashReports")}
    >
      <Switch
        aria-describedby={ids.description}
        aria-labelledby={ids.label}
        checked={
          preference.status === "ready" || preference.status === "saving"
            ? preference.enabled
            : false
        }
        disabled={preference.status !== "ready"}
        id="desktop-telemetry"
        onCheckedChange={(enabled) => {
          void savePreference(enabled);
        }}
      />
    </SettingsRow>
  );
};

const GeneralPane = ({
  language,
  accountState,
  onLanguageChange,
  onAccountAction,
}: {
  language: SupportedLanguage;
  accountState: DesktopAccountState;
  onLanguageChange: (language: SupportedLanguage) => void;
  onAccountAction: () => void;
}) => {
  const t = useTranslations("settings");
  const languageIds = settingsRowIds("desktop-language-row");

  return (
    <>
      <SettingsPageHeader title={t("pages.general")} />
      <SettingsSection title={t("account")}>
        <AccountRow accountState={accountState} onAction={onAccountAction} />
      </SettingsSection>
      <SettingsSection title={t("app")}>
        <SettingsRow id="desktop-language-row" title={t("language")}>
          <Combobox<SupportedLanguage>
            autoHighlight
            items={SUPPORTED_LANGUAGES}
            itemToStringLabel={(supportedLanguage) =>
              displayLanguageName(supportedLanguage)
            }
            onValueChange={(value) => {
              if (value !== null) {
                onLanguageChange(value);
              }
            }}
            value={language}
          >
            <ComboboxInput
              aria-labelledby={languageIds.label}
              className="w-40"
              id="desktop-language"
              showTrigger={false}
            />
            <ComboboxPopup align="end">
              <ComboboxList>
                {(supportedLanguage: SupportedLanguage) => (
                  <ComboboxItem
                    key={supportedLanguage}
                    value={supportedLanguage}
                  >
                    {displayLanguageName(supportedLanguage)}
                  </ComboboxItem>
                )}
              </ComboboxList>
              <ComboboxEmpty>{t("noLanguagesFound")}</ComboboxEmpty>
            </ComboboxPopup>
          </Combobox>
        </SettingsRow>
        <AppearanceSetting />
        {/* Start on login is the app's own permission row, without its
            tile among the other app settings. */}
        <li className="block empty:hidden">
          <PermissionsSection
            media="none"
            only={["openAtLogin"]}
            window={DESKTOP_TELEMETRY_WINDOWS.main}
          />
        </li>
        <SetupGuideSetting />
      </SettingsSection>
      <SettingsSection title={t("privacy")}>
        <TelemetryToggle />
      </SettingsSection>
    </>
  );
};

/** The linked account in one row: who, on which server, how the link is
 *  doing, and the one action that changes it. */
const AccountRow = ({
  accountState,
  onAction,
}: {
  accountState: DesktopAccountState;
  onAction: () => void;
}) => {
  const t = useTranslations("settings");
  const display = accountDisplay(accountState);
  const { presentation } = display;
  const tone = accountStatusTone(presentation.status);
  const host = presentation.host ?? "";
  const description = (() => {
    if (display.email !== null) {
      return (
        <>
          <BidiText>{display.email}</BidiText>
          {presentation.host ? (
            <>
              {" · "}
              <bdi dir="ltr">{presentation.host}</bdi>
            </>
          ) : null}
        </>
      );
    }
    return presentation.descriptionKey
      ? t(presentation.descriptionKey, { host })
      : t("desktopBenefit");
  })();

  return (
    <SettingsRow
      description={description}
      id="desktop-account"
      media={<AccountAvatar avatar={display.avatar} name={display.name} />}
      title={display.name ?? t("stellaDesktop")}
    >
      {tone === null ? null : (
        <ListItemStatus tone={tone}>{t(presentation.statusKey)}</ListItemStatus>
      )}
      <Button
        disabled={presentation.status === "loading"}
        disabledReason={t("loadingAccount")}
        onClick={onAction}
        variant={presentation.actionVariant}
      >
        {t(presentation.actionKey, { host })}
      </Button>
    </SettingsRow>
  );
};

/** Starts the setup tour again in its own window. */
const SetupGuideSetting = () => {
  const t = useTranslations("settings");
  const [failed, setFailed] = useState(false);
  const restart = async () => {
    const result = await Result.tryPromise(async () =>
      invoke("onboarding_restart"),
    );
    if (Result.isError(result)) {
      reportDesktopError({
        code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
        operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
        window: DESKTOP_TELEMETRY_WINDOWS.main,
      });
    }
    setFailed(Result.isError(result));
  };
  return (
    <SettingsRow
      description={t("setupGuideDescription")}
      footer={
        failed ? (
          <p className="text-destructive-foreground text-xs" role="alert">
            {t("errorSetupGuide")}
          </p>
        ) : null
      }
      id="setup-guide"
      title={t("setupGuide")}
    >
      <Button
        onClick={() => {
          void restart();
        }}
        variant="outline"
      >
        {t("setupGuideAction")}
      </Button>
    </SettingsRow>
  );
};

/**
 * Sections drawn by their own components, which each render nothing where
 * this account or computer does not offer them. With none shown, one line
 * says so; it waits a moment so a section still reading does not flash it.
 */
const SettingsSections = ({ children }: React.PropsWithChildren) => {
  const t = useTranslations("settings");
  return (
    <>
      <div className="peer flex flex-col gap-6 empty:hidden">{children}</div>
      <p className="text-muted-foreground hidden px-1 text-sm opacity-100 transition-opacity delay-500 duration-200 peer-empty:block starting:opacity-0">
        {t("pageEmpty")}
      </p>
    </>
  );
};

const ClipboardPane = () => {
  const t = useTranslations("settings");
  return (
    <>
      <SettingsPageHeader title={t("pages.clipboard")} />
      <SettingsSection>
        <SettingsPanel inset="flush">
          <ShortcutSetting />
        </SettingsPanel>
      </SettingsSection>
      <ClipboardSettingsSections />
    </>
  );
};

const AgentsPane = ({
  agentSettingsFocus,
  onAgentSettingsShown,
}: {
  agentSettingsFocus: AgentSettingsFocus | null;
  onAgentSettingsShown: () => void;
}) => {
  const t = useTranslations("settings");
  const tSubscriptions = useTranslations("agentSubscriptions");
  const tLocalSkills = useTranslations("localSkills");
  const tLinkedFolders = useTranslations("localLinkedFolders");
  return (
    <>
      <SettingsPageHeader title={t("pages.agents")} />
      <SettingsSections>
        <AgentSubscriptionsSection
          focus={agentSettingsFocus}
          onFocusShown={onAgentSettingsShown}
          renderGroup={(content) => (
            <SettingsSection
              description={tSubscriptions("sectionDescription")}
              title={tSubscriptions("title")}
            >
              <SettingsPanel inset="flush">{content}</SettingsPanel>
            </SettingsSection>
          )}
        />
        <LocalSkillFoldersSection
          renderGroup={(content) => (
            <SettingsSection title={tLocalSkills("title")}>
              <SettingsPanel inset="flush">{content}</SettingsPanel>
            </SettingsSection>
          )}
        />
        <LocalLinkedFoldersSection
          renderGroup={(content) => (
            <SettingsSection title={tLinkedFolders("title")}>
              <SettingsPanel inset="flush">{content}</SettingsPanel>
            </SettingsSection>
          )}
        />
        <KeepAwakeSection />
        <LocalMcpSection />
      </SettingsSections>
    </>
  );
};

const SigningPane = () => {
  const t = useTranslations("settings");
  const tSigningDriver = useTranslations("signingDriver");
  return (
    <>
      <SettingsPageHeader title={t("pages.signing")} />
      <SettingsSections>
        <SigningDriverSection
          renderGroup={(content) => (
            <SettingsSection title={tSigningDriver("title")}>
              <SettingsPanel inset="flush">{content}</SettingsPanel>
            </SettingsSection>
          )}
        />
      </SettingsSections>
    </>
  );
};

const NotificationsPane = ({
  notificationPreferences,
  onPreferenceChange,
  ready,
}: {
  notificationPreferences: DesktopNotificationPreferences;
  onPreferenceChange: (
    key: NotificationPreferenceKey,
    checked: boolean,
  ) => void;
  ready: boolean;
}) => {
  const t = useTranslations("settings");

  const items = NOTIFICATION_PREFERENCE_KEYS.map((key) => {
    const first = key[0] ?? "";
    const labelKey =
      `notification${first.toUpperCase()}${key.slice(1)}` as const;
    const descKey = `${labelKey}Description` as const;
    return { key, label: t(labelKey), description: t(descKey) };
  });

  return (
    <>
      <SettingsPageHeader title={t("pages.notifications")} />
      <SettingsSection>
        {items.map((item) => {
          const ids = settingsRowIds(`notification-${item.key}`);
          return (
            <SettingsRow
              description={item.description}
              disabled={!ready}
              id={`notification-${item.key}`}
              interaction="label"
              key={item.key}
              title={item.label}
            >
              <Switch
                aria-describedby={ids.description}
                aria-labelledby={ids.label}
                checked={notificationPreferences[item.key]}
                id={ids.control}
                disabled={!ready}
                onCheckedChange={(checked) => {
                  onPreferenceChange(item.key, checked);
                }}
              />
            </SettingsRow>
          );
        })}
      </SettingsSection>
    </>
  );
};

/** What the app may ask of this computer, and what it never asks for. */
const PermissionsPane = () => {
  const t = useTranslations("settings");
  const tOnboarding = useTranslations("onboarding");
  return (
    <>
      <SettingsPageHeader
        description={t("permissionsDescription")}
        title={t("pages.permissions")}
      />
      <SettingsSection>
        <SettingsPanel inset="flush">
          <PermissionsSection
            only={PERMISSIONS_PAGE_ROWS}
            window={DESKTOP_TELEMETRY_WINDOWS.main}
          />
        </SettingsPanel>
      </SettingsSection>
      <SettingsSection title={t("neverRequested")}>
        <li className="flex flex-wrap gap-x-4 gap-y-1.5 px-4 py-3">
          {NEVER_REQUESTED[DESKTOP_PLATFORM].map((claim) => (
            <span
              className="text-muted-foreground inline-flex items-center gap-1.5 text-xs"
              key={claim}
            >
              <BanIcon aria-hidden="true" className="size-3.5 shrink-0" />
              {tOnboarding(`never.${claim}`)}
            </span>
          ))}
        </li>
      </SettingsSection>
    </>
  );
};

const AboutPane = ({
  onCopyDiagnostics,
  onEmailSupport,
  onRevealSupportRoot,
  update,
  updateCheck,
}: {
  onCopyDiagnostics: () => void;
  onEmailSupport: () => void;
  onRevealSupportRoot: () => void;
  /** Null until the native snapshot arrives. */
  update: DesktopUpdateSnapshot | null;
  updateCheck: UpdateCheck;
}) => {
  const t = useTranslations("settings");

  // Before the native snapshot arrives the version is unknown, not a preview
  // build; the row waits for it instead of naming the wrong one.
  const versionLabel = (() => {
    if (update === null) {
      return null;
    }
    return (
      update.currentVersion ??
      (import.meta.env.DEV ? t("developmentBuild") : t("previewBuild"))
    );
  })();

  return (
    <>
      <SettingsPageHeader title={t("pages.about")} />
      <SettingsSection>
        <AppVersionRow
          onEmailSupport={onEmailSupport}
          supportEmail={SUPPORT_EMAIL}
          updateCheck={updateCheck}
          versionLabel={versionLabel}
        />
      </SettingsSection>

      <SettingsSection title={t("support")}>
        <SettingsRow id="about-support-email" title={SUPPORT_EMAIL}>
          <Button onClick={onEmailSupport} variant="outline">
            {t("email")}
          </Button>
        </SettingsRow>
        <li className="flex items-center gap-2 px-4 py-3">
          <Button
            className="flex-1"
            onClick={onCopyDiagnostics}
            variant="outline"
          >
            {t("copyDiagnostics")}
          </Button>
          <Button
            className="flex-1"
            onClick={onRevealSupportRoot}
            variant="ghost"
          >
            {t("revealAppData")}
          </Button>
        </li>
      </SettingsSection>
    </>
  );
};

/** The address `email_support` writes to (`session_manager::SUPPORT_EMAIL`). */
const SUPPORT_EMAIL = "hello@stll.app";

type ActivityAvailability = "loading" | "enabled" | "disabled";

/**
 * Whether the account has the activity feature, which decides the Activity
 * tab. Reads the feature decision only and again on every activity change,
 * which the native side also emits when the decision changes.
 */
const useActivityAvailability = () => {
  const [availability, setAvailability] =
    useState<ActivityAvailability>("loading");

  useMountEffect(() => {
    let disposed = false;
    let request = 0;
    const read = () => {
      request += 1;
      const current = request;
      invoke<boolean>("is_activity_enabled")
        .then((enabled) => {
          if (!disposed && current === request) {
            setAvailability(enabled ? "enabled" : "disabled");
          }
          return undefined;
        })
        .catch(() => {
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
            operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
            window: DESKTOP_TELEMETRY_WINDOWS.main,
          });
          if (!disposed && current === request) {
            setAvailability("disabled");
          }
        });
    };
    read();
    const stopListening = subscribeDesktopEvent({
      event: ACTIVITY_CHANGED_EVENT,
      handler: read,
      onError: reportMainSubscriptionFailure,
      onSubscribed: read,
    });
    return () => {
      disposed = true;
      stopListening();
    };
  });

  return availability;
};

const App = () => {
  const t = useTranslations("settings");
  const tActivity = useTranslations("activity");
  const locale = useLocale();
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<AppSnapshot | null>(null);
  // Bumped by every pushed snapshot and every preference edit. The backend
  // pushes `state-changed` after each change, so a command reply applies only
  // while its revision is current: a reply that lost the race to a newer push
  // or edit would revert it.
  const snapshotRevision = useRef(0);
  // Only the newest edit reports a failure: a newer one carries its value too.
  const latestEdit = useRef(0);
  // The backend's latest snapshot, restored when the newest edit fails.
  const confirmedSnapshot = useRef<AppSnapshot | null>(null);
  const [accountState, setAccountState] = useState<DesktopAccountState>({
    status: "loading",
  });
  const accountRefresh = useRef<() => void>(() => undefined);
  const accountGeneration = useRef(0);
  const snapshotGeneration = useRef(0);
  const snapshotRefresh = useRef<() => void>(() => undefined);
  const [initialView] = useState(getInitialView);
  const [activePage, setActivePage] = useState<SettingsPage>(
    initialView?.page ?? "general",
  );
  const [agentSettingsFocus, setAgentSettingsFocus] =
    useState<AgentSettingsFocus | null>(initialView?.agentFocus ?? null);
  const [dictationFocus, setDictationFocus] = useState<"microphone" | null>(
    initialView?.dictationFocus ?? null,
  );
  const updateCheck = useUpdateCheck();
  const activityAvailability = useActivityAvailability();
  const dictationAvailability = useDictationAvailability(
    DESKTOP_TELEMETRY_WINDOWS.main,
  );
  // A requested page that depends on the account stays shown while its
  // availability loads, so opening it does not flash General first; it falls
  // back only once the feature is off.
  const offers = (page: SettingsPage) => {
    switch (page) {
      case "activity":
        return (
          activityAvailability === "enabled" ||
          (activityAvailability === "loading" && activePage === "activity")
        );
      case "dictation":
        return (
          dictationAvailability === "available" ||
          dictationAvailability === "managed" ||
          (dictationAvailability === "loading" && activePage === "dictation")
        );
      // The signing driver is a macOS setting; elsewhere the native side
      // refuses it.
      case "signing":
        return DESKTOP_PLATFORM === "mac";
      case "general":
      case "clipboard":
      case "agents":
      case "notifications":
      case "permissions":
      case "about":
        return true;
      default:
        page satisfies never;
        return panic("Unknown settings page");
    }
  };
  const pages = SIDEBAR_PAGES.filter(offers);
  const shownPage = pages.includes(activePage) ? activePage : "general";

  useExternalSyncEffect(() => {
    const url = new URL(window.location.href);
    url.hash = activePage;
    window.history.replaceState(
      null,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, [activePage]);

  // The native side opens a page (tray, deep links, setup); a link to the
  // coding agents also names where on their page to scroll.
  useMountEffect(() =>
    subscribeDesktopEvent<{ tab: string; focus?: unknown }>({
      event: "activate-tab",
      handler: (event) => {
        const view = settingsView(event.payload);
        if (view === null) {
          return;
        }
        setActivePage(view.page);
        // A focus belongs to the link that sent it; any other opening
        // drops one still waiting for its card.
        setAgentSettingsFocus(view.agentFocus);
        setDictationFocus(view.dictationFocus);
      },
      onError: reportMainSubscriptionFailure,
    }),
  );

  // Listen for state changes from Rust backend + initial fetch
  useExternalSyncEffect(() => {
    let disposed = false;

    const stopListening = subscribeDesktopEvent<AppSnapshot>({
      event: "state-changed",
      handler: (event) => {
        // Unsubscribing is itself an IPC round trip, so an event can still
        // arrive after the effect was cleaned up.
        if (disposed) {
          return;
        }

        const detail = event.payload;
        if (!isAppSnapshot(detail)) {
          return;
        }

        snapshotRevision.current += 1;
        confirmedSnapshot.current = detail;
        startTransition(() => {
          setError(null);
          setState(detail);
        });
      },
      onError: reportMainSubscriptionFailure,
    });

    const syncState = async () => {
      const revision = snapshotRevision.current;
      const request = ++snapshotGeneration.current;
      try {
        const nextState = await invoke<AppSnapshot>("get_state");
        if (
          disposed ||
          revision !== snapshotRevision.current ||
          request !== snapshotGeneration.current
        ) {
          return;
        }

        if (!isAppSnapshot(nextState)) {
          setError(t("errorReadState"));
          return;
        }
        confirmedSnapshot.current = nextState;
        startTransition(() => {
          setError(null);
          setState(nextState);
        });
      } catch {
        if (
          disposed ||
          revision !== snapshotRevision.current ||
          request !== snapshotGeneration.current
        ) {
          return;
        }

        setError(t("errorReadState"));
      }
    };

    snapshotRefresh.current = () => {
      void syncState();
    };
    void syncState();

    return () => {
      disposed = true;
      snapshotGeneration.current += 1;
      stopListening();
    };
  }, [t]);

  useMountEffect(() => {
    let disposed = false;
    const loadAccount = () => {
      const request = ++accountGeneration.current;
      void invoke<
        Exclude<DesktopAccountState, { status: "loading" | "unavailable" }>
      >("account_get_state")
        .then((nextAccountState) => {
          if (!disposed && request === accountGeneration.current) {
            startTransition(() => setAccountState(nextAccountState));
          }
          return;
        })
        .catch(() => {
          if (!disposed && request === accountGeneration.current) {
            startTransition(() => setAccountState({ status: "unavailable" }));
          }
        });
    };
    // Another account's snapshot must not stay on screen: drop it and fetch
    // the snapshot and the account again.
    const refresh = () => {
      snapshotGeneration.current += 1;
      snapshotRevision.current += 1;
      latestEdit.current += 1;
      confirmedSnapshot.current = null;
      setState(null);
      snapshotRefresh.current();
      loadAccount();
    };
    const stopListening = subscribeDesktopEvent({
      event: "desktop-account-changed",
      handler: refresh,
      onError: reportMainSubscriptionFailure,
    });
    accountRefresh.current = refresh;
    // On mount there is no snapshot to drop yet, and the state effect above
    // is already fetching the first one.
    loadAccount();
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      accountGeneration.current += 1;
      window.removeEventListener("focus", refresh);
      stopListening();
    };
  });

  const accountExpiresAt =
    accountState.status === "connected" ? accountState.expiresAt : null;
  useExternalSyncEffect(() => {
    if (!accountExpiresAt) {
      return () => undefined;
    }
    const delay = accountExpiryDelay(
      accountExpiresAt,
      Temporal.Now.instant().epochMilliseconds,
    );
    const timer = window.setTimeout(() => accountRefresh.current(), delay);
    return () => window.clearTimeout(timer);
  }, [accountExpiresAt]);

  const notificationPreferences =
    state?.notificationPreferences ?? DEFAULT_NOTIFICATION_PREFERENCES;
  const update = state?.update ?? null;

  const handlePreferenceChange = async (
    preferenceKey: NotificationPreferenceKey,
    checked: boolean,
  ) => {
    if (!state) {
      return;
    }

    const nextPreferences = {
      ...state.notificationPreferences,
      [preferenceKey]: checked,
    };
    snapshotRevision.current += 1;
    latestEdit.current += 1;
    const revision = snapshotRevision.current;
    const edit = latestEdit.current;

    startTransition(() => {
      setState((currentState) =>
        currentState
          ? {
              ...currentState,
              notificationPreferences: nextPreferences,
            }
          : currentState,
      );
    });

    try {
      const nextState = await invoke<AppSnapshot>(
        "update_notification_preferences",
        {
          prefs: nextPreferences,
        },
      );
      if (revision !== snapshotRevision.current) {
        return;
      }

      confirmedSnapshot.current = nextState;
      startTransition(() => {
        setError(null);
        setState(nextState);
      });
    } catch {
      if (edit !== latestEdit.current) {
        return;
      }
      const confirmed = confirmedSnapshot.current;
      startTransition(() => {
        setState(confirmed);
        setError(t("errorUpdatePreferences"));
      });
    }
  };

  const handleCopyDiagnostics = async () => {
    // The native side answers `false` when the system refused.
    const result = await Result.tryPromise(async () =>
      invoke<boolean>("copy_diagnostics"),
    );
    setError(
      Result.isOk(result) && result.value ? null : t("errorCopyDiagnostics"),
    );
  };

  const handleEmailSupport = async () => {
    // The native side answers `false` when the system refused.
    const result = await Result.tryPromise(async () =>
      invoke<boolean>("email_support"),
    );
    setError(
      Result.isOk(result) && result.value ? null : t("errorEmailSupport"),
    );
  };

  const handleRevealSupportRoot = async () => {
    // The native side answers `false` when the system refused.
    const result = await Result.tryPromise(async () =>
      invoke<boolean>("reveal_support_root"),
    );
    setError(
      Result.isOk(result) && result.value ? null : t("errorRevealAppData"),
    );
  };

  const handleLanguageChange = async (language: SupportedLanguage) => {
    try {
      await setPreferredLanguage(language);
      setError(null);
    } catch {
      setError(t("errorUpdateLanguage"));
    }
  };

  const [disconnecting, setDisconnecting] = useState<DisconnectStep>("idle");
  const handleOpenStellaWeb = async () => {
    if (accountState.status === "reconnectRequired") {
      const files = await Result.tryPromise(async () =>
        invoke<unknown>("account_disconnect"),
      );
      if (Result.isError(files)) {
        setError(t("errorDisconnectAccount"));
        return;
      }
      setAccountState({
        status: "disconnected",
        server: accountState.server,
      });
      setDisconnecting(disconnectStepAfter(files.value));
    }
    try {
      await invoke("open_stella_account");
      setError(null);
    } catch {
      setError(t("errorOpenStellaWeb"));
    }
  };

  const language = isSupportedLanguage(locale) ? locale : "en";

  const disconnectAccount = async (): Promise<DestructiveConfirmOutcome> => {
    if (accountState.status !== "connected") {
      setDisconnecting("idle");
      return "keep-open";
    }
    const { server } = accountState;
    const files = await Result.tryPromise(async () =>
      invoke<unknown>("account_disconnect"),
    );
    if (files.isErr()) {
      return { type: "failed", message: t("errorDisconnectAccount") };
    }
    setAccountState({ status: "disconnected", server });
    setDisconnecting(disconnectStepAfter(files.value));
    setError(null);
    return "keep-open";
  };

  const handleAccountAction = () => {
    if (accountState.status === "unavailable") {
      setAccountState({ status: "loading" });
      accountRefresh.current();
      return;
    }
    if (accountState.status === "connected") {
      setDisconnecting("asking");
      return;
    }
    void handleOpenStellaWeb();
  };

  const page = (() => {
    switch (shownPage) {
      case "general":
        return (
          <>
            <GeneralPane
              accountState={accountState}
              language={language}
              onAccountAction={handleAccountAction}
              onLanguageChange={(nextLanguage) => {
                void handleLanguageChange(nextLanguage);
              }}
            />
            {state ? (
              <DocumentRecovery
                recovery={state.documentRecovery}
                onRefresh={() => snapshotRefresh.current()}
              />
            ) : null}
          </>
        );
      case "dictation":
        return (
          <DictationSetting
            focus={dictationFocus}
            onFocusShown={() => {
              setDictationFocus(null);
            }}
          />
        );
      case "clipboard":
        return <ClipboardPane />;
      case "agents":
        return (
          <AgentsPane
            agentSettingsFocus={agentSettingsFocus}
            onAgentSettingsShown={() => {
              setAgentSettingsFocus(null);
            }}
          />
        );
      case "signing":
        return <SigningPane />;
      case "activity":
        return (
          <>
            <SettingsPageHeader title={tActivity("title")} />
            {/* Activity reads nothing until its access is confirmed. */}
            {activityAvailability === "enabled" ? (
              <ActivitySettingsPane />
            ) : (
              <ActivitySettingsSkeleton />
            )}
          </>
        );
      case "notifications":
        return (
          <NotificationsPane
            notificationPreferences={notificationPreferences}
            onPreferenceChange={(preferenceKey, checked) => {
              void handlePreferenceChange(preferenceKey, checked);
            }}
            ready={state !== null}
          />
        );
      case "permissions":
        return <PermissionsPane />;
      case "about":
        return (
          <AboutPane
            onCopyDiagnostics={() => {
              void handleCopyDiagnostics();
            }}
            onEmailSupport={() => {
              void handleEmailSupport();
            }}
            onRevealSupportRoot={() => {
              void handleRevealSupportRoot();
            }}
            update={update}
            updateCheck={updateCheck}
          />
        );
      default:
        shownPage satisfies never;
        return panic("Unknown settings page");
    }
  })();

  return (
    // Status answers outlive a page, so a page shown again starts from them.
    <NativeStatusMemoryProvider>
      <main className="bg-background text-foreground flex h-dvh overflow-hidden">
        <WindowDragRegion />
        <SettingsSidebar
          accountState={accountState}
          current={shownPage}
          onSelect={(nextPage) => {
            setActivePage(nextPage);
            // Choosing a page by hand is never the link's visit.
            setAgentSettingsFocus(null);
          }}
          pages={pages}
          topInset={isMacDesktop ? "titleBar" : "none"}
        />
        {/* The page scrolls inside a frame kept clear of the window's edges
          and of the strip the window is dragged by. */}
        <div
          className={cn(
            "flex min-w-0 flex-1 flex-col pb-4",
            isMacDesktop ? "pt-9" : "pt-4",
          )}
        >
          <ScrollArea className="min-h-0 flex-1" key={shownPage}>
            <div
              className="mx-auto flex max-w-[40rem] flex-col gap-6 px-6 pt-2 pb-4"
              data-page={shownPage}
              data-slot="settings-page"
            >
              {error ? (
                <div
                  className="border-destructive/20 bg-destructive/10 text-destructive-foreground rounded-lg border px-3 py-2 text-sm"
                  role="alert"
                >
                  {error}
                </div>
              ) : null}
              {page}
            </div>
          </ScrollArea>
        </div>
        <DisconnectDialog
          onChange={setDisconnecting}
          onDisconnect={disconnectAccount}
          step={disconnecting}
        />
      </main>
    </NativeStatusMemoryProvider>
  );
};

export default App;
