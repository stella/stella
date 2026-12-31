import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useLocale, useTranslations } from "use-intl";

import {
  DESKTOP_DICTATION_CLEANUP_LIMITS,
  DESKTOP_DICTATION_CLEANUP_STYLES,
  DESKTOP_DICTATION_TRANSLATION_LANGUAGES,
} from "@stll/api-contract/desktop-dictation-cleanup";
import type {
  DesktopDictationCleanupStyle,
  DesktopDictationTranslationLanguage,
} from "@stll/api-contract/desktop-dictation-cleanup";
import type { DictationCustomWord } from "@stll/api-contract/dictation-vocabulary";
import { withCleanup } from "@stll/concurrency/with-cleanup";
import { displayLanguageName, getUiLocaleDirection } from "@stll/locales";
import type { DictationCitationForm } from "@stll/transcript/citations";
import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { useMountEffect } from "@stll/ui/effects";
import { Kbd } from "@stll/ui/kbd";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@stll/ui/menu";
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
import { Switch } from "@stll/ui/switch";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@stll/ui/tabs";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";

import { useDesktopLanguage } from "../i18n";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { isDictationAccess } from "../shared/dictation-access";
import type { DictationAccess } from "../shared/dictation-access";
import { dictationFailureText } from "../shared/dictation-failure";
import type { DictationFailure } from "../shared/dictation-failure";
import { formatHoldKey, holdKeyCaps, isHoldKey } from "../shared/hold-key";
import type { HoldKey, KeyMode, LockGestures } from "../shared/hold-key";
import { Keycaps } from "../shared/Keycaps";
import type { Keycap } from "../shared/Keycaps";
import type { LearnFromEditsState } from "../shared/learn-from-edits";
import { formatShortcut } from "../shared/shortcut-keys";
import type { KeyboardLayout, ShortcutKeys } from "../shared/shortcut-keys";
import { ShortcutKeysControl } from "../shared/ShortcutKeysControl";
import {
  DESKTOP_PLATFORM,
  useKeyboardLayout,
} from "../shared/use-clipboard-shortcut";
import type { VoicePhrases } from "../shared/voice-phrases";
import { DictationAppSettings } from "./DictationAppSettings";
import type {
  DictationAppSetting,
  DictationRecentApp,
} from "./DictationAppSettings";
import {
  CleanupNotice,
  cleanupRoute,
  DictationCleanupPlaceRow,
  offersCleanupPlace,
} from "./DictationCleanupPlace";
import type { DictationCleanupPlaceState } from "./DictationCleanupPlace";
import {
  DictationCleanupInstructionsRow,
  DictationCleanupModelRow,
  useCleanupModels,
} from "./DictationCleanupPreferences";
import { DictationCustomWords } from "./DictationCustomWords";
import {
  DictationDestination,
  shownCloudModel,
  useCloudModels,
} from "./DictationDestination";
import type { DictationDestinationValue } from "./DictationDestination";
import { DictationDetail } from "./DictationDetail";
import { DictationInputFix } from "./DictationInputFix";
import { DictationKeyModeRow } from "./DictationKeyMode";
import { DictationLearnedFixes } from "./DictationLearnedFixes";
import { DictationMicrophoneRow } from "./DictationMicrophone";
import { DictationSystemKeyNote } from "./DictationSystemKeyNote";
import { DictationVoicePhrasesRow } from "./DictationVoicePhrases";
import { DictationWhileDictatingRows } from "./DictationWhileDictating";
import type { WhileDictating } from "./DictationWhileDictating";
import { reportMainSubscriptionFailure } from "./main-telemetry";
import { SettingsPageHeader } from "./settings-layout";

type DictationModel =
  | { status: "missing" | "failed" | "ready" }
  | { received: number; status: "downloading"; total: number };

const AUTOMATIC_LANGUAGE = "auto";
/** The translate-to choice for the language the speaker dictates in. */
const NO_TRANSLATION = "off";

const isCleanupStyle = (
  value: unknown,
): value is DesktopDictationCleanupStyle =>
  DESKTOP_DICTATION_CLEANUP_STYLES.some((style) => style === value);

const isTranslationLanguage = (
  value: unknown,
): value is DesktopDictationTranslationLanguage =>
  DESKTOP_DICTATION_TRANSLATION_LANGUAGES.some(
    (language) => language === value,
  );

type DictationLanguage = {
  /** `auto` or one of `supported`. */
  choice: string;
  /** What automatic means on this computer right now. */
  inferred: string[];
  supported: string[];
};

export type DictationSnapshot = DictationCleanupPlaceState & {
  /** Cleanup and the language for one app or kind of app, over the
   *  settings below. */
  appSettings: DictationAppSetting[];
  /** Turned off by the organization, the page says so and offers nothing;
   *  otherwise unavailable, it is not shown. */
  access: DictationAccess;
  barPlacement: "floating" | "underIcon";
  insertText: "paste" | "type";
  /** Whether the transcribed text goes through stella to the organization's
   *  AI provider before it is typed. */
  cleanup: boolean;
  /** How cleanup writes the text. */
  cleanupStyle: DesktopDictationCleanupStyle;
  /** How dictated legal citations are written, with cleanup on or off. */
  citationForm: DictationCitationForm;
  /** The language cleanup writes the text in; null: the spoken one. */
  translateTo: DesktopDictationTranslationLanguage | null;
  /** What the speaker wrote for cleanup to follow; null: nothing. */
  cleanupInstructions: string | null;
  /** The phrases after which the rest of a dictation is an instruction for
   *  cleanup. */
  instructionPhrases: VoicePhrases;
  /** Whether transcription by stella AI can be chosen; otherwise the choice
   *  of destination is not offered, and the row says when the organization
   *  keeps transcription on this computer. */
  cloudAccess: DictationAccess;
  /** The stella AI model the user picked; null: the region's default. */
  cloudModel: string | null;
  /** A model was stored but cannot be read: none is shown as chosen, and
   *  nothing goes to stella AI until the speaker picks one. */
  cloudModelUnreadable?: boolean | undefined;
  /** The speaker's custom words with the forms each is misheard as, kept
   *  on this computer for the dictation account. */
  customWords: DictationCustomWord[];
  /** Where speech is transcribed: always this computer while stella AI is
   *  not available. */
  destination: DictationDestinationValue;
  enabled: boolean;
  /** Whether each dictation's text also goes to clipboard history; not
   *  while the user paused it or the organization turned it off. */
  keepsInHistory: boolean;
  language: DictationLanguage;
  /** Whether cleanup also gets the focused window's title. */
  shareWindowTitle: boolean;
  /** Whether a short sound marks the start and the end of listening. */
  sounds: boolean;
  /** Whether other sound changes only while it plays through speakers. */
  speakersOnly: boolean;
  /** Whether cleanup also gets the text before the cursor. */
  shareTextBeforeCursor: boolean;
  /** Whether this computer can read the text before the cursor; without it
   *  the switch is not offered. */
  textBeforeCursorAvailable: boolean;
  /** Whether the field a dictation went into is read again to learn from
   *  the speaker's edits, and for how many seconds at most. */
  learnFromEdits: LearnFromEditsState;
  learnFromEditsSeconds: number;
  failure: DictationFailure | null;
  failureInputDevice: string | null;
  /** Whether the failed dictation's text is in clipboard history. */
  failureKeptInHistory: boolean;
  /** Whether a shortcut opens the panel that fixes a dictation's words,
   *  its keys, and whether another app holds them. */
  fixKeys: ShortcutKeys;
  fixShortcut: boolean;
  fixShortcutTaken: boolean;
  /** The key dictation listens for, and what this computer offers. */
  holdKey: HoldKey;
  holdKeys: HoldKey[];
  /** The hold key cannot be heard yet: on a Mac, until stella has
   *  Accessibility access. */
  holdKeyWaiting: boolean;
  /** The system acts on the hold key as well, as macOS does on fn until its
   *  Keyboard settings say otherwise. */
  systemRespondsToHoldKey: boolean;
  /** How the key starts and ends a dictation, what is offered, and how
   *  the chosen key locks one. */
  keyMode: KeyMode;
  keyModes: KeyMode[];
  /** Control, Option (Alt) and Space: the `combination` choice. */
  keys: ShortcutKeys;
  lockGestures: LockGestures;
  model: DictationModel;
  modelBytes: number;
  /** Where this computer runs the speech model, on Windows; `null` where
   *  there is no choice. */
  speechBackend: SpeechBackend | null;
  phase: "idle" | "recording" | "transcribing";
  /** The phrases that finish a hands-free dictation. */
  stopPhrases: VoicePhrases;
  /** Apps dictated into since stella started, offered for their own
   *  settings. */
  recentApps: DictationRecentApp[];
  /** Whether a shortcut types the last dictation again, its keys, and
   *  whether another app holds them. */
  retypeKeys: ShortcutKeys;
  retypeShortcut: boolean;
  retypeShortcutTaken: boolean;
  shortcutTaken: boolean;
  /** What happens to other sound while recording, and what this computer
   *  offers. */
  whileDictating: WhileDictating;
  whileDictatingOffered: WhileDictating[];
};

/** Mirrors `Backend` in `dictation_gpu.rs`, each with its line. */
const SPEECH_BACKEND_LABELS = {
  cpu: "speechBackend.cpu",
  cpuAfterGpuCrash: "speechBackend.cpuAfterGpuCrash",
  cpuForThisSession: "speechBackend.cpuForThisSession",
  gpu: "speechBackend.gpu",
} as const;

type SpeechBackend = keyof typeof SPEECH_BACKEND_LABELS;

const BYTES_PER_MEGABYTE = 1_000_000;
const PERCENT = 100;

/** The language choice changes something only when cleanup reads it, stella
 *  AI transcribes with it, or the installed speech model takes a language
 *  hint; otherwise it is hidden. */
const languageHasEffect = (snapshot: DictationSnapshot): boolean =>
  snapshot.cleanup ||
  snapshot.destination === "cloud" ||
  (snapshot.model.status === "ready" && snapshot.language.supported.length > 0);

/** Orders the snapshots the native side answers with. Each read or change
 *  takes a ticket as it starts; an answer is shown only when no answer to a
 *  later one is shown already, so a read that started before a change can
 *  never bring back what the change replaced. */
type SnapshotOrder = { shown: number; started: number };

const takeTicket = (order: SnapshotOrder): number => {
  order.started += 1;
  return order.started;
};

/** Whether the answer to `ticket` is the latest; if so, it is now shown. */
const isLatest = (order: SnapshotOrder, ticket: number): boolean => {
  if (ticket <= order.shown) {
    return false;
  }
  order.shown = ticket;
  return true;
};

const isDictationSnapshot = (value: unknown): value is DictationSnapshot =>
  typeof value === "object" &&
  value !== null &&
  "access" in value &&
  isDictationAccess(value.access);

/** The Dictation page: the switch, where speech is transcribed, AI cleanup,
 *  the speech model and what went wrong. Renders nothing for an account
 *  without the feature, and only a note when the organization turned it
 *  off. */
export const DictationSetting = ({
  focus = null,
  onFocusShown = ignoreFocusShown,
}: Partial<DictationFocus>) => {
  // Reading again after a failure starts the page afresh.
  const [attempt, setAttempt] = useState(0);
  return (
    <DictationPage
      focus={focus}
      key={attempt}
      onFocusShown={onFocusShown}
      onRetry={() => {
        setAttempt((current) => current + 1);
      }}
    />
  );
};

const ignoreFocusShown = () => undefined;

type DictationFocus = {
  /** Where a link that opened the page points: the microphone choice. */
  focus: "microphone" | null;
  onFocusShown: () => void;
};

// These editors already explain a refusal beside the control. Keep the
// notice visible elsewhere when leaving an editor triggers its save.
const inlineFailureTab = new Map([
  ["dictation_set_cleanup_instructions", "cleanup"],
  ["dictation_set_instruction_phrases", "cleanup"],
  ["dictation_set_stop_phrases", "basics"],
  ["dictation_set_app_settings", "perApp"],
  ["dictation_set_custom_words", "words"],
  ["dictation_set_learn_from_edits", "words"],
  ["dictation_remove_model", "transcription"],
]);

const DictationPage = ({
  focus,
  onFocusShown,
  onRetry,
}: DictationFocus & { onRetry: () => void }) => {
  const t = useTranslations("dictation");
  const locale = useDesktopLanguage();
  const layout = useKeyboardLayout();
  const [snapshot, setSnapshot] = useState<DictationSnapshot | null>(null);
  // A new grant may offer different providers and retention terms.
  const [cloudGrant, setCloudGrant] = useState(0);
  const [failures, setFailures] = useState<string[]>([]);
  const discarded = useRef(new Map<string, number>());
  const showSnapshot = (next: DictationSnapshot | null, ticket: number) => {
    // A disabled editor drops its draft, including any refusal arriving
    // after the editor has gone away.
    const closed: string[] = [];
    if (!next?.enabled || !next.cleanup) {
      closed.push("dictation_set_cleanup_instructions");
    }
    if (!next?.enabled || next.keyMode !== "holdOrLock") {
      closed.push("dictation_set_stop_phrases");
    }
    for (const command of closed) {
      discarded.current.set(command, ticket);
    }
    setFailures((current) =>
      current.length
        ? current.filter((entry) => !closed.includes(entry))
        : current,
    );
    if (next?.access !== "available" || next.cloudAccess !== "available") {
      setCloudGrant(ticket);
    }
    setSnapshot(next);
  };
  // A failed read says so and offers another, rather than leaving the page
  // empty until the next change event.
  const [read, setRead] = useState<"pending" | "failed" | "done">("pending");
  const order = useRef<SnapshotOrder>({ shown: 0, started: 0 });
  const savingWords = useRef(false);
  const tSettings = useTranslations("clipboardSettings");
  const [selectedTab, setTab] = useState("basics");
  const tab = focus === "microphone" ? "basics" : selectedTab;

  useMountEffect(() => {
    let disposed = false;
    const refresh = async () => {
      const ticket = takeTicket(order.current);
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("dictation_get_snapshot"),
      );
      if (disposed || !isLatest(order.current, ticket)) {
        return;
      }
      const next =
        Result.isOk(result) && isDictationSnapshot(result.value)
          ? result.value
          : null;
      showSnapshot(next, ticket);
      setRead(next === null ? "failed" : "done");
    };
    const stopListening = subscribeDesktopEvent({
      event: "dictation-changed",
      handler: () => {
        void refresh();
      },
      onError: (rejection) => {
        // No read brings the page back, only a retry, which subscribes again.
        disposed = true;
        reportMainSubscriptionFailure(rejection);
        setSnapshot(null);
        setRead("failed");
      },
    });
    // The system settings a note points to change while the window is away.
    const onFocus = () => {
      void refresh();
    };
    void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      stopListening();
      window.removeEventListener("focus", onFocus);
    };
  });

  if (read === "failed") {
    return <DictationReadFailed onRetry={onRetry} />;
  }

  if (snapshot === null || snapshot.access === "unavailable") {
    return null;
  }

  if (snapshot.access === "managed") {
    return <SettingsPageHeader description={t("managed")} title={t("title")} />;
  }

  const holdKeyOptions = (holdKey: HoldKey) => ({
    holdKey,
    keys: snapshot.keys,
    layout,
    locale,
    platform: DESKTOP_PLATFORM,
    right: (key: string) => t("holdKey.right", { key }),
  });
  const shortcut = formatHoldKey(holdKeyOptions(snapshot.holdKey));

  /** Asks the native side for a change and shows the snapshot it answers
   *  with, unless an answer to a later read or change is already shown.
   *  Resolves to whether the native side made the change. */
  const change = async (
    command: string,
    args?: InvokeArgs,
  ): Promise<boolean> => {
    const ticket = takeTicket(order.current);
    const result = await Result.tryPromise(async () =>
      invoke<DictationSnapshot>(command, args),
    );
    const saved = Result.isOk(result) && isDictationSnapshot(result.value);
    if (ticket <= (discarded.current.get(command) ?? 0)) {
      return saved;
    }
    setFailures((current) => {
      if (saved) {
        return current.filter((entry) => entry !== command);
      }
      return current.includes(command) ? current : [...current, command];
    });
    if (saved && isLatest(order.current, ticket)) {
      showSnapshot(result.value, ticket);
    }
    return saved;
  };

  const setEnabled = async (enabled: boolean) => {
    await change("dictation_set_enabled", { enabled });
  };

  // One write of the list at a time: the editor and an import each send
  // the whole list as shown, so a second sent before the first answers
  // would undo the first. A refused write reads as not saved.
  const setCustomWords = async (words: DictationCustomWord[]) => {
    if (savingWords.current) {
      return false;
    }
    savingWords.current = true;
    return await withCleanup(
      async () => await change("dictation_set_custom_words", { words }),
      () => {
        savingWords.current = false;
      },
    );
  };

  return (
    <div className="flex flex-col gap-6">
      <SettingsPageHeader
        action={
          <Switch
            aria-describedby="dictation-switch-description"
            aria-label={t("title")}
            checked={snapshot.enabled}
            onCheckedChange={(enabled) => {
              void setEnabled(enabled);
            }}
          />
        }
        description={
          <span id="dictation-description">
            <span hidden id="dictation-switch-description">
              {t.rich("lede", {
                key: (chunks) => <span>{chunks}</span>,
                shortcut,
              })}
            </span>
            {t.rich("holdToSpeak", {
              key: (chunks) => <Kbd className="mx-0.5">{chunks}</Kbd>,
              shortcut,
            })}
          </span>
        }
        title={t("title")}
      />
      {snapshot.shortcutTaken && (
        <p className="text-destructive-foreground text-sm">
          {t("shortcutTaken", { shortcut })}
        </p>
      )}
      {snapshot.enabled && snapshot.holdKeyWaiting && (
        <p className="text-destructive-foreground text-sm" role="status">
          {DESKTOP_PLATFORM === "mac"
            ? t("holdKey.waiting", { shortcut })
            : t("holdKey.unavailable", { shortcut })}
        </p>
      )}
      {snapshot.failure !== null && (
        <p className="text-destructive-foreground text-sm" role="status">
          {t(dictationFailureText(snapshot.failure), {
            device:
              snapshot.failureInputDevice ?? t("microphone.systemDefault"),
          })}
          {/* Two sentences, each translated whole. */}
          {snapshot.failureKeptInHistory && ` ${t("failureKeptInHistory")}`}
        </p>
      )}
      {(snapshot.failure === "microphone" ||
        snapshot.failure === "microphoneSilent" ||
        snapshot.failure === "nothingHeard" ||
        snapshot.failure === "lidClosed") && (
        // Keyed by the failure, so a new one reads its action afresh.
        <DictationInputFix failure={snapshot.failure} key={snapshot.failure} />
      )}
      {failures.some(
        (command) => !snapshot.enabled || inlineFailureTab.get(command) !== tab,
      ) && (
        <p className="text-destructive-foreground text-sm" role="alert">
          {tSettings("errorSave")}
        </p>
      )}
      {snapshot.enabled ? (
        <DictationTabs
          cloudGrant={cloudGrant}
          discard={(command) => {
            setFailures((current) =>
              current.filter((entry) => entry !== command),
            );
          }}
          tab={tab}
          setTab={setTab}
          change={change}
          focus={focus}
          holdKeyCapsOf={(holdKey) => holdKeyCaps(holdKeyOptions(holdKey))}
          layout={layout}
          onFocusShown={onFocusShown}
          setCustomWords={setCustomWords}
          shortcut={shortcut}
          snapshot={snapshot}
        />
      ) : (
        <TranscribeRecordingGroup />
      )}
    </div>
  );
};

const DictationTabs = ({
  discard,
  cloudGrant,
  change,
  focus,
  holdKeyCapsOf,
  layout,
  onFocusShown,
  setCustomWords,
  shortcut,
  snapshot,
  tab,
  setTab,
}: DictationFocus & {
  discard: (command: string) => void;
  cloudGrant: number;
  tab: string;
  setTab: (tab: string) => void;
  change: (command: string, args?: InvokeArgs) => Promise<boolean>;
  holdKeyCapsOf: (holdKey: HoldKey) => Keycap[];
  layout: KeyboardLayout | null;
  setCustomWords: (words: DictationCustomWord[]) => Promise<boolean>;
  shortcut: string;
  snapshot: DictationSnapshot;
}) => {
  const t = useTranslations("dictation");
  const locale = useDesktopLanguage();
  const offer = useCloudModels(
    snapshot.cloudAccess === "available" ? cloudGrant : null,
  );
  const tDestination = useTranslations("dictation.destination");
  const [removeFailed, setRemoveFailed] = useState(false);
  const chosen =
    snapshot.destination === "cloud" &&
    snapshot.cloudAccess === "available" &&
    offer.offered !== null
      ? shownCloudModel(
          offer.offered,
          snapshot.cloudModel,
          snapshot.cloudModelUnreadable,
        )
      : null;
  const keepsAudio = chosen?.retainsData === true;
  const transcription = t("groups.transcription");
  const setLanguage = async (language: string) => {
    await change("dictation_set_language", { language });
  };

  const setDestination = async (destination: DictationDestinationValue) => {
    await change("dictation_set_destination", { destination });
  };

  const setCloudModel = async (modelId: string) => {
    await change("dictation_set_cloud_model", { modelId });
  };

  const setAppSettings = async (settings: DictationAppSetting[]) =>
    await change("dictation_set_app_settings", { settings });

  const download = async () => {
    await change("dictation_download_model");
  };

  const removeModel = async () => {
    const removed = await change("dictation_remove_model");
    setRemoveFailed(!removed);
  };

  return (
    <Tabs
      dir={getUiLocaleDirection(locale)}
      value={tab}
      onValueChange={(next: string) => {
        if (focus !== null) {
          onFocusShown();
        }
        setTab(next);
      }}
    >
      <TabsList aria-label={t("title")} size="sm" variant="underline">
        <TabsTab value="basics">{t("groups.basics")}</TabsTab>
        <Tooltip disabled={!keepsAudio}>
          <TabsTab
            value="transcription"
            render={<TooltipTrigger />}
            aria-label={
              keepsAudio
                ? `${transcription}, ${tDestination("retainsData")}`
                : undefined
            }
          >
            {transcription}
            {keepsAudio && (
              <span
                aria-hidden="true"
                className="bg-warning size-1.5 shrink-0 rounded-full"
              />
            )}
          </TabsTab>
          {keepsAudio && (
            <TooltipPopup>
              {tDestination("retainsDataTitle", {
                provider: chosen.provider ?? chosen.displayName,
              })}
            </TooltipPopup>
          )}
        </Tooltip>
        <TabsTab value="cleanup">{t("groups.cleanup")}</TabsTab>
        <TabsTab value="perApp">{t("perApp.group")}</TabsTab>
        <TabsTab value="words">{t("groups.wordsAndFixes")}</TabsTab>
      </TabsList>
      <TabsPanel keepMounted value="basics">
        <div className="flex flex-col gap-6">
          <TranscribeRecordingGroup />
          <DictationShortcutSection
            active={tab === "basics"}
            change={(command, args) => {
              void change(command, args);
            }}
            focus={focus}
            holdKeyCapsOf={holdKeyCapsOf}
            holdKeyLabel={shortcut}
            layout={layout}
            onFocusShown={() => {
              setTab("basics");
              onFocusShown();
            }}
            discardStopPhrases={() => discard("dictation_set_stop_phrases")}
            setStopPhrases={async (choice) =>
              await change("dictation_set_stop_phrases", { choice })
            }
            snapshot={snapshot}
          />
          {snapshot.keepsInHistory && (
            <p className="text-muted-foreground px-1 text-xs">
              {t("keptInHistory")}
            </p>
          )}
        </div>
      </TabsPanel>
      <TabsPanel keepMounted value="transcription">
        <div className="flex flex-col gap-6">
          <SettingsSection aria-label={transcription}>
            {snapshot.cloudAccess === "available" ? (
              <DictationDestination
                cloudModel={snapshot.cloudModel}
                chosen={chosen}
                offer={offer}
                destination={snapshot.destination}
                onDestinationChange={(destination) => {
                  void setDestination(destination);
                }}
                onModelChange={(modelId) => {
                  void setCloudModel(modelId);
                }}
              />
            ) : (
              // Without stella AI there is no choice, but where speech goes
              // is still said.
              <SettingsRow
                description={
                  snapshot.cloudAccess === "managed"
                    ? t("destination.managed")
                    : t("destination.localDescription")
                }
                id="dictation-destination"
                title={t("destination.title")}
              >
                <span className="text-muted-foreground text-sm">
                  {tDestination("local")}
                </span>
              </SettingsRow>
            )}
            {languageHasEffect(snapshot) && (
              <DictationLanguageRow
                language={snapshot.language}
                locale={locale}
                onChange={(language) => {
                  void setLanguage(language);
                }}
              />
            )}
            <DictationCitationsRow
              form={snapshot.citationForm}
              onChange={(form) => {
                void change("dictation_set_citation_form", { form });
              }}
            />
          </SettingsSection>
          {/* With stella AI the model is not needed, but a downloaded one
              can still be removed. */}
          {(snapshot.destination === "local" ||
            snapshot.model.status === "ready") && (
            <SettingsSection title={t("groups.thisComputer")}>
              <DictationModelRow
                busy={snapshot.phase !== "idle"}
                model={snapshot.model}
                modelBytes={snapshot.modelBytes}
                onDownload={() => {
                  void download();
                }}
                onRemove={() => {
                  void removeModel();
                }}
                removeFailed={removeFailed}
              />
              {snapshot.speechBackend === null ? null : (
                <DictationSpeechBackendRow backend={snapshot.speechBackend} />
              )}
            </SettingsSection>
          )}
        </div>
      </TabsPanel>
      <TabsPanel keepMounted value="cleanup">
        <div className="flex flex-col gap-6">
          <DictationCleanupSection
            discard={discard}
            change={change}
            snapshot={snapshot}
          />
        </div>
      </TabsPanel>
      <TabsPanel keepMounted value="perApp">
        <div className="flex flex-col gap-6">
          <DictationAppSettings
            cloudOnlyForApps={
              !snapshot.cleanup && cleanupRoute(snapshot) === "nowInCloud"
            }
            languages={snapshot.language.supported}
            onChange={setAppSettings}
            recentApps={snapshot.recentApps}
            settings={snapshot.appSettings}
          />
        </div>
      </TabsPanel>
      <TabsPanel keepMounted value="words">
        <div className="flex flex-col gap-6">
          {/* stella AI, cleanup and the speech model here take the words;
              without cleanup, the local text is also spelled with them. */}
          <DictationCustomWords
            onChange={setCustomWords}
            words={snapshot.customWords}
          />
          <DictationLearnedFixes
            learnFromEdits={{
              onChange: async (choice) =>
                await change("dictation_set_learn_from_edits", {
                  choice,
                }),
              seconds: snapshot.learnFromEditsSeconds,
              state: snapshot.learnFromEdits,
            }}
            shortcut={formatShortcut({
              keys: snapshot.fixKeys,
              layout,
              locale,
              platform: DESKTOP_PLATFORM,
            })}
          />
        </div>
      </TabsPanel>
    </Tabs>
  );
};

/** The key to hold, the microphone, the sounds and the shortcut that types
 *  the last dictation again. */
const DictationShortcutSection = ({
  active,
  change,
  focus,
  holdKeyCapsOf,
  holdKeyLabel,
  layout,
  onFocusShown,
  discardStopPhrases,
  setStopPhrases,
  snapshot,
}: Pick<DictationFocus, "focus" | "onFocusShown"> & {
  active: boolean;
  change: (command: string, args: InvokeArgs) => void;
  holdKeyCapsOf: (holdKey: HoldKey) => Keycap[];
  /** The chosen hold key as text, for sentences that name it. */
  holdKeyLabel: string;
  layout: KeyboardLayout | null;
  discardStopPhrases: () => void;
  setStopPhrases: React.ComponentProps<
    typeof DictationVoicePhrasesRow
  >["onChange"];
  snapshot: DictationSnapshot;
}) => {
  const t = useTranslations("dictation");
  const locale = useLocale();
  return (
    <SettingsSection title={t("groups.shortcut")}>
      {snapshot.holdKeys.length > 1 && (
        <DictationHoldKeyRow
          shortcut={holdKeyLabel}
          holdKey={snapshot.holdKey}
          holdKeys={snapshot.holdKeys}
          caps={holdKeyCapsOf}
          systemResponds={snapshot.systemRespondsToHoldKey}
          onChange={(holdKey) => {
            change("dictation_set_hold_key", { holdKey });
          }}
        />
      )}
      <DictationKeyModeRow
        keyMode={snapshot.keyMode}
        keyModes={snapshot.keyModes}
        lockGestures={snapshot.lockGestures}
        onChange={(keyMode) => {
          change("dictation_set_key_mode", { keyMode });
        }}
        shortcut={holdKeyLabel}
      />
      {snapshot.keyMode === "holdOrLock" && (
        <DictationVoicePhrasesRow
          command="stop"
          copy={{
            description: t("stopPhrases.description"),
            label: t("stopPhrases.phrases"),
            title: t("stopPhrases.title"),
          }}
          onDiscard={discardStopPhrases}
          onChange={setStopPhrases}
          phrases={snapshot.stopPhrases}
        />
      )}
      <DictationMicrophoneRow
        active={active}
        focused={focus === "microphone"}
        onFocused={onFocusShown}
      />
      <SettingsRow id="dictation-bar-placement" title={t("barPlacement.title")}>
        <Select
          onValueChange={(placement) => {
            if (placement !== null && placement !== snapshot.barPlacement) {
              change("dictation_set_bar_placement", { placement });
            }
          }}
          value={snapshot.barPlacement}
        >
          <SelectTrigger
            aria-labelledby={settingsRowIds("dictation-bar-placement").label}
            className="w-56"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="floating">
              {t("barPlacement.floating")}
            </SelectItem>
            <SelectItem value="underIcon">
              {DESKTOP_PLATFORM === "mac"
                ? t("barPlacement.statusIconMac")
                : t("barPlacement.statusIconPc")}
            </SelectItem>
          </SelectPopup>
        </Select>
      </SettingsRow>
      <SettingsRow
        description={t("insertText.description")}
        id="dictation-insert-text"
        title={t("insertText.title")}
      >
        <Select
          onValueChange={(mode) => {
            if (mode !== null && mode !== snapshot.insertText) {
              change("dictation_set_insert_text", { mode });
            }
          }}
          value={snapshot.insertText}
        >
          <SelectTrigger
            aria-labelledby={settingsRowIds("dictation-insert-text").label}
            className="w-56"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="paste">{t("insertText.paste")}</SelectItem>
            <SelectItem value="type">{t("insertText.type")}</SelectItem>
          </SelectPopup>
        </Select>
      </SettingsRow>
      <DictationSoundsRow
        checked={snapshot.sounds}
        onChange={(sounds) => {
          change("dictation_set_sounds", { enabled: sounds });
        }}
      />
      <DictationWhileDictatingRows
        choice={snapshot.whileDictating}
        offered={snapshot.whileDictatingOffered}
        onChoice={(choice) => {
          change("dictation_set_while_dictating", { choice });
        }}
        onSpeakersOnly={(enabled) => {
          change("dictation_set_speakers_only", { enabled });
        }}
        speakersOnly={snapshot.speakersOnly}
      />
      <DictationRetypeRow
        checked={snapshot.retypeShortcut}
        onChange={(enabled) => {
          change("dictation_set_retype_shortcut", { enabled });
        }}
        shortcut={formatShortcut({
          keys: snapshot.retypeKeys,
          layout,
          locale,
          platform: DESKTOP_PLATFORM,
        })}
        taken={snapshot.retypeShortcutTaken}
      />
      <DictationFixRow
        checked={snapshot.fixShortcut}
        onChange={(enabled) => {
          change("dictation_set_fix_shortcut", { enabled });
        }}
        shortcut={formatShortcut({
          keys: snapshot.fixKeys,
          layout,
          locale,
          platform: DESKTOP_PLATFORM,
        })}
        taken={snapshot.fixShortcutTaken}
      />
    </SettingsSection>
  );
};

/** Where a recording on disk is transcribed: its own window, offered
 *  wherever dictation is, whether or not the shortcut is on. */
const TranscribeRecordingGroup = () => {
  const t = useTranslations("dictation.transcribeRecording");
  const [openFailed, setOpenFailed] = useState(false);
  const open = async () => {
    const result = await Result.tryPromise(async () =>
      invoke("transcribe_open"),
    );
    setOpenFailed(Result.isError(result));
  };
  return (
    <SettingsSection>
      <SettingsRow
        description={t("limit")}
        id="dictation-transcribe-recording"
        title={<DictationDetail detail={t("description")} title={t("title")} />}
      >
        <Button
          onClick={() => {
            void open();
          }}
          variant="outline"
        >
          {t("open")}
        </Button>
      </SettingsRow>
      {openFailed ? (
        <li
          className="text-destructive-foreground px-4 pb-3 text-xs"
          role="alert"
        >
          {t("failed")}
        </li>
      ) : null}
    </SettingsSection>
  );
};

/** The page's title, what failed and the one action that reads again. */
const DictationReadFailed = ({ onRetry }: { onRetry: () => void }) => {
  const t = useTranslations("dictation");
  const tSettings = useTranslations("settings");
  return (
    <div className="flex flex-col gap-6">
      <SettingsPageHeader title={t("title")} />
      <div className="flex items-center justify-between gap-4 px-1">
        <p className="text-destructive-foreground text-sm" role="alert">
          {t("settingsUnread")}
        </p>
        <Button onClick={onRetry} variant="outline">
          {tSettings("tryAgain")}
        </Button>
      </div>
    </div>
  );
};

/** Which key dictation listens for, from what this computer offers: shown
 *  as keycaps with a Change button, like the clipboard shortcut, but chosen
 *  from a list because only these keys can be held on their own. */
const DictationHoldKeyRow = ({
  shortcut,
  caps,
  holdKey,
  holdKeys,
  systemResponds,
  onChange,
}: {
  shortcut: string;
  caps: (holdKey: HoldKey) => Keycap[];
  holdKey: HoldKey;
  holdKeys: readonly HoldKey[];
  systemResponds: boolean;
  onChange: (holdKey: HoldKey) => void;
}) => {
  const t = useTranslations("dictation.holdKey");
  // The same word as the clipboard shortcut's button.
  const tShortcut = useTranslations("shortcut");
  const ids = settingsRowIds("dictation-hold-key");
  return (
    <SettingsRow
      footer={systemResponds && <DictationSystemKeyNote shortcut={shortcut} />}
      id="dictation-hold-key"
      title={
        <DictationDetail
          detail={
            systemResponds
              ? `${t("description")} ${t("systemRespondsMac", { shortcut })}`
              : t("description")
          }
          title={t("title")}
        />
      }
    >
      <ShortcutKeysControl caps={caps(holdKey)}>
        <Menu>
          <MenuTrigger
            render={
              <Button
                aria-labelledby={`${ids.control} ${ids.label}`}
                id={ids.control}
                variant="outline"
              />
            }
          >
            {tShortcut("change")}
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuRadioGroup
              onValueChange={(value) => {
                if (isHoldKey(value)) {
                  onChange(value);
                }
              }}
              value={holdKey}
            >
              {holdKeys.map((value) => (
                <MenuRadioItem closeOnClick key={value} value={value}>
                  <Keycaps caps={caps(value)} />
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      </ShortcutKeysControl>
    </SettingsRow>
  );
};

/** Whether a short sound marks the start and the end of recording. */
const DictationSoundsRow = ({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (enabled: boolean) => void;
}) => {
  const t = useTranslations("dictation.sounds");
  const ids = settingsRowIds("dictation-sounds");
  return (
    <SettingsRow
      id="dictation-sounds"
      title={
        <DictationDetail
          descriptionId={ids.description}
          detail={t("description")}
          title={t("title")}
        />
      }
    >
      <Switch
        aria-describedby={ids.description}
        aria-labelledby={ids.label}
        checked={checked}
        onCheckedChange={onChange}
      />
    </SettingsRow>
  );
};

/** The shortcut that types the last dictation again; the tray offers the
 *  same whether or not it is on. */
const DictationRetypeRow = ({
  checked,
  onChange,
  shortcut,
  taken,
}: {
  checked: boolean;
  onChange: (enabled: boolean) => void;
  shortcut: string;
  taken: boolean;
}) => {
  const t = useTranslations("dictation.retype");
  const ids = settingsRowIds("dictation-retype");
  return (
    <SettingsRow
      description={checked && taken ? t("taken", { shortcut }) : undefined}
      id="dictation-retype"
      title={
        checked && taken ? (
          t("title")
        ) : (
          <DictationDetail
            descriptionId={ids.description}
            detail={t("description", { shortcut })}
            title={t("title")}
          />
        )
      }
    >
      <Switch
        aria-describedby={ids.description}
        aria-labelledby={ids.label}
        checked={checked}
        onCheckedChange={onChange}
      />
    </SettingsRow>
  );
};

/** The shortcut that opens the panel fixing a dictation's words; the tray
 *  offers the same whether or not it is on. */
const DictationFixRow = ({
  checked,
  onChange,
  shortcut,
  taken,
}: {
  checked: boolean;
  onChange: (enabled: boolean) => void;
  shortcut: string;
  taken: boolean;
}) => {
  const t = useTranslations("dictation.fix");
  const ids = settingsRowIds("dictation-fix");
  return (
    <SettingsRow
      description={checked && taken ? t("taken", { shortcut }) : undefined}
      id="dictation-fix"
      title={
        checked && taken ? (
          t("title")
        ) : (
          <DictationDetail
            descriptionId={ids.description}
            detail={t("description", { shortcut })}
            title={t("title")}
          />
        )
      }
    >
      <Switch
        aria-describedby={ids.description}
        aria-labelledby={ids.label}
        checked={checked}
        onCheckedChange={onChange}
      />
    </SettingsRow>
  );
};

/** AI cleanup: the switch, how it writes, and what it may also read. */
type CleanupSettingsProps = {
  discard: (command: string) => void;
  change: (command: string, args?: InvokeArgs) => Promise<boolean>;
  snapshot: DictationSnapshot;
};

const DictationCleanupSection = ({
  change,
  discard,
  snapshot,
}: CleanupSettingsProps) => {
  const t = useTranslations("dictation");
  const cleanupIds = settingsRowIds("dictation-cleanup");

  const setCleanup = async (cleanup: boolean) => {
    await change("dictation_set_cleanup", { enabled: cleanup });
  };

  const setShare = async (
    command:
      | "dictation_set_share_text_before_cursor"
      | "dictation_set_share_window_title",
    enabled: boolean,
  ) => {
    await change(command, { enabled });
  };

  // With the place offered, its own row says where the text goes.
  const placed = offersCleanupPlace(snapshot);
  const description = () => {
    if (
      placed ||
      snapshot.cleanupComputerMiss === "notPermitted" ||
      snapshot.cleanupComputerMiss === "serverUpdate"
    ) {
      return `${t("cleanup.description")} ${t("cleanup.toldAppKind")}`;
    }
    return snapshot.destination === "cloud"
      ? `${t("cleanup.descriptionCloud")} ${t("cleanup.toldAppKind")}`
      : `${t("cleanup.description")} ${t("cleanup.toldAppKind")} ${t("cleanupPlace.cloudDescription")}`;
  };

  return (
    <SettingsSection aria-label={t("groups.cleanup")}>
      <SettingsRow
        description={t("cleanup.appType")}
        footer={
          !placed && snapshot.cleanup ? (
            <CleanupNotice route={cleanupRoute(snapshot)} />
          ) : null
        }
        id="dictation-cleanup"
        title={
          <DictationDetail
            title={t("cleanup.title")}
            descriptionId="dictation-cleanup-detail"
            detail={description()}
          />
        }
      >
        <Switch
          aria-describedby="dictation-cleanup-detail"
          aria-labelledby={cleanupIds.label}
          checked={snapshot.cleanup}
          onCheckedChange={(cleanup) => {
            void setCleanup(cleanup);
          }}
        />
      </SettingsRow>
      {/* Read the offer anew on enable, keeping focus on the switch. */}
      <CleanupModelSettings
        key={snapshot.cleanup ? "on" : "off"}
        change={change}
        discard={discard}
        snapshot={snapshot}
      />
      {/* Listened for with cleanup off too: the instruction is then left
          out, never typed. */}
      <DictationVoicePhrasesRow
        command="instruction"
        onDiscard={() => discard("dictation_set_instruction_phrases")}
        copy={{
          description: t("instructionPhrases.description"),
          label: t("instructionPhrases.phrases"),
          title: t("instructionPhrases.title"),
        }}
        onChange={async (choice) =>
          await change("dictation_set_instruction_phrases", { choice })
        }
        phrases={snapshot.instructionPhrases}
      />
      {/* What cleanup may also read; offered only while it runs. */}
      <DictationSwitchRow
        checked={snapshot.shareWindowTitle}
        description={t("context.windowTitle.description")}
        disabled={!snapshot.cleanup}
        id="dictation-share-window-title"
        onChange={(enabled) => {
          void setShare("dictation_set_share_window_title", enabled);
        }}
        summary={t("context.windowTitle.summary")}
        title={t("context.windowTitle.title")}
      />
      {snapshot.textBeforeCursorAvailable && (
        <DictationSwitchRow
          checked={snapshot.shareTextBeforeCursor}
          description={t("context.textBeforeCursor.description", {
            limit: DESKTOP_DICTATION_CLEANUP_LIMITS.textBeforeCursorLength,
          })}
          disabled={!snapshot.cleanup}
          id="dictation-share-text-before-cursor"
          onChange={(enabled) => {
            void setShare("dictation_set_share_text_before_cursor", enabled);
          }}
          summary={t("context.textBeforeCursor.summary", {
            limit: DESKTOP_DICTATION_CLEANUP_LIMITS.textBeforeCursorLength,
          })}
          title={t("context.textBeforeCursor.title")}
        />
      )}
    </SettingsSection>
  );
};

const CleanupModelSettings = ({
  change,
  discard,
  snapshot,
}: CleanupSettingsProps) => {
  const placed = offersCleanupPlace(snapshot);
  const models = useCleanupModels(snapshot.cleanup);
  // A withdrawn or unreadable choice cannot explain the route to the speaker.
  const modelExplainsRoute =
    snapshot.cleanupPlace === "automatic" &&
    snapshot.cleanupComputerMiss === null &&
    models.status === "loaded" &&
    models.models.some(({ value }) => value === snapshot.cleanupModel);
  const setCleanupStyle = async (style: DesktopDictationCleanupStyle) => {
    await change("dictation_set_cleanup_style", { style });
  };

  const setTranslateTo = async (
    language: DesktopDictationTranslationLanguage | null,
  ) => {
    await change("dictation_set_translate_to", { language });
  };

  return (
    <>
      {placed && (
        <DictationCleanupPlaceRow
          disabled={!snapshot.cleanup}
          onChange={(place) => {
            void change("dictation_set_cleanup_place", { place });
          }}
          state={snapshot}
          modelExplainsRoute={modelExplainsRoute}
        />
      )}
      {/* How cleanup writes; offered only while it runs. */}
      <DictationCleanupStyleRow
        disabled={!snapshot.cleanup}
        onChange={(style) => {
          void setCleanupStyle(style);
        }}
        style={snapshot.cleanupStyle}
      />
      <DictationTranslateToRow
        disabled={!snapshot.cleanup}
        onChange={(language) => {
          void setTranslateTo(language);
        }}
        translateTo={snapshot.translateTo}
      />
      {/* The speaker's own guidance and the model; offered only while
          cleanup runs. */}
      {snapshot.cleanup && (
        <>
          <DictationCleanupModelRow
            cleanupModel={snapshot.cleanupModel}
            modelExplainsRoute={modelExplainsRoute}
            state={models}
            onChange={async (model) =>
              await change("dictation_set_cleanup_model", { model })
            }
            placed={placed}
          />
          <DictationCleanupInstructionsRow
            instructions={snapshot.cleanupInstructions}
            onDiscard={() => discard("dictation_set_cleanup_instructions")}
            onSave={async (instructions) =>
              await change("dictation_set_cleanup_instructions", {
                instructions,
              })
            }
          />
        </>
      )}
    </>
  );
};

const DictationCleanupStyleRow = ({
  disabled,
  onChange,
  style,
}: {
  disabled: boolean;
  onChange: (style: DesktopDictationCleanupStyle) => void;
  style: DesktopDictationCleanupStyle;
}) => {
  const t = useTranslations("dictation.cleanupStyle");
  const ids = settingsRowIds("dictation-cleanup-style");
  return (
    <SettingsRow
      depth="nested"
      disabled={disabled}
      id="dictation-cleanup-style"
      title={
        <DictationDetail
          descriptionId={ids.description}
          detail={t(`${style}.description`)}
          title={t("title")}
        />
      }
    >
      <Select
        disabled={disabled}
        onValueChange={(value) => {
          if (isCleanupStyle(value)) {
            onChange(value);
          }
        }}
        value={style}
      >
        <SelectTrigger
          aria-describedby={ids.description}
          aria-labelledby={ids.label}
          className="w-44"
        >
          <SelectValue>
            {(value: unknown) =>
              isCleanupStyle(value) ? t(`${value}.title`) : null
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {DESKTOP_DICTATION_CLEANUP_STYLES.map((value) => (
            <SelectItem key={value} value={value}>
              {t(`${value}.title`)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
};

const DictationTranslateToRow = ({
  disabled,
  onChange,
  translateTo,
}: {
  disabled: boolean;
  onChange: (language: DesktopDictationTranslationLanguage | null) => void;
  translateTo: DesktopDictationTranslationLanguage | null;
}) => {
  const t = useTranslations("dictation.translateTo");
  const ids = settingsRowIds("dictation-translate-to");
  const label = (value: unknown) =>
    isTranslationLanguage(value) ? displayLanguageName(value) : t("off");
  return (
    <SettingsRow
      depth="nested"
      disabled={disabled}
      id="dictation-translate-to"
      title={
        <DictationDetail
          descriptionId={ids.description}
          detail={t("description")}
          title={t("title")}
        />
      }
    >
      <Select
        disabled={disabled}
        onValueChange={(value) => {
          onChange(isTranslationLanguage(value) ? value : null);
        }}
        value={translateTo ?? NO_TRANSLATION}
      >
        <SelectTrigger
          aria-describedby={ids.description}
          aria-labelledby={ids.label}
          className="w-44"
        >
          <SelectValue>{label}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value={NO_TRANSLATION}>{t("off")}</SelectItem>
          {DESKTOP_DICTATION_TRANSLATION_LANGUAGES.map((value) => (
            <SelectItem key={value} value={value}>
              {displayLanguageName(value)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
};

/** Whether dictated legal citations are written in citation form. */
const DictationCitationsRow = ({
  form,
  onChange,
}: {
  form: DictationCitationForm;
  onChange: (form: DictationCitationForm) => void;
}) => {
  const t = useTranslations("dictation.citations");
  const ids = settingsRowIds("dictation-citations");
  return (
    <SettingsRow
      id="dictation-citations"
      title={
        <DictationDetail
          descriptionId={ids.description}
          detail={t("description")}
          title={t("title")}
        />
      }
    >
      <Switch
        aria-describedby={ids.description}
        aria-labelledby={ids.label}
        checked={form === "written"}
        onCheckedChange={(checked) => {
          onChange(checked ? "written" : "as-dictated");
        }}
      />
    </SettingsRow>
  );
};

/** An opt-in switch under AI cleanup, with what it sends; dimmed and
 *  disabled while cleanup is off. */
const DictationSwitchRow = ({
  checked,
  description,
  disabled,
  id,
  onChange,
  summary,
  title,
}: {
  checked: boolean;
  description: string;
  disabled: boolean;
  id: string;
  onChange: (enabled: boolean) => void;
  summary: string;
  title: string;
}) => {
  const ids = settingsRowIds(id);
  return (
    <SettingsRow
      depth="nested"
      description={summary}
      disabled={disabled}
      id={id}
      title={
        <DictationDetail
          title={title}
          detail={description}
          descriptionId={`${id}-detail`}
        />
      }
    >
      <Switch
        aria-describedby={`${id}-detail`}
        aria-labelledby={ids.label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </SettingsRow>
  );
};

/** Which language dictation expects: automatic (this computer's languages)
 *  or one the speech model lists, named in its own language. */
const DictationLanguageRow = ({
  language,
  locale,
  onChange,
}: {
  language: DictationLanguage;
  locale: string;
  onChange: (language: string) => void;
}) => {
  const t = useTranslations("dictation.language");
  const ids = settingsRowIds("dictation-language-row");
  const items = [AUTOMATIC_LANGUAGE, ...language.supported];
  const automatic =
    language.inferred.length === 0
      ? t("automatic")
      : t("automaticWith", {
          languages: new Intl.ListFormat(locale, {
            type: "conjunction",
          }).format(language.inferred.map((code) => displayLanguageName(code))),
        });
  const label = (item: string) =>
    item === AUTOMATIC_LANGUAGE ? automatic : displayLanguageName(item);

  return (
    <SettingsRow
      id="dictation-language-row"
      title={
        <DictationDetail
          descriptionId={ids.description}
          detail={t("description")}
          title={t("title")}
        />
      }
    >
      <Combobox<string>
        autoHighlight
        items={items}
        itemToStringLabel={label}
        onValueChange={(value) => {
          if (value !== null && value !== language.choice) {
            onChange(value);
          }
        }}
        value={
          items.includes(language.choice) ? language.choice : AUTOMATIC_LANGUAGE
        }
      >
        <ComboboxInput
          aria-describedby={ids.description}
          aria-labelledby={ids.label}
          className="w-60"
          id="dictation-language"
          showTrigger={false}
        />
        <ComboboxPopup align="end">
          <ComboboxList>
            {(item: string) => (
              <ComboboxItem key={item} value={item}>
                {label(item)}
              </ComboboxItem>
            )}
          </ComboboxList>
          <ComboboxEmpty>{t("noResults")}</ComboboxEmpty>
        </ComboboxPopup>
      </Combobox>
    </SettingsRow>
  );
};

/** The speech model on this computer: its state and the one action that
 *  changes it. Its licence is behind the title. */
const DictationModelRow = ({
  busy,
  model,
  modelBytes,
  onDownload,
  onRemove,
  removeFailed,
}: {
  /** A dictation is running, so the model cannot be removed now. */
  busy: boolean;
  model: DictationModel;
  modelBytes: number;
  onDownload: () => void;
  onRemove: () => void;
  removeFailed: boolean;
}) => {
  const t = useTranslations("dictation");
  const size = Math.round(modelBytes / BYTES_PER_MEGABYTE);

  return (
    <SettingsRow
      description={<DictationModelState model={model} size={size} />}
      footer={
        model.status === "ready" && removeFailed ? (
          <p className="text-destructive-foreground text-xs" role="alert">
            {t("removeFailed")}
          </p>
        ) : null
      }
      id="dictation-model"
      title={
        <DottedDetail detail={t("modelAttribution")} title={t("speechModel")}>
          {t("speechModel")}
        </DottedDetail>
      }
    >
      <DictationModelAction
        busy={busy}
        model={model}
        onDownload={onDownload}
        onRemove={onRemove}
        size={size}
      />
    </SettingsRow>
  );
};

/** Where the speech model runs, and why on the processor after the graphics
 *  card failed starting it. */
const DictationSpeechBackendRow = ({ backend }: { backend: SpeechBackend }) => {
  const t = useTranslations("dictation");
  return (
    <SettingsRow
      description={t(SPEECH_BACKEND_LABELS[backend])}
      id="dictation-speech-backend"
      title={t("speechBackend.title")}
    />
  );
};

const DictationModelState = ({
  model,
  size,
}: {
  model: DictationModel;
  size: number;
}) => {
  const t = useTranslations("dictation");
  switch (model.status) {
    case "ready":
      return t("modelInstalled", { size });
    case "downloading":
      return (
        <span role="status">
          {t("downloading", {
            percent: Math.floor((model.received / model.total) * PERCENT),
          })}
        </span>
      );
    case "failed":
      return t("downloadFailed");
    case "missing":
      return t("modelNeeded");
    default:
      model satisfies never;
      return panic("Unknown speech model status");
  }
};

const DictationModelAction = ({
  busy,
  model,
  onDownload,
  onRemove,
  size,
}: {
  busy: boolean;
  model: DictationModel;
  onDownload: () => void;
  onRemove: () => void;
  size: number;
}) => {
  const t = useTranslations("dictation");
  switch (model.status) {
    case "ready":
      return (
        <Button
          disabled={busy}
          disabledReason={t("dictationInProgress")}
          onClick={onRemove}
          variant="ghost"
        >
          {t("removeModel")}
        </Button>
      );
    case "downloading":
      return null;
    case "failed":
    case "missing":
      return (
        <Button onClick={onDownload} variant="outline">
          {t("download", { size })}
        </Button>
      );
    default:
      model satisfies never;
      return panic("Unknown speech model status");
  }
};
