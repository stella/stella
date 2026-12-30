import { expect } from "@playwright/test";
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { panic } from "better-result";

import type { ActivitySettingsSnapshot } from "../../src/activity/activity-types";
import type { AgentsPhase } from "../../src/mainview/agents-phase";
import type { AntigravityStatus } from "../../src/mainview/antigravity-status";
import type { ChatGptStatus } from "../../src/mainview/chatgpt-status";
import type { ClaudeCodeStatus } from "../../src/mainview/claude-code-status";
import type { MicrophonesSnapshot } from "../../src/mainview/dictation-microphone";
import type { HarnessStatus } from "../../src/mainview/harness-install-status";
import { ONBOARDING_STEPS } from "../../src/onboarding/onboarding-types";
import type {
  ConnectedAccount,
  OnboardingSnapshot,
} from "../../src/onboarding/onboarding-types";
import type { ActivitySetupSnapshot } from "../../src/onboarding/use-activity-setup";
import type { DesktopAppearance } from "../../src/shared/desktop-appearance";
import type {
  PermissionsSnapshot,
  PermissionStatus,
} from "../../src/shared/permissions";
import type { AppSnapshot, DesktopAccountSnapshot } from "../../src/shared/rpc";
import type { ClipboardShortcutSnapshot } from "../../src/shared/shortcut-keys";
import {
  DESKTOP_WINDOW_SIZES,
  DICTATION_NOTICE_SIZE,
} from "../desktop-window-sizes";
import type { DesktopWindowSize } from "../desktop-window-sizes";
import { linesForAnotherSystem } from "../system-wording";
import { lettersWithoutAppFace } from "./app-typeface";
import {
  ACCOUNT,
  ACTIVITY_SETTINGS,
  APP_STATE,
  CLEANUP_MODELS,
  CLIPBOARD_SETTINGS,
  CLOUD_MODELS,
  CONNECTED_ACCOUNT,
  DICTATION_READY,
  MICROPHONES,
  PERMISSIONS,
  SETTINGS_DICTATION,
  SETTINGS_DICTATION_WINDOWS,
  SETUP_PERMISSIONS,
  SHORTCUT,
  SIGNING_CERTIFICATES,
  SIGNING_DRIVER,
} from "./fixtures/desktop-window-snapshots";
import {
  installTauriIpc,
  tauriInvocations,
  unexpectedTauriCalls,
} from "./tauri-ipc";

/**
 * Drives the settings and setup windows without Tauri: the page is the real
 * app entry, the native side answers from fixed, realistic snapshots, and
 * the viewport is the window's native size.
 */

/** The text a reader sees, one line per block: hidden text is left out, and
 *  words in two blocks never read as one sentence. */
const shownText = async (page: Page) =>
  await page.evaluate(() => {
    const blocks = new Map<Element, string>();
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let block = node.parentElement;
      if (!block?.checkVisibility({ visibilityProperty: true })) {
        continue;
      }
      while (
        block.parentElement &&
        getComputedStyle(block).display === "inline"
      ) {
        block = block.parentElement;
      }
      blocks.set(block, `${blocks.get(block) ?? ""}${node.textContent ?? ""}`);
    }
    return [...blocks.values()].join("\n");
  });

/** The lines on screen written for the users of another system. */
export const wordingForAnotherSystem = async (
  page: Page,
  platform: DesktopTestPlatform,
) => linesForAnotherSystem(await shownText(page), platform);

/** The platform decides copy, title-bar insets and modifier order. */
export const DESKTOP_USER_AGENTS = {
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
  windows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
} as const;

export type DesktopTestPlatform = keyof typeof DESKTOP_USER_AGENTS;

/** The smallest distance any text or control keeps from a window edge. */
export const WINDOW_EDGE_INSET = 16;

export type WindowVariant = {
  language: string;
  platform: DesktopTestPlatform;
  scheme: "dark" | "light";
};

/** The variants every window is checked in. */
export const WINDOW_VARIANTS = [
  { language: "en", platform: "mac", scheme: "light" },
  { language: "en", platform: "mac", scheme: "dark" },
  // The widest catalogue, so copy that only just fits in English is caught.
  { language: "de", platform: "mac", scheme: "light" },
  // The tallest: its activity step needs the most height.
  { language: "fr", platform: "mac", scheme: "light" },
  { language: "en", platform: "windows", scheme: "light" },
] as const satisfies readonly WindowVariant[];

/** The menu the native side lists with every feature on. */
export const TRAY_MENU: OnboardingSnapshot["trayMenu"] = [
  [
    { feature: "clipboard", label: "Clipboard", submenu: false },
    { feature: "dictation", label: "Dictate", submenu: true },
    { feature: null, label: "Transcribe", submenu: false },
    { feature: "activity", label: "Activity", submenu: true },
  ],
  [{ feature: null, label: "Settings", submenu: false }],
  [{ feature: null, label: "Quit stella desktop", submenu: false }],
];

const tour = (step: OnboardingSnapshot["step"]): OnboardingSnapshot => ({
  activityAvailable: true,
  clipboardAvailable: true,
  activityPermissions: ["accessibility"],
  dictationAvailable: true,
  dictationPermissions: ["microphone", "accessibility"],
  linked: false,
  mode: { type: "tour" },
  step,
  steps: [...ONBOARDING_STEPS],
  // The native side reads the icon's place for the last step only.
  trayLocation: step === "done" ? { along: 0.78, edge: "top" } : null,
  trayMenu: step === "done" ? TRAY_MENU : [],
  menuBarIcons: {
    battery: null,
    controlCenter: null,
    search: null,
    wifi: null,
  },
  taskbarDate: step === "done" ? "12/23/2026" : null,
});

/** Every screen the setup window shows: the tour's steps and both other modes.
 *  The tour's first step is the opening, which asks for nothing and passes by
 *  itself: `openHeldOpening` shows it. */
export const ONBOARDING_SCREENS = [
  ...ONBOARDING_STEPS.map((step, index) => ({
    name: `${String(index + 1).padStart(2, "0")}-${step}`,
    snapshot: tour(step),
  })).filter(({ snapshot }) => snapshot.step !== "welcome"),
  {
    name: "02-connect-connected",
    snapshot: { ...tour("connect"), linked: true },
  },
  {
    name: "fix",
    snapshot: {
      ...tour("welcome"),
      mode: { permissions: ["accessibility", "notifications"], type: "fix" },
    },
  },
  {
    name: "introduce",
    snapshot: {
      ...tour("welcome"),
      mode: { feature: "activityTimeline", type: "introduce" },
    },
  },
  {
    name: "introduce-dictation",
    snapshot: {
      ...tour("welcome"),
      mode: { feature: "dictation", type: "introduce" },
    },
  },
  // A taskbar along the bottom, with the icon near the clock.
  {
    name: "08-done-taskbar",
    snapshot: {
      ...tour("done"),
      trayLocation: { along: 0.94, edge: "bottom" },
    },
  },
  // An icon the OS cannot place, such as one in a hidden overflow area.
  {
    name: "08-done-unplaced",
    snapshot: { ...tour("done"), trayLocation: null },
  },
] as const satisfies readonly { name: string; snapshot: OnboardingSnapshot }[];

type Subscriptions = {
  chatGpt: ChatGptStatus;
  claudeCode: ClaudeCodeStatus;
  antigravity: AntigravityStatus;
  afterCheck?: AntigravityStatus;
  harnesses: HarnessStatus[];
};

type WindowFixture = {
  subscriptions?: Subscriptions | undefined;
  /** The saved appearance. */
  appearance: DesktopAppearance;
  /** The activity settings, or null while the feature is off. */
  activity: ActivitySettingsSnapshot | null;
  /** The linked account, or null when reading it fails. */
  account: DesktopAccountSnapshot | null;
  appState: AppSnapshot;
  /** The region's stella AI transcription models. */
  cloudModels: unknown;
  /** The models the organization offers for cleanup besides automatic. */
  cleanupModels: unknown;
  /** The dictation snapshot. */
  dictation: Record<string, unknown>;
  /** What the dictation notice panel offers, where that window is open. */
  dictationNotice?: unknown;
  /** The microphones Settings → Dictation lists. */
  microphones: MicrophonesSnapshot;
  language: string;
  onboarding: OnboardingSnapshot | null;
  /** Where a step change leads; without it the native side never answers and
   *  the step stays on view. */
  onboardingNext?: OnboardingSnapshot | undefined;
  permissions: PermissionsSnapshot;
  /** What the OS answers when the window asks for a permission. */
  requestOutcome: PermissionStatus;
  shortcut: ClipboardShortcutSnapshot;
  /** The smart card driver setting, or null where it is not offered. */
  signingCertificates: unknown;
  signingDriver: unknown;
  /** The clipboard settings, where the window shows them. */
  clipboardSettings?: typeof CLIPBOARD_SETTINGS;
  /** What is left of the agents once they were turned off; on by default. */
  agentsPhase?: AgentsPhase | undefined;
  /** The page's function that reads the connected account in setup. */
  readAccount?: string;
};

/** The page's own name for the test's answer to a read of the account. */
const READ_ACCOUNT = "readConnectedAccount";

const opened = new WeakSet<Page>();

/** The language each browser context's windows speak. They keep it in storage
 *  they share, where it wins over the one a later window asks for. */
const contextLanguage = new WeakMap<BrowserContext, string>();

/** One window per page: which of two fixtures a page would load first is up
 *  to the browser's engine. */
const openWindow = async (
  page: Page,
  {
    fixture,
    motion = "reduce",
    path,
    platform,
    scheme,
    size,
    windowLabel,
  }: {
    fixture: WindowFixture;
    motion?: "no-preference" | "reduce" | undefined;
    path: string;
    platform: DesktopTestPlatform;
    scheme: "dark" | "light";
    size: DesktopWindowSize;
    windowLabel: string;
  },
) => {
  if (opened.has(page)) {
    panic("Open each window on a page of its own.");
  }
  opened.add(page);
  const { language } = fixture;
  const spoken = contextLanguage.get(page.context()) ?? language;
  if (spoken !== language) {
    panic(
      `This browser context already shows ${spoken}, so a window in ${language} would show ${spoken} too. Open each language in a context of its own.`,
    );
  }
  contextLanguage.set(page.context(), language);
  await page.setViewportSize(size);
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: motion });
  await page.addInitScript((userAgent) => {
    Object.defineProperty(navigator, "userAgent", { get: () => userAgent });
  }, DESKTOP_USER_AGENTS[platform]);
  await installTauriIpc(page, {
    windowLabel,
    unhandled: "rejectAsUnexpected",
    arg: fixture,
    handlers: (data, ipc) => ({
      account_get_state: async () =>
        data.account ??
        Promise.reject(new TypeError("The account could not be read.")),
      account_record_use: () => null,
      // Without a subscription snapshot the section stays hidden, as with local agents off.
      chatgpt_auth_get_status: () => data.subscriptions?.chatGpt ?? null,
      claude_code_auth_get_status: () => data.subscriptions?.claudeCode ?? null,
      antigravity_get_status: ({ refresh }) =>
        (refresh === true ? data.subscriptions?.afterCheck : undefined) ??
        data.subscriptions?.antigravity ??
        null,
      harness_get_status: () => data.subscriptions?.harnesses ?? null,
      chatgpt_auth_open_usage: () => null,
      chatgpt_auth_disconnect: () => ({ revocationConfirmed: true }),
      claude_code_auth_sign_out: () => null,
      local_skill_folders_get: () => null,
      signing_certificates: () => data.signingCertificates,
      signing_driver_get: () => data.signingDriver,
      clipboard_get_settings: () => data.clipboardSettings ?? null,
      clipboard_create_group: (args) => {
        const settings = data.clipboardSettings;
        const color = args["color"];
        const name = args["name"];
        if (
          !settings ||
          typeof color !== "string" ||
          typeof name !== "string"
        ) {
          return null;
        }
        const group = { color, name, id: String(settings.revision) };
        data.clipboardSettings = {
          ...settings,
          groups: [...settings.groups, group],
          revision: settings.revision + 1,
        };
        return data.clipboardSettings;
      },
      clipboard_move_group: (args) => {
        const settings = data.clipboardSettings;
        const to = args["index"];
        if (
          !settings ||
          typeof to !== "number" ||
          !Number.isInteger(to) ||
          to < 0 ||
          to >= settings.groups.length
        ) {
          return null;
        }
        const group = settings.groups.find((item) => item.id === args["id"]);
        if (!group) {
          return null;
        }
        const groups = settings.groups.filter((item) => item !== group);
        groups.splice(to, 0, group);
        data.clipboardSettings = {
          ...settings,
          groups,
          revision: settings.revision + 1,
        };
        return data.clipboardSettings;
      },
      local_linked_folders_get: () => null,
      desktop_report_error: () => null,
      desktop_report_timing: () => null,
      get_desktop_appearance: () => data.appearance,
      // Saved, then announced to every window, as the native side does.
      set_desktop_appearance: async (args) => {
        const next = args["appearance"];
        if (next !== "system" && next !== "light" && next !== "dark") {
          return await Promise.reject(
            new TypeError(`Unknown appearance ${String(next)}`),
          );
        }
        data.appearance = next;
        ipc.emit("desktop-appearance-changed", { appearance: next });
        return next;
      },
      get_desktop_language: () => data.language,
      get_desktop_telemetry_enabled: () => true,
      get_state: () => data.appState,
      // The updater is idle, so About shows only its check button.
      updater_state: () => ({ revision: 1, state: { status: "idle" } }),
      onboarding_get_snapshot: () => data.onboarding,
      onboarding_advance: async () => {
        if (!data.onboardingNext) {
          return await Promise.withResolvers<never>().promise;
        }
        data.onboarding = data.onboardingNext;
        return data.onboarding;
      },
      onboarding_get_account: async () => {
        const read: unknown = Reflect.get(window, data.readAccount ?? "");
        const account: unknown =
          typeof read === "function"
            ? await Reflect.apply(read, null, [])
            : null;
        return (
          account ??
          Promise.reject(new TypeError("The account could not be read."))
        );
      },
      // Opens the browser; the account arrives with the next snapshot.
      open_stella_account: () => null,
      permissions_get_snapshot: () => data.permissions,
      permissions_open_settings: () => null,
      permissions_request: (args) => {
        data.permissions = {
          rows: data.permissions.rows.map((row) =>
            row.permission === args["permission"]
              ? { ...row, status: data.requestOutcome }
              : row,
          ),
        };
        return data.permissions;
      },
      set_desktop_language: () => null,
      shortcut_get_snapshot: () => data.shortcut,
      dictation_get_snapshot: () => data.dictation,
      dictation_get_microphones: () => data.microphones,
      dictation_set_microphone: (args) => {
        const id = args["id"];
        data.microphones = {
          ...data.microphones,
          chosen: typeof id === "string" ? id : null,
        };
        return data.microphones;
      },
      dictation_test_microphone_start: () => null,
      dictation_test_microphone_stop: () => null,
      dictation_notice_get_state: () => data.dictationNotice,
      dictation_notice_respond: () => null,
      dictation_open_keyboard_settings: () => null,
      dictation_get_cloud_models: () =>
        data.cloudModels === "pending"
          ? Promise.withResolvers<never>().promise
          : data.cloudModels,
      dictation_get_cleanup_models: () => data.cleanupModels,
      // Nothing learned yet; Settings lists no fixes.
      dictation_learned_get: () => ({ fixes: [] }),
      dictation_learned_switch: () => ({ fixes: [] }),
      dictation_learned_delete: () => ({ fixes: [] }),
      // Each change answers with the snapshot it leaves, as the native side
      // does, so a window can walk through its choices.
      ...Object.fromEntries(
        (
          [
            ["dictation_set_enabled", "enabled", "enabled"],
            ["dictation_set_cleanup", "enabled", "cleanup"],
            ["dictation_set_cleanup_style", "style", "cleanupStyle"],
            ["dictation_set_citation_form", "form", "citationForm"],
            ["dictation_set_translate_to", "language", "translateTo"],
            [
              "dictation_set_cleanup_instructions",
              "instructions",
              "cleanupInstructions",
            ],
            ["dictation_set_cleanup_model", "model", "cleanupModel"],
            ["dictation_set_cleanup_place", "place", "cleanupPlace"],
            ["dictation_set_bar_placement", "placement", "barPlacement"],
            ["dictation_set_insert_text", "mode", "insertText"],
            ["dictation_set_sounds", "enabled", "sounds"],
            ["dictation_set_retype_shortcut", "enabled", "retypeShortcut"],
            ["dictation_set_while_dictating", "choice", "whileDictating"],
            ["dictation_set_key_mode", "keyMode", "keyMode"],
            ["dictation_set_speakers_only", "enabled", "speakersOnly"],
            ["dictation_set_fix_shortcut", "enabled", "fixShortcut"],
            ["dictation_set_share_window_title", "enabled", "shareWindowTitle"],
            [
              "dictation_set_share_text_before_cursor",
              "enabled",
              "shareTextBeforeCursor",
            ],
            ["dictation_set_learn_from_edits", "choice", "learnFromEdits"],
            ["dictation_set_cloud_model", "modelId", "cloudModel"],
            ["dictation_set_custom_words", "words", "customWords"],
            ["dictation_set_app_settings", "settings", "appSettings"],
          ] as const
        ).map(([command, argument, field]) => [
          command,
          (args: Record<string, unknown>) => {
            data.dictation = { ...data.dictation, [field]: args[argument] };
            return data.dictation;
          },
        ]),
      ),
      // A saved destination is the user's choice from then on.
      dictation_set_destination: (args) => {
        data.dictation = {
          ...data.dictation,
          destination: args["destination"],
          destinationChosen: true,
        };
        return data.dictation;
      },
      // The native side answers the choice with the built-in phrases it
      // keeps offering.
      ...Object.fromEntries(
        (
          [
            ["dictation_set_stop_phrases", "stopPhrases"],
            ["dictation_set_instruction_phrases", "instructionPhrases"],
          ] as const
        ).map(([command, field]) => [
          command,
          (args: Record<string, unknown>) => {
            const current = data.dictation[field];
            const choice = args["choice"];
            if (
              typeof current !== "object" ||
              current === null ||
              !("builtIn" in current) ||
              typeof choice !== "object" ||
              choice === null
            ) {
              return null;
            }
            data.dictation = {
              ...data.dictation,
              [field]: { ...choice, builtIn: current.builtIn },
            };
            return data.dictation;
          },
        ]),
      ),
      dictation_download_model: () => {
        data.dictation = {
          ...data.dictation,
          model: { received: 0, status: "downloading", total: 740_363_168 },
        };
        return data.dictation;
      },
      is_activity_enabled: () => data.activity !== null,
      activity_get_settings: () => data.activity,
      activity_get_matter_rules: () => ({
        type: "stored",
        revision: 0,
        rules: [],
        reviewRuleIds: [],
      }),
      // Activity as setup reads it before recording starts: the defaults,
      // app names only. Written out here, as the handlers run in the page.
      activity_get_setup: () =>
        ({
          browserTitlesManaged: false,
          captureDetails: false,
          detailsAccess: "disabled",
          detectCalls: true,
          recordingStatus: "off",
        }) satisfies ActivitySetupSnapshot,
      desktop_agents_get_phase: () => data.agentsPhase ?? "serving",
      // The native defaults: awake while agents work, not on battery. Hidden
      // once the agents are off, whatever is still at work.
      keep_awake_get_settings: () =>
        data.agentsPhase === undefined
          ? { enabled: true, onBattery: false }
          : null,
      // Local MCP defaults: off until the member enables a source.
      local_mcp_get_settings: () => ({
        activityBlockedByPolicy: false,
        blockedByPolicy: false,
        configSnippet: null,
        executablePath:
          "/Applications/stella.app/Contents/MacOS/stella-desktop",
        shareActivity: false,
        shareTranscribe: false,
        signedIn: true,
        transcribeBlockedByPolicy: false,
      }),
      // Consent given, so Settings lays out its stella AI drafting rows too.
      billing_draft_get_settings: () => ({
        policy: "account",
        scopeKey: '["org_fixture","user_fixture"]',
        settings: {
          revision: "revision-1",
          effectiveMode: "plain",
          consent: "granted",
          preference: null,
        },
      }),
    }),
  });
  await page.goto(path);
  // Until React's first render the window shows an empty frame; a run's first
  // page is also compiled in that time.
  await expect(page.locator("#root > main:empty")).toHaveCount(0, {
    timeout: 30_000,
  });
  // The texts a test measures are the ones it asked for.
  await expect(page.locator("html")).toHaveAttribute("lang", fixture.language);
};

type OnboardingWindowOptions = WindowVariant & {
  /** What the reader's system asks of movement; less of it by default. */
  motion?: "no-preference" | "reduce";
  /** What stella AI offers, a model without labels first by default;
   *  "pending" never answers. */
  cloudModels?: unknown;
  /** What a read of the connected account finds; null when it fails. */
  connectedAccount?: () => ConnectedAccount | null;
  /** The dictation snapshot; dictation on and ready by default. */
  dictation?: Record<string, unknown>;
  requestOutcome?: PermissionStatus;
  /** The step that follows; without it the window stays on its step. */
  next?: OnboardingSnapshot;
  /** The rows the native side reports; all of setup's by default. */
  permissions?: PermissionsSnapshot;
  /** The test keeps the typeface files away, so the window never settles in
   *  them; what it shows instead is the test's to check. */
  typefaces?: "withheld";
};

const loadOnboardingWindow = async (
  page: Page,
  snapshot: OnboardingSnapshot,
  options: OnboardingWindowOptions,
) => {
  await page.exposeFunction(
    READ_ACCOUNT,
    options.connectedAccount ?? (() => CONNECTED_ACCOUNT),
  );
  await openWindow(page, {
    fixture: {
      appearance: "system",
      account: { server: ACCOUNT.server, status: "disconnected" },
      activity: null,
      appState: APP_STATE,
      cleanupModels: CLEANUP_MODELS,
      cloudModels: options.cloudModels ?? CLOUD_MODELS,
      readAccount: READ_ACCOUNT,
      dictation: options.dictation ?? DICTATION_READY,
      language: options.language,
      microphones: MICROPHONES,
      onboarding: snapshot,
      onboardingNext: options.next,
      permissions: options.permissions ?? SETUP_PERMISSIONS,
      requestOutcome: options.requestOutcome ?? "granted",
      shortcut: SHORTCUT,
      signingCertificates: null,
      signingDriver: null,
    },
    motion: options.motion,
    path: "/",
    platform: options.platform,
    scheme: options.scheme,
    size: DESKTOP_WINDOW_SIZES.onboarding,
    windowLabel: "onboarding",
  });
};

/** What a setup screen holds once it has read its state: its picture, the
 *  opening, or the note that the state could not be read. */
const READ_SETUP_SCREEN = [
  "[data-setup-scene]",
  "[data-opening]",
  "main [role=alert]",
].join(", ");

/** Opens the setup window on one snapshot of the native flow. A step shows its
 *  title while it still reads its state, so the title alone is no sign that
 *  the screen is there. */
export const openOnboardingWindow = async (
  page: Page,
  snapshot: OnboardingSnapshot,
  options: OnboardingWindowOptions,
) => {
  await loadOnboardingWindow(page, snapshot, options);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator(READ_SETUP_SCREEN)).not.toHaveCount(0);
  if (options.typefaces === undefined) {
    await settle(page);
  }
};

/** Opens setup from its start and holds the opening at its first frame, so
 *  that a test, and not the computer's speed, decides when it goes on. */
export const openHeldOpening = async (
  page: Page,
  options: OnboardingWindowOptions,
) => {
  await page.addInitScript(() => {
    new MutationObserver((_changes, observer) => {
      const pane = document.querySelector("[data-opening]");
      if (!(pane instanceof HTMLElement)) {
        return;
      }
      observer.disconnect();
      for (const animation of pane.getAnimations({ subtree: true })) {
        animation.pause();
      }
      pane.dataset["held"] = "";
    }).observe(document, { childList: true, subtree: true });
  });
  await loadOnboardingWindow(page, tour("welcome"), options);
  const opening = page.locator("[data-opening][data-held]");
  await expect(opening).toHaveCount(1);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  return opening;
};

/** Shows the opening as it stands once everything in it has arrived. */
export const finishOpening = async (opening: Locator) => {
  await opening.evaluate((pane) => {
    for (const animation of pane.getAnimations({ subtree: true })) {
      if (animation.effect?.getComputedTiming().endTime !== Infinity) {
        animation.finish();
      }
    }
  });
};

/** Opens the panel dictation shows when it could not hear the microphone. */
export const openDictationNoticeWindow = async (
  page: Page,
  notice: {
    fix: "chooseMicrophone" | "openSettings" | "openSound" | "request" | null;
    inputDevice: string | null;
    kind: "lidClosed" | "microphone" | "microphoneMissing" | "nothingHeard";
    missing: string | null;
  },
  options: WindowVariant,
) => {
  await openWindow(page, {
    fixture: {
      appearance: "system",
      account: ACCOUNT,
      activity: null,
      appState: APP_STATE,
      cleanupModels: CLEANUP_MODELS,
      cloudModels: CLOUD_MODELS,
      dictation: DICTATION_READY,
      dictationNotice: notice,
      language: options.language,
      microphones: MICROPHONES,
      onboarding: null,
      permissions: PERMISSIONS,
      requestOutcome: "granted",
      shortcut: SHORTCUT,
      signingCertificates: null,
      signingDriver: null,
    },
    path: "/",
    platform: options.platform,
    scheme: options.scheme,
    size: DICTATION_NOTICE_SIZE,
    windowLabel: "dictation-notice",
  });
  await expect(page.getByRole("alert")).toBeVisible();
  await settle(page);
};

/** The pages macOS and Windows show. */
export const SETTINGS_PAGES = [
  "general",
  "dictation",
  "clipboard",
  "signing",
  "agents",
  "activity",
  "notifications",
  "permissions",
  "about",
] as const;

export type SettingsPage = (typeof SETTINGS_PAGES)[number];

/** Opens the settings window, linked to an account, on one page. */
export const openSettingsWindow = async (
  page: Page,
  tab: SettingsPage,
  options: WindowVariant & {
    clipboardSettings?: typeof CLIPBOARD_SETTINGS;
    /** Another account state than the linked fixture account. */
    account?: DesktopAccountSnapshot | null;
    subscriptions?: Subscriptions;
    agentFocus?: "codex" | "claude-code";
    agentsPhase?: AgentsPhase;
    /** The saved appearance; the system's by default. */
    appearance?: DesktopAppearance;
    /** Another inner width, such as the window's smallest. */
    width?: number;
  },
) => {
  await openWindow(page, {
    fixture: {
      account: options.account === undefined ? ACCOUNT : options.account,
      subscriptions: options.subscriptions,
      agentsPhase: options.agentsPhase,
      appearance: options.appearance ?? "system",
      // On for every page, so each one is checked with the Activity and
      // Dictation pages in the sidebar.
      activity: ACTIVITY_SETTINGS,
      appState: APP_STATE,
      cleanupModels: CLEANUP_MODELS,
      cloudModels: CLOUD_MODELS,
      dictation:
        options.platform === "windows"
          ? SETTINGS_DICTATION_WINDOWS
          : SETTINGS_DICTATION,
      language: options.language,
      microphones: MICROPHONES,
      onboarding: null,
      permissions: PERMISSIONS,
      requestOutcome: "granted",
      shortcut: SHORTCUT,
      signingCertificates: SIGNING_CERTIFICATES,
      signingDriver: SIGNING_DRIVER,
      clipboardSettings: options.clipboardSettings ?? CLIPBOARD_SETTINGS,
    },
    path: options.agentFocus ? `/#${tab}/${options.agentFocus}` : `/#${tab}`,
    platform: options.platform,
    scheme: options.scheme,
    size: {
      ...DESKTOP_WINDOW_SIZES.settings,
      width: options.width ?? DESKTOP_WINDOW_SIZES.settings.width,
    },
    windowLabel: "main",
  });
  await expect(
    page.locator(`[data-slot=settings-page][data-page=${tab}]`),
  ).toBeVisible();
  // Every page reads its data from the native side before it settles.
  if (tab === "general" && options.account === undefined) {
    await expect(page.getByText(ACCOUNT.account.email)).toBeVisible();
    await expect(page.getByRole("switch").first()).toBeVisible();
  }
  if (tab === "activity") {
    // The per-app list's row; the title rule form below names the app too.
    await expect(
      page.getByRole("listitem").filter({ hasText: "Example Editor" }).first(),
    ).toBeVisible();
  }
  if (tab === "notifications") {
    await expect(page.getByRole("switch").first()).toBeEnabled();
  }
  if (tab === "dictation") {
    const pane = page.locator("[data-slot=settings-page]");
    await expect(pane.getByRole("tab")).toHaveCount(5);
    // Finishing by voice, sounds, only through speakers, typing the last
    // dictation again, fixing it, citations, cleanup, instructions by voice,
    // both of cleanup's context switches and learning from edits, all
    // switchable.
    await expect(
      pane.locator("[data-slot=settings-row] [role=switch]"),
    ).toHaveCount(11);
    await expect(
      pane.locator("[data-slot=settings-row][data-disabled]"),
    ).toHaveCount(0);
  }
  if (tab === "signing") {
    await expect(
      page.locator("[data-slot=settings-page] [data-slot=list] button").first(),
    ).toBeVisible();
  }
  if (tab === "permissions") {
    await expect(page.locator("[data-permission]").first()).toBeVisible();
  }
  await settle(page);
};

/** Waits for fonts, the language catalogue and every animation that ends.
 * A looping animation, such as a loading skeleton, never finishes; one
 * cancelled because its element left the page has settled. What a test
 * measures from here on is drawn in the faces the app ships. */
const settle = async (page: Page) => {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.getComputedTiming().endTime !== Infinity,
        )
        .map(async (animation) =>
          animation.finished.catch((error: unknown) => {
            if (!(
              error instanceof DOMException && error.name === "AbortError"
            )) {
              throw error;
            }
          }),
        ),
    );
  });
  await expect.poll(async () => await lettersWithoutAppFace(page)).toEqual([]);
};

/** The native calls a window made that its fixture did not expect. */
export const unexpectedNativeCalls = async (page: Page) => [
  ...(await unexpectedTauriCalls(page)),
  ...(await tauriInvocations(page))
    .filter(({ command }) => command === "desktop_report_error")
    .map(({ args }) => `desktop_report_error ${JSON.stringify(args)}`),
];

/**
 * Every visible text run and control, checked against the window it sits
 * in: kept `inset` pixels from each window edge, not cut off by an ancestor
 * that hides overflow, and no page scroll in a fixed-size window. Content
 * inside a scrolling region may sit below its fold, but not beside it.
 */
export const windowGeometryViolations = async (page: Page, inset: number) =>
  await page.evaluate((minimum) => {
    const violations: string[] = [];
    const width = window.innerWidth;
    const height = window.innerHeight;
    const root = document.documentElement;
    if (root.scrollWidth > width) {
      violations.push(`page scrolls sideways: ${root.scrollWidth}px wide`);
    }
    if (root.scrollHeight > height) {
      violations.push(`page scrolls: ${root.scrollHeight}px tall`);
    }

    const round = (value: number) => Math.round(value * 10) / 10;
    const label = (node: Node) =>
      JSON.stringify(
        (
          node.textContent ||
          (node instanceof Element ? node.getAttribute("aria-label") : "") ||
          (node instanceof Element ? node.tagName.toLowerCase() : "")
        )
          .trim()
          .slice(0, 48),
      );
    const visible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) {
        return false;
      }
      for (
        let current: Element | null = element;
        current;
        current = current.parentElement
      ) {
        const style = getComputedStyle(current);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          // A folded section keeps its content in the page, out of sight.
          style.contentVisibility === "hidden" ||
          style.opacity === "0"
        ) {
          return false;
        }
      }
      return true;
    };
    const scrolls = (style: CSSStyleDeclaration, axis: "x" | "y") => {
      const overflow = axis === "x" ? style.overflowX : style.overflowY;
      return overflow === "auto" || overflow === "scroll";
    };
    const clips = (style: CSSStyleDeclaration, axis: "x" | "y") =>
      (axis === "x" ? style.overflowX : style.overflowY) !== "visible";

    const check = (rect: DOMRect, owner: Element, what: string) => {
      if (rect.width === 0 || rect.height === 0) {
        return;
      }
      // The picture beside a setup step is decoration that runs off its
      // half of the window on purpose; `setup-screens` measures it.
      if (owner.closest("[data-slot=setup-stage]")) {
        return;
      }
      const edge = (side: string, distance: number) => {
        if (distance < minimum - 0.5) {
          violations.push(
            `${what} sits ${round(distance)}px from the window's ${side} edge`,
          );
        }
      };
      let scrollRegion: Element | null = null;
      for (
        let ancestor = owner.parentElement;
        ancestor && ancestor !== root;
        ancestor = ancestor.parentElement
      ) {
        const style = getComputedStyle(ancestor);
        const box = ancestor.getBoundingClientRect();
        const scrollsY =
          scrolls(style, "y") && ancestor.scrollHeight > ancestor.clientHeight;
        if (
          clips(style, "x") &&
          (rect.left < box.left - 0.5 || rect.right > box.right + 0.5)
        ) {
          violations.push(`${what} is cut off sideways by its container`);
          return;
        }
        if (
          clips(style, "y") &&
          !scrollsY &&
          // Content a scrolling region holds is clipped by it on purpose.
          scrollRegion === null &&
          (rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5)
        ) {
          violations.push(`${what} is cut off vertically by its container`);
          return;
        }
        if (scrollsY && scrollRegion === null) {
          scrollRegion = ancestor;
        }
      }
      edge("left", rect.left);
      edge("right", width - rect.right);
      if (scrollRegion === null) {
        edge("top", rect.top);
        edge("bottom", height - rect.bottom);
        return;
      }
      const region = scrollRegion.getBoundingClientRect();
      edge("top", region.top);
      edge("bottom", height - region.bottom);
    };

    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const owner = node.parentElement;
      if (!owner || !node.textContent?.trim() || !visible(owner)) {
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      // Text that ends in an ellipsis is cut on purpose, by its own box:
      // what a reader sees is that box.
      const ownerStyle = getComputedStyle(owner);
      const ellipsized =
        ownerStyle.textOverflow === "ellipsis" && clips(ownerStyle, "x");
      check(
        ellipsized
          ? owner.getBoundingClientRect()
          : range.getBoundingClientRect(),
        owner,
        `text ${label(node)}`,
      );
    }
    for (const control of document.querySelectorAll(
      "button, input, img, svg, [role=switch], [role=checkbox], [role=combobox], [role=tab]",
    )) {
      if (visible(control) && !control.parentElement?.closest("svg")) {
        check(
          control.getBoundingClientRect(),
          control,
          `${control.tagName.toLowerCase()} ${label(control)}`,
        );
      }
    }
    return [...new Set(violations)];
  }, inset);

/**
 * The height and type size of every text control inside `scope`, buttons
 * and fields alike, measured on the box a reader sees. Switches, checkboxes,
 * tabs, the items of a segmented control and the row that unfolds a section
 * have scales of their own, and words with a detail card are text, not a control.
 */
export const controlMetrics = async (page: Page, scope: string) =>
  await page.evaluate(
    (container) =>
      [
        ...document.querySelectorAll(
          `${container} button:not([role=switch], [role=checkbox], [role=tab], [data-slot=toggle-group-item], [data-slot=accordion-trigger], [data-slot=combobox-trigger], [data-slot=dotted-detail]), ${container} [data-slot=input-control]`,
        ),
      ]
        .filter((control) => control.getBoundingClientRect().height > 1)
        .map((control) => {
          const input = control.querySelector("input");
          const height = Math.round(control.getBoundingClientRect().height);
          const { fontSize } = getComputedStyle(input ?? control);
          return {
            control: (control.textContent || input?.value || "").trim(),
            scale: `${height}px ${fontSize}`,
          };
        }),
    scope,
  );

/** Scrolls the open settings pane to its end; false when it fits. */
export const scrollSettingsPaneToEnd = async (page: Page) =>
  await page.evaluate(() => {
    const viewport = document.querySelector(
      "[data-slot=scroll-area-viewport]:has([data-slot=settings-page])",
    );
    if (!viewport || viewport.scrollHeight <= viewport.clientHeight) {
      return false;
    }
    viewport.scrollTop = viewport.scrollHeight;
    return true;
  });
