import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import type {
  DesktopDayEntriesResponse,
  DesktopMatter,
  DesktopMatterCandidatesResponse,
  DesktopTimeEntryMatterCandidate,
} from "@stll/api-contract/desktop-time-entries";
import { setFixedBrowserTime } from "@stll/ui/browser-clock";

import {
  ACTIVITY_CHANGED_EVENT,
  isActivityDaySnapshot,
} from "../../src/activity/activity-types";
import type { ActivityDaySnapshot } from "../../src/activity/activity-types";
import { ACTIVITY_VIEW_STORAGE_KEY } from "../../src/activity/activity-view";
import type { ActivityWindowView } from "../../src/activity/activity-view";
import previewApps from "../../src/activity/preview-apps.json" with { type: "json" };
import arMessages from "../../src/i18n/langs/ar.json" with { type: "json" };
import enMessages from "../../src/i18n/langs/en.json" with { type: "json" };
import { detectDesktopPlatform } from "../../src/shared/shortcut-keys";
import { DESKTOP_WINDOW_SIZES } from "../desktop-window-sizes";
import { DESKTOP_USER_AGENTS } from "./desktop-window-harness";
import {
  ACCOUNT,
  APP_STATE,
  PERMISSIONS,
  SHORTCUT,
} from "./fixtures/desktop-window-snapshots";
import { installTauriIpc, tauriInvocations } from "./tauri-ipc";
import type { TauriInvocation } from "./tauri-ipc";

/** The drafts consent's own text: it names the provider a draft goes to. */
const AI_DRAFT_CONSENT_TEXT = enMessages.activity.disclosure.aiDraftProvider;

const retryTimeEntries = [
  enMessages.activity.retry,
  enMessages.activity.timeEntries,
].join(" · ");

const SNAPSHOT = {
  date: "2026-10-07",
  draftedEntries: [],
  manualAssignments: [],
  skipped: [],
  pendingBatch: null,
  deletionStatus: "available",
  earliestDate: "2026-10-01",
  latestDate: "2026-10-07",
  excludedApps: [],
  otherAccountHistoryDays: 0,
  captureDetails: false,
  detectCalls: true,
  calendarSource: "off",
  appNameOnlyApps: [],
  browserApps: [],
  sourceAppVisuals: [],
  browserTitleApps: [],
  browserTitlesManaged: false,
  detailsAccess: "disabled",
  persistence: "encrypted",
  recordingStatus: "recording",
  retention: "month",
  segments: [
    {
      appIdentifier: "com.example.editor",
      appName: "Example Editor",
      matterId: "matter-1",
      start: "2026-10-07T09:00:00Z",
      end: "2026-10-07T09:30:00Z",
    },
  ],
  today: "2026-10-07",
  unreadable: false,
  newerFormatDay: false,
  gaps: [],
  outages: { status: "read", outages: [] },
  stoppedReason: null,
} satisfies ActivityDaySnapshot;

/** The first open: recording off and nothing recorded yet, which shows the
 * welcome. With history, the day's review shows it instead. */
const FIRST_OPEN_SNAPSHOT = {
  ...SNAPSHOT,
  recordingStatus: "off",
  segments: [],
} satisfies ActivityDaySnapshot;

const PENDING_BATCH = {
  idempotencyKey: "stored-recovery-key",
  entries: [
    {
      matterId: "matter-1",
      dateWorked: SNAPSHOT.date,
      timezoneId: "Europe/Prague",
      durationMinutes: 30,
      narrative: "Stored confirmed narrative",
      billable: false,
    },
  ],
  ranges: [[{ start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:30:00Z" }]],
} satisfies NonNullable<ActivityDaySnapshot["pendingBatch"]>;

type InstallNativeBoundaryOptions = {
  page: Page;
  snapshot?: ActivityDaySnapshot;
  additionalSnapshots?: ActivityDaySnapshot[];
  language?: "en" | "ar";
  batchValidation?:
    "accept" | "reject-first" | "hold-first" | "close-first" | "cancel-first";
  batchReceipt?: "save" | "fail-first" | "keep-pending";
  /** Whether the day file keeps a skip or put-back. */
  skippedWrite?: "save" | "fail";
  historyDeletion?:
    "available" | "keyMissing" | "unreadable" | "mixed" | "incompatible";
  /** How long the first paint may take; the default suits small fixtures. */
  firstRenderTimeoutMs?: number;
  /**
   * The activity window, or the Settings window on its Activity tab. Both
   * read the same native state, so a change in one shows in the other.
   */
  view?: "activity" | "settings";
  /** Whether the account has the activity feature. */
  activityEnabled?: boolean;
  /** The firm's AI drafting mode, the user's consent on the server, and how
   * a drafting request settles. */
  drafting?: DraftingFixture;
  /** Whether the matters a day is matched against answer at once, or wait
   * until the test calls `releaseCandidates`. */
  candidates?: "answer" | "held";
  /** The view the window last showed. The calendar unless a test reviews
   * the day: most tests here drive the calendar. */
  windowView?: ActivityWindowView;
  /** The member's entries on the day from every device and the web, or a
   * timesheet that cannot be read. */
  dayEntries?: DesktopDayEntriesResponse["entries"] | "unreadable";
  /** Whether this computer's matter learning can be read. */
  matterLearning?: "stored" | "unreadable";
  /** How a matter the day names outside the shortlist is resolved: the
   * member may not open it, the read waits until the test calls
   * `releaseResolve` and then opens it, or the read names nothing for it. */
  resolve?: "inaccessible" | "held" | "silent";
};

type DraftingFixture = {
  earlierNarrative?: string;
  mode: "off" | "plain" | "guided";
  consent: "granted" | "revoked";
  generation: "write" | "fail";
  /** Drafting requests wait until the test calls `releaseDraft`. */
  held?: boolean;
  /** The remembered drafting instruction the server starts with. */
  preference?: string;
  /** What a guided draft proposes beyond its text, as the contract spells
   * it, and whether its guideline note is fixed by a split. */
  operations?: unknown[];
  flagFix?: "split";
};

const RELEASE_DRAFT = "__STELLA_TEST_RELEASE_DRAFT__";
const RELEASE_CANDIDATES = "__STELLA_TEST_RELEASE_CANDIDATES__";
const RELEASE_RESOLVE = "__STELLA_TEST_RELEASE_RESOLVE__";

/** Waits until a read is held under `key`. */
const readHeld = async (page: Page, key: string) => {
  await expect
    .poll(async () =>
      page.evaluate(
        (held) => typeof Reflect.get(window, held) === "function",
        key,
      ),
    )
    .toBe(true);
};

/** Lets the read held under `key` answer. */
const releaseHeld = async (page: Page, key: string) => {
  await readHeld(page, key);
  await page.evaluate((held) => {
    const release: unknown = Reflect.get(window, held);
    const isRelease = (value: unknown): value is () => void =>
      typeof value === "function";
    if (!isRelease(release)) {
      throw new TypeError("No read is held");
    }
    release();
  }, key);
};

/** Lets the held read of the matters a day is matched against answer. */
const releaseCandidates = async (page: Page) =>
  releaseHeld(page, RELEASE_CANDIDATES);

const heldDrafts = async (page: Page) =>
  page.evaluate((key) => {
    const held: unknown = Reflect.get(window, key);
    return Array.isArray(held) ? held.length : 0;
  }, RELEASE_DRAFT);

/** Waits for a drafting request to be held, then lets every held one settle. */
const releaseDraft = async (page: Page) => {
  await expect.poll(async () => heldDrafts(page)).toBeGreaterThan(0);
  await page.evaluate((key) => {
    const held: (() => void)[] | undefined = Reflect.get(window, key);
    if (!Array.isArray(held)) {
      throw new TypeError("No drafting request is held");
    }
    for (const release of held.splice(0)) {
      if (typeof release === "function") {
        release();
      }
    }
  }, RELEASE_DRAFT);
};

const DRAFTING: DraftingFixture = {
  mode: "plain",
  consent: "revoked",
  generation: "write",
};

/** What the mocked stella AI writes for a drafted suggestion. */
const GENERATED_NARRATIVE = "Reviewed the lease draft and its annexes.";
/** What it writes when asked to adjust a draft. */
const REFINED_NARRATIVE = "Reviewed the lease draft.";

/** The user's earlier entry the mocked draft follows. */
const EARLIER_ENTRY = {
  id: "00000000-0000-4000-8000-0000000000e1",
  dateWorked: "2026-10-02",
  durationMinutes: 42,
  narrative: "Reviewed the lease annex.",
};

const installNativeBoundary = async ({
  page,
  snapshot = SNAPSHOT,
  additionalSnapshots = [],
  language = "en",
  batchValidation = "accept",
  batchReceipt = "save",
  skippedWrite = "save",
  historyDeletion = "available",
  firstRenderTimeoutMs,
  view = "activity",
  activityEnabled = true,
  drafting = DRAFTING,
  candidates = "answer",
  windowView = "calendar",
  dayEntries = [],
  matterLearning = "stored",
  resolve = "inaccessible",
}: InstallNativeBoundaryOptions) => {
  expect(isActivityDaySnapshot(snapshot)).toBe(true);
  await setFixedBrowserTime(page, new Date(`${snapshot.today}T10:00:00Z`));
  await page.addInitScript(
    ([key, chosen]) => {
      window.localStorage.setItem(key, chosen);
    },
    [ACTIVITY_VIEW_STORAGE_KEY, windowView] as const,
  );
  await installTauriIpc(page, {
    windowLabel: view === "settings" ? "main" : "activity",
    unhandled: "resolveUndefined",
    arg: {
      snapshot,
      additionalSnapshots,
      changedEvent: ACTIVITY_CHANGED_EVENT,
      language,
      batchValidation,
      batchReceipt,
      skippedWrite,
      historyDeletion,
      drafting,
      generatedNarrative: GENERATED_NARRATIVE,
      refinedNarrative: REFINED_NARRATIVE,
      earlierEntry: {
        ...EARLIER_ENTRY,
        narrative: drafting.earlierNarrative ?? EARLIER_ENTRY.narrative,
      },
      releaseDraftKey: RELEASE_DRAFT,
      candidates,
      releaseCandidatesKey: RELEASE_CANDIDATES,
      dayEntries,
      matterLearning,
      resolve,
      releaseResolveKey: RELEASE_RESOLVE,
      settingsWindow: {
        account: ACCOUNT,
        activityEnabled,
        appState: APP_STATE,
        permissions: PERMISSIONS,
        shortcut: SHORTCUT,
      },
    },
    handlers: (
      {
        snapshot: initialSnapshot,
        additionalSnapshots: otherDays,
        changedEvent,
        language: desktopLanguage,
        batchValidation: validation,
        batchReceipt: receipt,
        skippedWrite: skippedWriteFixture,
        historyDeletion: historyState,
        drafting: draftingFixture,
        generatedNarrative,
        refinedNarrative,
        earlierEntry,
        releaseDraftKey,
        candidates: candidatesFixture,
        releaseCandidatesKey,
        dayEntries: dayEntriesFixture,
        matterLearning: matterLearningFixture,
        resolve: resolveFixture,
        releaseResolveKey,
        settingsWindow,
      },
      { emit },
    ) => {
      let batchAttempts = 0;
      let activitySnapshot = initialSnapshot;
      let draftConsent = draftingFixture.consent;
      let draftPreference = draftingFixture.preference ?? null;
      let draftRevision = 1;
      const scopedDraftSettings = () => ({
        policy: "account",
        scopeKey: '["org_fixture","user_fixture"]',
        settings: {
          revision: `revision-${String(draftRevision)}`,
          effectiveMode: draftingFixture.mode,
          consent: draftConsent,
          preference: draftPreference,
        },
      });
      const emitActivityChanged = () => emit(changedEvent, null);
      Reflect.set(
        window,
        "__STELLA_TEST_ACTIVITY_CHANGED__",
        emitActivityChanged,
      );
      Reflect.set(
        window,
        "__STELLA_TEST_SET_SNAPSHOT__",
        (next: typeof initialSnapshot) => {
          activitySnapshot = next;
          emitActivityChanged();
        },
      );
      return {
        activity_get_day: (args) => {
          const daySnapshot =
            otherDays.find((day) => day.date === args["date"]) ??
            activitySnapshot;
          return {
            ...daySnapshot,
            date: args["date"] ?? activitySnapshot.date,
          };
        },
        // No matter rules or learning yet; a save advances nothing the
        // tests read back.
        activity_get_matter_learning: () => {
          if (matterLearningFixture === "unreadable") {
            throw new Error("Matter learning unavailable");
          }
          return {
            type: "stored",
            revision: 0,
            learning: { rules: [], learned: [], tallies: [] },
          };
        },
        activity_save_matter_learning: () => ({ type: "saved", revision: 1 }),
        activity_get_matter_rules: () => ({
          type: "stored",
          revision: 0,
          rules: [],
          reviewRuleIds: [],
        }),
        // The native settings read: the day's settings and deletion state
        // with the names of its apps, longest first, never its segments.
        activity_get_settings: (args) => {
          const day =
            otherDays.find((candidate) => candidate.date === args["date"]) ??
            activitySnapshot;
          const totals = new Map<
            string,
            { identifier: string; name: string; durationMs: number }
          >();
          for (const segment of day.segments) {
            const durationMs =
              Date.parse(segment.end) - Date.parse(segment.start);
            const total = totals.get(segment.appIdentifier);
            if (total) {
              total.durationMs += durationMs;
              continue;
            }
            totals.set(segment.appIdentifier, {
              identifier: segment.appIdentifier,
              name: segment.appName,
              durationMs,
            });
          }
          return {
            date: args["date"] ?? activitySnapshot.date,
            today: day.today,
            earliestDate: day.earliestDate,
            latestDate: day.latestDate,
            deletionStatus: day.deletionStatus,
            persistence: day.persistence,
            recordingStatus: day.recordingStatus,
            pause: day.pause,
            stoppedReason: day.stoppedReason,
            retention: day.retention,
            excludedApps: day.excludedApps,
            scopedExclusions: [],
            otherAccountHistoryDays: day.otherAccountHistoryDays,
            captureDetails: day.captureDetails,
            detectCalls: day.detectCalls,
            calendarSource: day.calendarSource,
            appNameOnlyApps: day.appNameOnlyApps,
            detailsAccess: day.detailsAccess,
            browserApps: day.browserApps,
            browserTitleApps: day.browserTitleApps,
            browserTitlesManaged: day.browserTitlesManaged,
            sourceAppVisuals: day.sourceAppVisuals,
            apps: [...totals.values()]
              .toSorted(
                (left, right) =>
                  right.durationMs - left.durationMs ||
                  left.name.localeCompare(right.name),
              )
              .map(({ identifier, name }) => ({ identifier, name })),
          };
        },
        is_activity_enabled: () => settingsWindow.activityEnabled,
        get_state: () => settingsWindow.appState,
        account_get_state: () => settingsWindow.account,
        get_desktop_telemetry_enabled: () => true,
        permissions_get_snapshot: () => settingsWindow.permissions,
        shortcut_get_snapshot: () => settingsWindow.shortcut,
        dictation_get_snapshot: () => ({ access: "unavailable" }),
        chatgpt_auth_get_status: () => null,
        claude_code_auth_get_status: () => null,
        antigravity_get_status: () => null,
        // No install status either, read the same as the refusal with local agents off.
        harness_get_status: () => null,
        local_skill_folders_get: () => null,
        signing_driver_get: () => null,
        local_linked_folders_get: () => null,
        activity_delete_all: (args) => {
          if (
            args["recovery"] === "discardUnreadable" &&
            activitySnapshot.unreadable
          ) {
            activitySnapshot = {
              ...activitySnapshot,
              segments: [],
              pendingBatch: null,
              unreadable: false,
              deletionStatus: "available",
            };
            emitActivityChanged();
          }
          return undefined;
        },
        activity_delete_other_account_history: (args) => {
          if (
            args["recovery"] !== "preserve" &&
            args["recovery"] !== "discardUnrecoverable"
          ) {
            throw new TypeError("Unsupported history recovery mode");
          }
          if (historyState !== "available" && args["recovery"] === "preserve") {
            throw Object.assign(new Error("Activity history key is missing"), {
              type: historyState === "mixed" ? "keyMissing" : historyState,
            });
          }
          activitySnapshot = {
            ...activitySnapshot,
            otherAccountHistoryDays: 0,
          };
          emitActivityChanged();
          return undefined;
        },
        activity_set_capture_details: (args) => {
          const enabled = args["enabled"];
          if (typeof enabled !== "boolean") {
            throw new TypeError("Capture choice must be explicit");
          }
          let detailsAccess = activitySnapshot.detailsAccess;
          if (!enabled) {
            detailsAccess = "disabled";
          } else if (detailsAccess !== "accessibilityRequired") {
            detailsAccess = "ready";
          }
          activitySnapshot = {
            ...activitySnapshot,
            captureDetails: enabled,
            detailsAccess,
          };
          emitActivityChanged();
          return undefined;
        },
        activity_set_detect_calls: (args) => {
          const enabled = args["enabled"];
          if (typeof enabled !== "boolean") {
            throw new TypeError("Call choice must be explicit");
          }
          activitySnapshot = { ...activitySnapshot, detectCalls: enabled };
          emitActivityChanged();
          return undefined;
        },
        activity_set_app_detail_capture: (args) => {
          const identifier = args["identifier"];
          const name = args["name"];
          if (typeof identifier !== "string" || typeof name !== "string") {
            throw new TypeError("App identity is missing");
          }
          const appNameOnlyApps = activitySnapshot.appNameOnlyApps.filter(
            (app) => app.identifier !== identifier,
          );
          if (args["mode"] === "appNameOnly") {
            appNameOnlyApps.push({ identifier, name });
          }
          activitySnapshot = { ...activitySnapshot, appNameOnlyApps };
          emitActivityChanged();
          return undefined;
        },
        activity_exclude_app: (args) => {
          const identifier = args["identifier"];
          const name = args["name"];
          if (typeof identifier !== "string" || typeof name !== "string") {
            throw new TypeError("App identity is missing");
          }
          activitySnapshot = {
            ...activitySnapshot,
            excludedApps: [
              ...activitySnapshot.excludedApps.filter(
                (app) => app.identifier !== identifier,
              ),
              { identifier, name },
            ],
          };
          emitActivityChanged();
          return undefined;
        },
        activity_remove_app_exclusion: (args) => {
          activitySnapshot = {
            ...activitySnapshot,
            excludedApps: activitySnapshot.excludedApps.filter(
              (app) => app.identifier !== args["identifier"],
            ),
          };
          emitActivityChanged();
          return undefined;
        },
        activity_set_browser_title_capture: (args) => {
          const identifier = args["identifier"];
          const name = args["name"];
          const enabled = args["enabled"];
          if (
            typeof identifier !== "string" ||
            typeof name !== "string" ||
            typeof enabled !== "boolean"
          ) {
            throw new TypeError("Browser choice must be explicit");
          }
          const browserTitleApps = activitySnapshot.browserTitleApps.filter(
            (browser) => browser.identifier !== identifier,
          );
          if (enabled) {
            browserTitleApps.push({ identifier, name });
          }
          activitySnapshot = { ...activitySnapshot, browserTitleApps };
          emitActivityChanged();
          return undefined;
        },
        billing_draft_get_settings: () => scopedDraftSettings(),
        billing_draft_grant_consent: (args) => {
          if (args["revision"] !== `revision-${String(draftRevision)}`) {
            throw new Error("billing draft request failed");
          }
          draftConsent = "granted";
          draftRevision += 1;
          return scopedDraftSettings();
        },
        billing_draft_set_preference: (args) => {
          if (args["revision"] !== `revision-${String(draftRevision)}`) {
            throw new Error("billing draft request failed");
          }
          const preference = args["preference"];
          draftPreference = typeof preference === "string" ? preference : null;
          draftRevision += 1;
          return scopedDraftSettings();
        },
        billing_draft_withdraw_consent: () => {
          draftConsent = "revoked";
          draftRevision += 1;
          return scopedDraftSettings();
        },
        billing_draft_create_confirmed: async (args) => {
          if (draftingFixture.held === true) {
            const held = Promise.withResolvers<undefined>();
            const queue: unknown = Reflect.get(window, releaseDraftKey);
            const releases = Array.isArray(queue) ? queue : [];
            releases.push(() => {
              held.resolve(undefined);
            });
            Reflect.set(window, releaseDraftKey, releases);
            await held.promise;
          }
          const request = args["request"];
          if (
            typeof request !== "object" ||
            request === null ||
            !("entries" in request) ||
            !Array.isArray(request.entries)
          ) {
            throw new TypeError("Drafting request is missing");
          }
          if (draftConsent !== "granted") {
            // The native boundary rejects with its typed failure.
            throw Object.assign(new Error("billing draft request failed"), {
              type: "consentRequired",
            });
          }
          if (draftingFixture.generation === "fail") {
            // The native boundary rejects with its typed failure.
            throw Object.assign(new Error("billing draft request failed"), {
              type: "failed",
            });
          }
          if (draftingFixture.mode === "guided") {
            return {
              result: {
                mode: "guided",
                drafts: request.entries.map((entry: { entryId: string }) => ({
                  entryId: entry.entryId,
                  narrative:
                    "steer" in request ? refinedNarrative : generatedNarrative,
                  narrativeLanguage: "en",
                  classification: {
                    type: "ledes",
                    taskCode: "L120",
                    activityCode: "A104",
                  },
                  flags: [
                    {
                      text: "List each task separately.",
                      ruleRef: {
                        fileId: "guideline-1",
                        fileName: "Outside counsel guidelines.pdf",
                        section: "4.2",
                      },
                      ...(draftingFixture.flagFix === undefined
                        ? {}
                        : { fix: draftingFixture.flagFix }),
                    },
                  ],
                  matchedEarlierEntryIds: [earlierEntry.id],
                  operations: draftingFixture.operations ?? [],
                })),
                checkedGuidelines: [
                  {
                    fileId: "guideline-1",
                    fileName: "Outside counsel guidelines.pdf",
                  },
                ],
              },
              earlierEntries: [earlierEntry],
              codeNames: [],
            };
          }
          return {
            result: {
              mode: "plain",
              drafts: request.entries.map((entry: { entryId: string }) => ({
                entryId: entry.entryId,
                narrative:
                  "steer" in request ? refinedNarrative : generatedNarrative,
                narrativeLanguage: "en",
                matchedEarlierEntryIds: [earlierEntry.id],
              })),
            },
            earlierEntries: [earlierEntry],
            codeNames: [],
          };
        },
        activity_set_recording_status: (args) => {
          if (args["status"] === "recording") {
            activitySnapshot = {
              ...activitySnapshot,
              recordingStatus: "recording",
            };
            emitActivityChanged();
          }
          return undefined;
        },
        activity_set_skipped: () => {
          if (skippedWriteFixture === "fail") {
            throw new Error("Activity day file could not be written");
          }
          return undefined;
        },
        time_entry_search_matters: () =>
          [
            {
              id: "matter-1",
              name: "Example matter",
              reference: "M-001",
              color: "--option-teal",
            },
          ] satisfies DesktopMatter[],
        time_entry_candidates: async () => {
          if (candidatesFixture === "held") {
            const held = Promise.withResolvers<undefined>();
            Reflect.set(window, releaseCandidatesKey, () => {
              held.resolve(undefined);
            });
            await held.promise;
          }
          return {
            matters: [
              {
                id: "matter-1",
                name: "Example matter",
                color: "--option-teal",
              },
              {
                id: "matter-2",
                name: "Second matter",
                color: "--option-violet",
              },
              { id: "matter-3", name: "Third matter", color: null },
              { id: "matter-4", name: "Fourth matter", color: null },
            ].map(
              ({ id, name, color }, index) =>
                ({
                  id,
                  name,
                  reference: `M-00${String(index + 1)}`,
                  color,
                  clientName: "Example client",
                  signals: {
                    lastWorkedAt: "2026-10-06",
                    newlyAssignedAt: null,
                    upcomingDeadline: null,
                  },
                  // The firm bills the fourth matter's time only by choice.
                  billableByDefault: id !== "matter-4",
                }) satisfies DesktopTimeEntryMatterCandidate,
            ),
            // Tenths of an hour, as many firms bill.
            timeMinimumUnitMinutes: 6,
          } satisfies DesktopMatterCandidatesResponse;
        },
        time_entry_resolve_matters: async (args) => {
          const ids = args["ids"];
          if (!Array.isArray(ids)) {
            throw new TypeError("A resolve read names its ids");
          }
          if (resolveFixture === "silent") {
            return [];
          }
          if (resolveFixture === "inaccessible") {
            return ids.map((id: unknown) => ({
              type: "inaccessible",
              id: String(id),
            }));
          }
          const held = Promise.withResolvers<undefined>();
          Reflect.set(window, releaseResolveKey, () => {
            held.resolve(undefined);
          });
          await held.promise;
          return ids.map((id: unknown) => ({
            type: "accessible",
            matter: {
              id: String(id),
              name: "Outside matter",
              reference: "M-009",
              color: null,
              clientName: "Example client",
              signals: {
                lastWorkedAt: null,
                newlyAssignedAt: null,
                upcomingDeadline: null,
              },
              billableByDefault: true,
            },
          }));
        },
        // Nothing on these matters from another computer or the web, unless
        // a test says so.
        // No receipt is forgotten: the day holds every entry made here.
        time_entry_day_entries: () => {
          if (dayEntriesFixture === "unreadable") {
            throw new Error("Response unavailable");
          }
          return {
            ...({
              entries: dayEntriesFixture,
            } satisfies DesktopDayEntriesResponse),
            forgotten: [],
          };
        },
        time_entry_open_day_time: () => null,
        activity_dismiss_closed_batch: (args) => {
          activitySnapshot = {
            ...activitySnapshot,
            closedBatches:
              activitySnapshot.closedBatches?.map((batch) =>
                batch.idempotencyKey === args["idempotencyKey"]
                  ? { ...batch, entries: [] }
                  : batch,
              ) ?? [],
          };
          // Exercise the command acknowledgement without a change event.
          return null;
        },
        time_entry_submit_batch_confirmed: async (args) => {
          batchAttempts += 1;
          if (validation === "cancel-first" && batchAttempts === 1) {
            activitySnapshot = {
              ...activitySnapshot,
              pendingBatch: null,
              deletionStatus: "available",
            };
            throw Object.assign(new Error("Cancelled"), { type: "cancelled" });
          }
          if (
            validation === "close-first" &&
            batchAttempts === 1 &&
            activitySnapshot.pendingBatch
          ) {
            activitySnapshot = {
              ...activitySnapshot,
              closedBatches: [activitySnapshot.pendingBatch],
              pendingBatch: null,
              deletionStatus: "available",
            };
            // Exercise the command acknowledgement without a change event.
            throw Object.assign(new Error("Could not check"), {
              type: "closed",
            });
          }
          if (validation === "hold-first" && batchAttempts === 1) {
            return await new Promise((_resolve, reject) => {
              Reflect.set(window, "__STELLA_TEST_REJECT_BATCH__", () =>
                reject(
                  Object.assign(new Error("Response unavailable"), {
                    type: "uncertain",
                  }),
                ),
              );
            });
          }
          if (validation === "reject-first" && batchAttempts === 1) {
            throw Object.assign(new Error("Activity range validation failed"), {
              type: "rejected",
            });
          }
          const markerSaved = receipt !== "fail-first" || batchAttempts !== 1;
          if (
            markerSaved &&
            receipt !== "keep-pending" &&
            activitySnapshot.pendingBatch !== null
          ) {
            activitySnapshot = {
              ...activitySnapshot,
              pendingBatch: null,
              deletionStatus: "available",
            };
            emitActivityChanged();
          }
          const request = args["request"];
          const items =
            typeof request === "object" &&
            request !== null &&
            "items" in request &&
            Array.isArray(request.items)
              ? request.items
              : [];
          return {
            entries: items.map((_item: unknown, index: number) => ({
              id: `draft-${String(batchAttempts)}-${String(index)}`,
              matterId: "matter-1",
            })),
            markerSaved,
          };
        },
        get_desktop_appearance: () => "system",
        get_desktop_language: () => desktopLanguage,
      };
    },
  });
  const messages = language === "ar" ? arMessages : enMessages;
  const deletionOnlyNotice = page
    .getByText(
      {
        keyMissing: messages.activity.deletionOnly,
        unreadable: messages.activity.unreadableEraseNotice,
        available: messages.activity.errorRead,
        pending: messages.activity.errorRead,
        unavailable: messages.activity.errorRead,
        incompatible: messages.activity.incompatibleActivity,
      }[snapshot.deletionStatus],
    )
    .filter({ visible: true });
  if (view === "settings") {
    await page.setViewportSize(DESKTOP_WINDOW_SIZES.settings);
    await page.goto("/#activity");
    if (!activityEnabled) {
      await expect(page.locator("[data-slot=settings-page]")).toBeVisible();
      return;
    }
    await expect(
      snapshot.persistence === "deletionOnly"
        ? deletionOnlyNotice
        : page.getByRole("heading", {
            name: messages.activity.captureModesTitle,
            exact: true,
          }),
    ).toBeVisible();
    return;
  }
  await page.goto("/");
  if (snapshot.persistence === "deletionOnly") {
    await expect(deletionOnlyNotice).toBeVisible();
  } else if (
    // The welcome is the first open: nothing recorded yet today.
    snapshot.recordingStatus === "off" &&
    snapshot.pendingBatch === null &&
    snapshot.deletionStatus !== "pending" &&
    snapshot.segments.length === 0 &&
    snapshot.date === snapshot.today
  ) {
    await expect(
      page.getByRole("heading", {
        name: messages.activity.welcomeTitle,
        exact: true,
      }),
    ).toBeVisible();
  } else {
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible(
      firstRenderTimeoutMs === undefined
        ? {}
        : { timeout: firstRenderTimeoutMs },
    );
  }
};

type Messages = typeof enMessages;

const ACTIVITY_BLOCKS =
  '[data-column-id="activity"] [data-slot="day-calendar-block"]';
const SUGGESTION_BLOCKS =
  '[data-column-id="entries"] button[data-state="suggestion"]';

const escapePattern = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** The button names carry their shortcut hint after the label. */
const acceptName = (messages: Messages) =>
  new RegExp(`^${escapePattern(messages.activity.review.createEntry)}`, "u");
const rejectName = (messages: Messages) =>
  new RegExp(`^${escapePattern(messages.onboarding.skip)}`, "u");

const suggestionCard = (page: Page, matter: string) =>
  page.getByRole("region", { name: matter, exact: true });

/**
 * Chooses a matter in the open matter picker. The picker opens with a
 * transition and follows its trigger as the card scrolls, so the option is
 * brought into view first and clicked only once the popup's animations have
 * finished and the option holds still across two frames: a click aimed
 * while it moves can land beside it. The picker closes on a choice, which
 * proves the click reached the option.
 */
const chooseMatter = async (page: Page, matter: RegExp) => {
  const picker = page.getByRole("dialog");
  const option = picker.getByRole("button", { name: matter });
  await option.scrollIntoViewIfNeeded();
  await picker.evaluate(
    async (popup) =>
      await Promise.all(
        popup
          .getAnimations({ subtree: true })
          .map(async (animation) => await animation.finished),
      ),
  );
  await expect
    .poll(async () =>
      option.evaluate(async (element) => {
        const before = element.getBoundingClientRect();
        await new Promise((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(resolve);
          });
        });
        const after = element.getBoundingClientRect();
        return (
          before.x === after.x &&
          before.y === after.y &&
          before.width === after.width &&
          before.height === after.height
        );
      }),
    )
    .toBe(true);
  await option.click();
  await expect(picker).toHaveCount(0);
};

/** Presses a card shortcut with the primary modifier the window reads from
 * its own user agent; Playwright's WebKit reports macOS on every host. */
const pressCardShortcut = async (page: Page, key: "Backspace" | "Enter") => {
  const platform = detectDesktopPlatform(
    await page.evaluate(() => navigator.userAgent),
  );
  await page.keyboard.press(
    `${platform === "mac" ? "Meta" : "Control"}+${key}`,
  );
};

// A block shorter than one line draws no text, so blocks are found by the
// accessible label every block carries.
const openSuggestion = async (page: Page, matter: string) => {
  await page
    .locator(SUGGESTION_BLOCKS)
    .and(page.locator(`[aria-label*="${matter}"]`))
    .first()
    .click();
  await expect(suggestionCard(page, matter)).toBeFocused();
};

type CaptureModeLabel =
  | "captureModeAppOnly"
  | "captureModeNothing"
  | "captureModeTitles"
  | "captureModeBrowserTitles";

/** One choice in an app's row of the Settings list, by its words. */
const captureMode = (
  page: Page,
  app: string,
  label: CaptureModeLabel,
  messages: Messages = enMessages,
) =>
  page
    .getByRole("group", {
      name: messages.activity.captureModeLabel.replace("{name}", () => app),
      exact: true,
    })
    .getByRole("button", { name: messages.activity[label], exact: true });

const batchRequests = (calls: TauriInvocation[]) =>
  calls.flatMap(({ args, command }) =>
    command === "time_entry_submit_batch_confirmed" ? [args["request"]] : [],
  );

/** Four matters, half an hour each, with recorded window titles. */
const TRIAGE_SNAPSHOT = {
  ...SNAPSHOT,
  captureDetails: true,
  detailsAccess: "ready",
  segments: [
    { matterId: "matter-1", windowTitle: "Lease draft.docx", hour: "09" },
    { matterId: "matter-2", windowTitle: "Service agreement.docx", hour: "10" },
    { matterId: "matter-3", windowTitle: "Board minutes.docx", hour: "11" },
    { matterId: "matter-4", windowTitle: "Lease annex.docx", hour: "12" },
  ].map(({ matterId, windowTitle, hour }) => ({
    appIdentifier: "com.example.editor",
    appName: "Example Editor",
    matterId,
    windowTitle,
    start: `2026-10-07T${hour}:00:00Z`,
    end: `2026-10-07T${hour}:30:00Z`,
  })),
} satisfies ActivityDaySnapshot;

for (const history of ["keep", "delete"] as const) {
  test(`excluding an app waits for the ${history} history choice`, async ({
    page,
  }) => {
    await installNativeBoundary({ page, view: "settings" });
    await captureMode(page, "Example Editor", "captureModeNothing").click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    expect(await tauriInvocations(page)).not.toContainEqual(
      expect.objectContaining({ command: "activity_exclude_app" }),
    );
    await page
      .getByRole("button", {
        name:
          history === "keep"
            ? enMessages.activity.keepHistory
            : enMessages.activity.deleteHistory,
      })
      .click();
    await expect(page.getByRole("alertdialog")).toBeHidden();
    expect(await tauriInvocations(page)).toContainEqual({
      command: "activity_exclude_app",
      args: {
        identifier: "com.example.editor",
        name: "Example Editor",
        history,
      },
    });
  });
}

test("canceling exclusion leaves recording and history unchanged", async ({
  page,
}) => {
  await installNativeBoundary({ page, view: "settings" });
  await captureMode(page, "Example Editor", "captureModeNothing").click();
  await page.getByRole("button", { name: enMessages.activity.cancel }).click();
  await expect(page.getByRole("alertdialog")).toBeHidden();
  // Details are off in this fixture, so the editor records its name only.
  await expect(
    captureMode(page, "Example Editor", "captureModeAppOnly"),
  ).toHaveAttribute("aria-pressed", "true");
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_exclude_app" }),
  );
});

test("only Accept sends the edited billing fields and the suggestion becomes a draft", async ({
  page,
}) => {
  await installNativeBoundary({ page });
  const suggestions = page.locator(SUGGESTION_BLOCKS);
  await expect(suggestions).toHaveCount(1);
  // The piece names its own range and minutes and the entry's total.
  await expect(suggestions).toHaveAttribute(
    "aria-label",
    new RegExp(
      `^${escapePattern(enMessages.activity.suggestionPieceLabel)
        .replace("\\{matter\\}", "Example matter")
        .replace("\\{range\\}", ".+")
        .replace("\\{duration\\}", "30 min")
        .replace("\\{total\\}", "30 min")}$`,
      "u",
    ),
  );
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  const narrative = card.getByRole("textbox", {
    name: enMessages.activity.entryNarrative,
  });
  await expect(narrative).toHaveValue("Work in Example Editor");
  const billable = card.getByRole("switch", {
    name: enMessages.activity.entryBillable,
  });
  await expect(billable).toBeChecked();
  await billable.click();
  await narrative.fill("Draft-only confidential narrative 71f3");
  const callsBefore = await tauriInvocations(page);
  expect(batchRequests(callsBefore)).toEqual([]);
  expect(callsBefore).not.toContainEqual(
    expect.objectContaining({ command: "activity_copy_text" }),
  );
  await card.getByRole("button", { name: acceptName(enMessages) }).click();
  await expect(page.getByRole("status")).toContainText("1 draft created");
  const timezoneId = await page.evaluate(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const calls = await tauriInvocations(page);
  expect(batchRequests(calls)).toEqual([
    {
      date: "2026-10-07",
      idempotencyKey: expect.any(String),
      items: [
        {
          entry: {
            matterId: "matter-1",
            dateWorked: "2026-10-07",
            timezoneId,
            durationMinutes: 30,
            narrative: "Draft-only confidential narrative 71f3",
            billable: false,
          },
          ranges: [
            { start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:30:00Z" },
          ],
        },
      ],
    },
  ]);
  // The local native boundary receives receipts, without app identities or raw segments.
  const submissions = JSON.stringify(batchRequests(calls));
  expect(submissions).not.toContain("Example Editor");
  expect(submissions).not.toContain("appIdentifier");
  expect(submissions).not.toContain("windowTitle");
  expect(submissions).not.toContain('"segments"');
  await expect(suggestions).toHaveCount(0);
  await expect(
    page.locator(
      '[data-column-id="entries"] [data-slot="day-calendar-block"][data-state="final"]',
    ),
  ).toHaveCount(1);
});

test("the calendar shows the saved matter colour and worked time over the recorded range", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      draftedEntries: [
        {
          entryId: "moved",
          start: "2026-10-07T09:00:00Z",
          end: "2026-10-07T09:30:00Z",
        },
      ],
    },
    dayEntries: [
      {
        id: "moved",
        matterId: "matter-2",
        matterName: "Second matter",
        matterReference: "S/2",
        narrative: "Reviewed agreement",
        durationMinutes: 45,
        billedMinutes: 45,
        splitFrom: null,
      },
    ],
  });
  const entry = page.locator(
    '[data-column-id="entries"] [data-slot="day-calendar-block"][data-state="final"]',
  );
  await expect(entry).toHaveAttribute(
    "aria-label",
    /Second matter, Entered 45 min/u,
  );
  await expect(entry.getByText("45 min", { exact: true })).toBeVisible();
  await expect(entry.locator('[data-slot="matter-tile"] rect')).toHaveAttribute(
    "fill",
    "var(--option-violet-soft)",
  );
  await expect(entry).toHaveCSS(
    "--day-calendar-tone",
    await entry.evaluate((el) =>
      getComputedStyle(el).getPropertyValue("--option-violet"),
    ),
  );
});

test("a rejected acceptance stays editable and the next acceptance uses a new batch key", async ({
  page,
}) => {
  await installNativeBoundary({ page, batchValidation: "reject-first" });
  await openSuggestion(page, "Example matter");
  const accept = page.getByRole("button", { name: acceptName(enMessages) });
  await accept.click();
  await expect(page.getByRole("alert")).toContainText(
    enMessages.activity.batchFailed,
  );
  await expect(
    page.getByRole("button", {
      name: retryTimeEntries,
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(accept).toBeEnabled();
  await accept.click();
  await expect(page.getByRole("status")).toContainText("1 draft created");
  const requests = batchRequests(await tauriInvocations(page));
  const entryFor = (matterId: string) =>
    expect.objectContaining({
      items: [
        expect.objectContaining({
          entry: expect.objectContaining({ matterId }),
        }),
      ],
    });
  expect(requests).toEqual([entryFor("matter-1"), entryFor("matter-1")]);
  const keys = requests.map((request) =>
    typeof request === "object" &&
    request !== null &&
    "idempotencyKey" in request
      ? request.idempotencyKey
      : null,
  );
  expect(new Set(keys).size).toBe(2);
});

test("unresolved draft creation offers no deletion and retains its batch key", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    batchValidation: "hold-first",
    snapshot: { ...SNAPSHOT, otherAccountHistoryDays: 1 },
  });
  await openSuggestion(page, "Example matter");
  await page.getByRole("button", { name: acceptName(enMessages) }).click();
  // Deletion lives in the Settings window, which the native pending state
  // blocks (see the pending settings test below).
  for (const name of [
    enMessages.activity.deleteDay,
    enMessages.activity.deleteAll,
    enMessages.activity.deleteOtherAccountHistory,
    enMessages.activity.excludeApp.replace("{name}", "Example Editor"),
  ]) {
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
  }
  await expect(
    page.getByRole("button", { name: enMessages.activity.previousDay }),
  ).toBeDisabled();
  await page.evaluate(() => {
    const changed: (() => void) | undefined = Reflect.get(
      window,
      "__STELLA_TEST_ACTIVITY_CHANGED__",
    );
    const reject: (() => void) | undefined = Reflect.get(
      window,
      "__STELLA_TEST_REJECT_BATCH__",
    );
    if (typeof changed !== "function" || typeof reject !== "function") {
      throw new TypeError("Native recovery controls are missing");
    }
    changed();
    reject();
  });
  const retry = page.getByRole("button", {
    name: retryTimeEntries,
    exact: true,
  });
  await expect(page.getByRole("alert")).toContainText(
    enMessages.activity.batchUnconfirmed,
  );
  await expect(retry).toBeEnabled();
  const before = await tauriInvocations(page);
  await retry.click();
  await expect(page.getByRole("status")).toContainText("1 draft created");
  const after = await tauriInvocations(page);
  const submissions = (calls: TauriInvocation[]) =>
    calls.filter(
      ({ command }) => command === "time_entry_submit_batch_confirmed",
    );
  expect(submissions(before)).toHaveLength(1);
  expect(submissions(after)).toHaveLength(2);
  expect(submissions(after).at(0)).toEqual(submissions(after).at(1));
  for (const command of [
    "activity_delete_day",
    "activity_delete_all",
    "activity_delete_other_account_history",
    "activity_exclude_app",
  ]) {
    expect(after).not.toContainEqual(expect.objectContaining({ command }));
  }
});

for (const recoveryState of ["empty", "unreadable", "off"] as const) {
  test(`stored pending drafts can be retried from ${recoveryState} activity`, async ({
    page,
  }) => {
    const entry = {
      matterId: "matter-1",
      dateWorked: SNAPSHOT.date,
      timezoneId: "Europe/Prague",
      durationMinutes: 30,
      narrative: "Stored confirmed narrative",
      billable: false,
    };
    const ranges = [
      { start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:30:00Z" },
    ];
    await installNativeBoundary({
      page,
      snapshot: {
        ...SNAPSHOT,
        segments: [],
        unreadable: recoveryState === "unreadable",
        recordingStatus: recoveryState === "off" ? "off" : "recording",
        pendingBatch: {
          idempotencyKey: "stored-recovery-key",
          entries: [entry],
          ranges: [ranges],
        },
      },
    });
    await page
      .getByRole("button", {
        name: retryTimeEntries,
        exact: true,
      })
      .click();
    await expect(page.getByRole("status")).toContainText("1 draft created");
    expect(await tauriInvocations(page)).toContainEqual({
      command: "time_entry_submit_batch_confirmed",
      args: {
        request: {
          date: SNAPSHOT.date,
          idempotencyKey: "stored-recovery-key",
          items: [{ entry, ranges }],
        },
      },
    });
  });
}

test("pending drafts protect every deletion in the activity settings", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: {
      ...SNAPSHOT,
      deletionStatus: "pending",
      otherAccountHistoryDays: 1,
    },
  });
  for (const name of [
    enMessages.activity.deleteDay,
    enMessages.activity.deleteAll,
    enMessages.activity.deleteOtherAccountHistory,
  ]) {
    await expect(
      page.getByRole("button", { name, exact: true }),
    ).toBeDisabled();
  }
  // "Nothing" can be chosen so the member can still stop recording an app
  // while keeping its history; deleting its history stays blocked.
  const nothing = captureMode(page, "Example Editor", "captureModeNothing");
  await expect(nothing).toBeEnabled();
  await expect(
    page
      .getByText(enMessages.activity.pendingActivityProtected, { exact: true })
      .filter({ visible: true }),
  ).toBeVisible();

  await nothing.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("button", {
      name: enMessages.activity.deleteHistory,
      exact: true,
    })
    .click();
  await expect(
    dialog.getByText(enMessages.activity.pendingActivityProtected, {
      exact: true,
    }),
  ).toBeVisible();
  for (const command of [
    "activity_delete_day",
    "activity_delete_all",
    "activity_delete_other_account_history",
    "activity_exclude_app",
  ]) {
    expect(await tauriInvocations(page)).not.toContainEqual(
      expect.objectContaining({ command }),
    );
  }

  await dialog
    .getByRole("button", { name: enMessages.activity.keepHistory, exact: true })
    .click();
  await expect(dialog).toBeHidden();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_exclude_app",
    args: {
      identifier: "com.example.editor",
      name: "Example Editor",
      history: "keep",
    },
  });
});

for (const recordingStatus of ["recording", "off"] as const) {
  test(`pending drafts on another day permit recovery navigation while ${recordingStatus}`, async ({
    page,
  }) => {
    await installNativeBoundary({
      page,
      snapshot: {
        ...SNAPSHOT,
        segments: [],
        recordingStatus,
        deletionStatus: "pending",
      },
    });
    await expect(
      page.getByRole("button", { name: enMessages.activity.previousDay }),
    ).toBeEnabled();
    await page
      .getByRole("button", { name: enMessages.activity.previousDay })
      .click();
    expect(await tauriInvocations(page)).toContainEqual({
      command: "activity_get_day",
      args: { date: "2026-10-06" },
    });
  });
}

for (const windowView of ["calendar", "review"] as const) {
  test(`a closed refusal frees the day without another submission in ${windowView}`, async ({
    page,
  }) => {
    const t = enMessages.activity;
    await installNativeBoundary({
      page,
      windowView,
      batchValidation: "close-first",
      snapshot: {
        ...SNAPSHOT,
        pendingBatch: PENDING_BATCH,
        deletionStatus: "pending",
      },
    });
    const retry = page.getByRole("button", {
      name: retryTimeEntries,
      exact: true,
    });
    await retry.click();
    await expect(page.getByText(t.batchClosed, { exact: true })).toBeVisible();
    await expect(
      page.getByText("Stored confirmed narrative", { exact: true }),
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.locator(SUGGESTION_BLOCKS)).toHaveCount(0);
    await page.getByRole("button", { name: t.batchCheck }).click();
    await page.getByRole("button", { name: t.batchDismiss }).click();
    const confirmation = page.getByRole("alertdialog");
    await expect(confirmation).toContainText(t.batchDismissDetails);
    await confirmation.getByRole("button", { name: t.batchDismiss }).click();
    await expect(page.getByText(t.batchClosed, { exact: true })).toHaveCount(0);
    await expect(page.locator(SUGGESTION_BLOCKS)).toHaveCount(0);
    const commands = await tauriInvocations(page);
    expect(
      commands.filter(
        (call) => call.command === "time_entry_submit_batch_confirmed",
      ),
    ).toHaveLength(1);
    expect(
      commands.filter((call) => call.command === "time_entry_open_day_time"),
    ).toHaveLength(1);
    expect(
      commands
        .filter((call) => call.command === "activity_dismiss_closed_batch")
        .map((call) => call.args),
    ).toEqual([
      { date: SNAPSHOT.date, idempotencyKey: PENDING_BATCH.idempotencyKey },
    ]);
  });
}

test("a reopened day with closed entries accepts only the new suggestion", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      closedBatches: [PENDING_BATCH],
      segments: SNAPSHOT.segments.map((piece) => ({
        ...piece,
        end: "2026-10-07T10:00:00Z",
      })),
    },
  });
  await expect(
    page.getByText(enMessages.activity.batchClosed, { exact: true }),
  ).toBeVisible();
  await openSuggestion(page, "Example matter");
  await page.getByRole("button", { name: acceptName(enMessages) }).click();
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter((call) => call.command === "time_entry_submit_batch_confirmed")
        .map((call) => call.args),
    )
    .toEqual([
      expect.objectContaining({
        request: expect.objectContaining({
          idempotencyKey: expect.not.stringMatching(
            PENDING_BATCH.idempotencyKey,
          ),
          items: [
            expect.objectContaining({
              entry: expect.objectContaining({ durationMinutes: 30 }),
              ranges: [
                { start: "2026-10-07T09:30:00Z", end: "2026-10-07T10:00:00Z" },
              ],
            }),
          ],
        }),
      }),
    ]);
  await expect(
    page.getByText(enMessages.activity.batchClosed, { exact: true }),
  ).toBeVisible();
});

test("a confirmed cancellation releases a stored draft even without a change event", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    batchValidation: "cancel-first",
    snapshot: {
      ...SNAPSHOT,
      pendingBatch: PENDING_BATCH,
      deletionStatus: "pending",
    },
  });
  const retry = page.getByRole("button", {
    name: retryTimeEntries,
    exact: true,
  });
  await retry.click();
  await expect(retry).toHaveCount(0);
  await openSuggestion(page, "Example matter");
  await expect(
    page.getByRole("button", { name: acceptName(enMessages) }),
  ).toBeEnabled();
});

test("clearing the day also clears locally acknowledged closed narratives", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    batchValidation: "close-first",
    snapshot: {
      ...SNAPSHOT,
      pendingBatch: PENDING_BATCH,
      deletionStatus: "pending",
    },
  });
  await page
    .getByRole("button", { name: retryTimeEntries, exact: true })
    .click();
  const narrative = page.getByText("Stored confirmed narrative", {
    exact: true,
  });
  await expect(narrative).toBeVisible();
  await page.evaluate(
    (next) => {
      const update: ((snapshot: typeof next) => void) | undefined = Reflect.get(
        window,
        "__STELLA_TEST_SET_SNAPSHOT__",
      );
      if (typeof update !== "function") {
        throw new TypeError("Snapshot control is missing");
      }
      update(next);
    },
    { ...SNAPSHOT, segments: [] },
  );
  await expect(narrative).toHaveCount(0);
});

test("stored pending drafts stay immutable after a rejected retry until cancellation is confirmed", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    batchValidation: "reject-first",
    snapshot: {
      ...SNAPSHOT,
      pendingBatch: PENDING_BATCH,
      deletionStatus: "pending",
    },
  });
  const retry = page.getByRole("button", {
    name: retryTimeEntries,
    exact: true,
  });
  await retry.click();
  await expect(page.getByRole("alert")).toContainText(
    enMessages.activity.batchFailed,
  );
  await expect(retry).toBeEnabled();
  await openSuggestion(page, "Example matter");
  const accept = page.getByRole("button", { name: acceptName(enMessages) });
  await expect(accept).toBeDisabled();
  await page.evaluate((next) => {
    const update: ((snapshot: typeof next) => void) | undefined = Reflect.get(
      window,
      "__STELLA_TEST_SET_SNAPSHOT__",
    );
    if (typeof update !== "function") {
      throw new TypeError("Snapshot control is missing");
    }
    update(next);
  }, SNAPSHOT);
  await expect(retry).toHaveCount(0);
  await expect(accept).toBeEnabled();
});

test("unreadable saved activity explains why deletion is unavailable", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: {
      ...SNAPSHOT,
      persistence: "deletionOnly",
      recordingStatus: "off",
      deletionStatus: "unavailable",
      otherAccountHistoryDays: 3,
    },
  });
  await expect(
    page
      .getByText(enMessages.activity.errorRead, { exact: true })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: enMessages.activity.deleteAll,
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    }),
  ).toBeDisabled();
});

for (const deletionStatus of ["keyMissing", "unreadable"] as const) {
  test(`saved activity that cannot be opened (${deletionStatus}) sends recovery to the settings`, async ({
    page,
  }) => {
    await installNativeBoundary({
      page,
      snapshot: {
        ...SNAPSHOT,
        persistence: "deletionOnly",
        recordingStatus: "off",
        deletionStatus,
        otherAccountHistoryDays: 3,
      },
    });
    for (const name of [
      enMessages.activity.deleteAll,
      enMessages.activity.unreadableEraseAction,
      enMessages.activity.deleteOtherAccountHistory,
    ]) {
      await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
        0,
      );
    }
    await page
      .getByRole("button", { name: enMessages.activity.settings, exact: true })
      .click();
    expect(await tauriInvocations(page)).toContainEqual({
      command: "activity_open_settings",
      args: {},
    });
  });
}

test("the activity window opens its settings in the Settings window", async ({
  page,
}) => {
  await installNativeBoundary({ page });
  await page
    .getByRole("button", { name: enMessages.activity.settings, exact: true })
    .click();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_open_settings",
    args: {},
  });
});

test("the Activity page is absent while the activity feature is off", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    activityEnabled: false,
  });
  const pages = page.getByRole("navigation");
  await expect(
    pages.getByRole("button", {
      name: enMessages.settings.pages.general,
      exact: true,
    }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    pages.getByRole("button", {
      name: enMessages.settings.pages.activity,
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", {
      name: enMessages.activity.captureModesTitle,
      exact: true,
    }),
  ).toHaveCount(0);
  expect(await tauriInvocations(page)).toContainEqual({
    command: "is_activity_enabled",
    args: {},
  });
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_get_settings" }),
  );
});

test("the Activity page reads settings, never the day timeline", async ({
  page,
}) => {
  await installNativeBoundary({ page, view: "settings" });
  await expect(
    page.getByRole("navigation").getByRole("button", {
      name: enMessages.settings.pages.activity,
      exact: true,
    }),
  ).toHaveAttribute("aria-current", "page");
  const commands = (await tauriInvocations(page)).map(({ command }) => command);
  expect(commands).toContain("activity_get_settings");
  expect(commands).not.toContain("activity_get_day");
});

test("empty recovery keeps its saved receipt visible until navigating to another day", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      segments: [],
      pendingBatch: PENDING_BATCH,
      deletionStatus: "pending",
    },
  });
  await page
    .getByRole("button", {
      name: retryTimeEntries,
      exact: true,
    })
    .click();
  await expect(page.getByRole("status")).toContainText("1 draft created");
  await expect(
    page.getByRole("button", {
      name: retryTimeEntries,
      exact: true,
    }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: enMessages.activity.previousDay })
    .click();
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(
    page.getByText(enMessages.activity.empty, { exact: true }),
  ).toBeVisible();
});

test("a saved draft receipt remains saved while its snapshot refresh is pending", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    batchReceipt: "keep-pending",
    snapshot: {
      ...SNAPSHOT,
      pendingBatch: PENDING_BATCH,
      deletionStatus: "pending",
    },
  });
  await page
    .getByRole("button", {
      name: retryTimeEntries,
      exact: true,
    })
    .click();
  await expect(page.getByRole("status")).toContainText("1 draft created");
  await expect(
    page.getByRole("button", {
      name: retryTimeEntries,
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: enMessages.activity.previousDay }),
  ).toBeEnabled();
});

test("a failed draft receipt remains retryable with the same stored batch key", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    batchReceipt: "fail-first",
    snapshot: {
      ...SNAPSHOT,
      pendingBatch: PENDING_BATCH,
      deletionStatus: "pending",
    },
  });
  const retry = page.getByRole("button", {
    name: retryTimeEntries,
    exact: true,
  });
  await retry.click();
  await expect(page.getByRole("alert")).toContainText(
    enMessages.activity.draftMarkerFailed,
  );
  await expect(retry).toBeEnabled();
  await expect(
    page.getByRole("button", { name: enMessages.activity.previousDay }),
  ).toBeEnabled();
  await retry.click();
  await expect(page.getByRole("status")).toContainText("1 draft created");
  const calls = await tauriInvocations(page);
  const expected = {
    command: "time_entry_submit_batch_confirmed",
    args: {
      request: {
        date: SNAPSHOT.date,
        idempotencyKey: PENDING_BATCH.idempotencyKey,
        items: [
          { entry: PENDING_BATCH.entries[0], ranges: PENDING_BATCH.ranges[0] },
        ],
      },
    },
  };
  expect(
    calls.filter(
      ({ command }) => command === "time_entry_submit_batch_confirmed",
    ),
  ).toEqual([expected, expected]);
});

for (const currentKeyStatus of ["available", "keyMissing"] as const) {
  test(`inactive missing-key history requires confirmation with current key ${currentKeyStatus}`, async ({
    page,
  }) => {
    await installNativeBoundary({
      page,
      view: "settings",
      historyDeletion: "keyMissing",
      snapshot: {
        ...SNAPSHOT,
        otherAccountHistoryDays: 3,
        deletionStatus: currentKeyStatus,
        persistence:
          currentKeyStatus === "keyMissing" ? "deletionOnly" : "encrypted",
      },
    });
    await page
      .getByRole("button", {
        name: enMessages.activity.deleteOtherAccountHistory,
        exact: true,
      })
      .click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", {
        name: enMessages.activity.deleteOtherAccountHistory,
        exact: true,
      })
      .click();
    await expect(page.getByRole("alertdialog")).toContainText(
      enMessages.activity.unrecoverableOtherHistoryConfirmation,
    );
    expect(await tauriInvocations(page)).toContainEqual({
      command: "activity_delete_other_account_history",
      args: { recovery: "preserve" },
    });
    expect(await tauriInvocations(page)).not.toContainEqual(
      expect.objectContaining({ command: "activity_delete_all" }),
    );
    expect(await tauriInvocations(page)).not.toContainEqual({
      command: "activity_delete_other_account_history",
      args: { recovery: "discardUnrecoverable" },
    });
    await page
      .getByRole("alertdialog")
      .getByRole("button", {
        name: enMessages.activity.deleteOtherAccountHistory,
        exact: true,
      })
      .click();
    expect(await tauriInvocations(page)).toContainEqual({
      command: "activity_delete_other_account_history",
      args: { recovery: "discardUnrecoverable" },
    });
  });
}

test("pending drafts dated after today remain reachable after the clock moves backward", async ({
  page,
}) => {
  const futureDate = "2026-10-08";
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      segments: [],
      latestDate: futureDate,
      deletionStatus: "pending",
    },
    additionalSnapshots: [
      {
        ...SNAPSHOT,
        date: futureDate,
        latestDate: futureDate,
        segments: [],
        deletionStatus: "pending",
        pendingBatch: {
          ...PENDING_BATCH,
          entries: PENDING_BATCH.entries.map((entry) => ({
            ...entry,
            dateWorked: futureDate,
          })),
        },
      },
    ],
  });
  const next = page.getByRole("button", { name: enMessages.activity.nextDay });
  await expect(next).toBeEnabled();
  await next.click();
  await expect(
    page.getByRole("button", {
      name: retryTimeEntries,
      exact: true,
    }),
  ).toBeEnabled();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_get_day",
    args: { date: futureDate },
  });
  await expect(next).toBeDisabled();
});

const UNREADABLE_PENDING_SNAPSHOT = {
  ...SNAPSHOT,
  segments: [],
  pendingBatch: PENDING_BATCH,
  unreadable: true,
  deletionStatus: "unreadable",
} satisfies ActivityDaySnapshot;

test("stored pending retry over unreadable activity stays retryable", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: UNREADABLE_PENDING_SNAPSHOT });
  await expect(
    page.getByRole("button", {
      name: retryTimeEntries,
      exact: true,
    }),
  ).toBeVisible();
});

test("stored pending retry permits confirmed unreadable repair while ordinary deletion stays blocked", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: UNREADABLE_PENDING_SNAPSHOT,
  });
  const deleteDay = page.getByRole("button", {
    name: enMessages.activity.deleteDay,
    exact: true,
  });
  await expect(deleteDay).toBeDisabled();
  const repair = page.getByRole("button", {
    name: enMessages.activity.unreadableEraseAction,
    exact: true,
  });
  await expect(repair).toBeEnabled();
  await repair.click();
  await expect(page.getByRole("alertdialog")).toContainText(
    enMessages.activity.unreadableEraseConfirmation,
  );
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: enMessages.activity.unreadableEraseAction,
      exact: true,
    })
    .click();
  await expect(repair).toHaveCount(0);
  await expect(deleteDay).toBeEnabled();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_delete_all",
    args: { recovery: "discardUnreadable" },
  });
});

test("unreadable activity erase requires confirmation of lost pending recovery", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: { ...SNAPSHOT, unreadable: true, deletionStatus: "unreadable" },
  });
  await page
    .getByRole("button", {
      name: enMessages.activity.unreadableEraseAction,
      exact: true,
    })
    .click();
  await expect(page.getByRole("alertdialog")).toContainText(
    enMessages.activity.unreadableEraseConfirmation,
  );
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_delete_all" }),
  );
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: enMessages.activity.unreadableEraseAction,
      exact: true,
    })
    .click();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_delete_all",
    args: { recovery: "discardUnreadable" },
  });
});

test("inactive unreadable history reaches its dedicated confirmed recovery path", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    historyDeletion: "unreadable",
    snapshot: { ...SNAPSHOT, otherAccountHistoryDays: 3 },
  });
  await page
    .getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    })
    .click();
  await expect(page.getByRole("alertdialog")).toContainText(
    enMessages.activity.unrecoverableOtherHistoryConfirmation,
  );
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    })
    .click();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_delete_other_account_history",
    args: { recovery: "discardUnrecoverable" },
  });
});

test("mixed inactive recovery failures use one confirmation and one discard mode", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    historyDeletion: "mixed",
    snapshot: { ...SNAPSHOT, otherAccountHistoryDays: 3 },
  });
  await page
    .getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    })
    .click();
  await expect(page.getByRole("alertdialog")).toContainText(
    enMessages.activity.unrecoverableOtherHistoryConfirmation,
  );
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "activity_delete_other_account_history",
    ),
  ).toEqual([
    {
      command: "activity_delete_other_account_history",
      args: { recovery: "preserve" },
    },
    {
      command: "activity_delete_other_account_history",
      args: { recovery: "discardUnrecoverable" },
    },
  ]);
});

for (const view of ["activity", "settings"] as const) {
  test(`incompatible saved activity asks for an app update and exposes no erase action (${view})`, async ({
    page,
  }) => {
    await installNativeBoundary({
      page,
      view,
      snapshot: {
        ...SNAPSHOT,
        persistence: "deletionOnly",
        recordingStatus: "off",
        deletionStatus: "incompatible",
      },
    });
    await expect(
      page.getByText(enMessages.activity.incompatibleActivity, {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", {
        name: enMessages.activity.deleteAll,
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", {
        name: enMessages.activity.unreadableEraseAction,
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  });
}

test("healthy current activity shows incompatible history guidance and protects deletion", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: {
      ...SNAPSHOT,
      deletionStatus: "incompatible",
      otherAccountHistoryDays: 3,
    },
  });
  await expect(page.getByRole("alert")).toHaveText(
    enMessages.activity.incompatibleActivity,
  );
  for (const name of [
    enMessages.activity.deleteDay,
    enMessages.activity.deleteAll,
    enMessages.activity.deleteOtherAccountHistory,
  ]) {
    await expect(
      page.getByRole("button", { name, exact: true }),
    ).toBeDisabled();
  }
  await expect(
    page.getByRole("button", {
      name: enMessages.activity.unreadableEraseAction,
      exact: true,
    }),
  ).toHaveCount(0);
});

test("an open erase dialog disappears safely when saved history becomes incompatible", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await installNativeBoundary({ page, view: "settings" });
  await page
    .getByRole("button", { name: enMessages.activity.deleteDay, exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.evaluate(
    (next) => {
      const update: ((snapshot: typeof next) => void) | undefined = Reflect.get(
        window,
        "__STELLA_TEST_SET_SNAPSHOT__",
      );
      if (typeof update !== "function") {
        throw new TypeError("Snapshot control is missing");
      }
      update(next);
    },
    { ...SNAPSHOT, deletionStatus: "incompatible" },
  );
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveText(
    enMessages.activity.incompatibleActivity,
  );
  expect(pageErrors).toEqual([]);
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_delete_day" }),
  );
});

test("inactive incompatible history closes consent and requests an app update", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    historyDeletion: "incompatible",
    snapshot: { ...SNAPSHOT, otherAccountHistoryDays: 3 },
  });
  await page
    .getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText(
    enMessages.activity.incompatibleActivity,
  );
  expect(await tauriInvocations(page)).not.toContainEqual({
    command: "activity_delete_other_account_history",
    args: { recovery: "discardUnrecoverable" },
  });
});

test("missing-key erase requires explicit confirmation that draft recovery will be lost", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: {
      ...SNAPSHOT,
      persistence: "deletionOnly",
      recordingStatus: "off",
      deletionStatus: "keyMissing",
    },
  });
  await page
    .getByRole("button", { name: enMessages.activity.deleteAll, exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toContainText(
    enMessages.activity.missingKeyEraseConfirmation,
  );
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_delete_all" }),
  );
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: enMessages.activity.deleteAll,
      exact: true,
    })
    .click();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_delete_all",
    args: { recovery: "discardMissingKey" },
  });
});

test("only an explicit summary copy publishes activity to the clipboard", async ({
  page,
}) => {
  await installNativeBoundary({ page });
  await openSuggestion(page, "Example matter");
  const callsBeforeCopy = await tauriInvocations(page);
  expect(callsBeforeCopy).not.toContainEqual(
    expect.objectContaining({ command: "activity_copy_text" }),
  );
  expect(callsBeforeCopy).not.toContainEqual(
    expect.objectContaining({ command: expect.stringContaining("clipboard_") }),
  );
  await suggestionCard(page, "Example matter")
    .getByRole("button", { name: enMessages.activity.copySummary })
    .click();
  await expect(
    page.getByRole("button", { name: enMessages.activity.copied }),
  ).toBeVisible();
  const callsAfterCopy = await tauriInvocations(page);
  expect(callsAfterCopy).toContainEqual({
    command: "activity_copy_text",
    args: { text: expect.stringContaining("Example Editor") },
  });
  expect(
    callsAfterCopy.filter(({ command }) => command === "activity_copy_text"),
  ).toHaveLength(1);
});

for (const state of [
  { persistence: "encrypted", recordingStatus: "recording" },
  { persistence: "encrypted", recordingStatus: "off" },
] as const) {
  test(`other-account history is count-only and deletion is confirmed in ${state.persistence}/${state.recordingStatus}`, async ({
    page,
  }) => {
    await installNativeBoundary({
      page,
      view: "settings",
      snapshot: {
        ...SNAPSHOT,
        ...state,
        otherAccountHistoryDays: 3,
      },
    });
    await expect(
      page.getByText("3 saved days remain on this device.", { exact: true }),
    ).toBeVisible();
    const openDelete = page.getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    });
    await openDelete.click();
    await expect(page.getByRole("alertdialog")).toContainText(
      "Delete 3 saved days from other accounts on this device? This cannot be undone.",
    );
    expect(await tauriInvocations(page)).not.toContainEqual(
      expect.objectContaining({
        command: "activity_delete_other_account_history",
      }),
    );
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: enMessages.activity.cancel, exact: true })
      .click();
    await expect(page.getByRole("alertdialog")).toBeHidden();
    expect(await tauriInvocations(page)).not.toContainEqual(
      expect.objectContaining({
        command: "activity_delete_other_account_history",
      }),
    );
    await openDelete.click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", {
        name: enMessages.activity.deleteOtherAccountHistory,
        exact: true,
      })
      .click();
    await expect(page.getByRole("alertdialog")).toBeHidden();
    await expect(openDelete).toBeHidden();
    expect(await tauriInvocations(page)).toContainEqual({
      command: "activity_delete_other_account_history",
      args: { recovery: "preserve" },
    });
  });
}

test("no other-account history note is shown when its day count is zero", async ({
  page,
}) => {
  await installNativeBoundary({ page, view: "settings" });
  await expect(
    page.getByRole("button", {
      name: enMessages.activity.deleteOtherAccountHistory,
      exact: true,
    }),
  ).toHaveCount(0);
});

test("detail capture is unchecked in welcome and recording starts without enabling it", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: FIRST_OPEN_SNAPSHOT,
  });
  const details = page.getByRole("checkbox", {
    name: enMessages.activity.captureDetails,
  });
  await expect(details).not.toBeChecked();
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_set_capture_details" }),
  );
  await page
    .getByRole("button", { name: enMessages.activity.welcomeStart })
    .click();
  await expect(
    page.getByRole("button", { name: enMessages.activity.pause, exact: true }),
  ).toBeVisible();
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_set_capture_details" }),
  );
});

test("detail capture changes only on explicit choice in the welcome", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: FIRST_OPEN_SNAPSHOT,
  });
  const details = page.getByRole("checkbox", {
    name: enMessages.activity.captureDetails,
  });
  await details.check();
  await expect(details).toBeChecked();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_set_capture_details",
    args: { enabled: true },
  });
  await page
    .getByRole("button", { name: enMessages.activity.welcomeStart })
    .click();
  await expect(
    page.getByRole("button", { name: enMessages.activity.pause, exact: true }),
  ).toBeVisible();
});

test("detail capture is unchecked in the settings until chosen and can be turned off", async ({
  page,
}) => {
  await installNativeBoundary({ page, view: "settings" });
  const details = page.getByRole("switch", {
    name: enMessages.activity.captureDetails,
  });
  await expect(details).not.toBeChecked();
  await details.check();
  await expect(details).toBeChecked();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_set_capture_details",
    args: { enabled: true },
  });
  await details.uncheck();
  await expect(details).not.toBeChecked();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_set_capture_details",
    args: { enabled: false },
  });
});

test("accessibility hint opens system settings only after a user request", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: {
      ...SNAPSHOT,
      captureDetails: true,
      detailsAccess: "accessibilityRequired",
    },
  });
  // Settings show the Activity window's own strip under the titles row.
  const strip = page.getByRole("region", {
    name: enMessages.activity.titlesNotRecorded,
  });
  await expect(strip).toBeVisible();
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({
      command: "activity_open_accessibility_settings",
    }),
  );
  await strip
    .getByRole("button", {
      name: enMessages.activity.openAccessibilitySettings,
    })
    .click();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_open_accessibility_settings",
    args: {},
  });
});

test("per-app modes keep time recording and allow window titles to be restored", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: {
      ...SNAPSHOT,
      captureDetails: true,
      detailsAccess: "ready",
    },
  });
  const titles = captureMode(page, "Example Editor", "captureModeTitles");
  const appOnly = captureMode(page, "Example Editor", "captureModeAppOnly");
  await expect(titles).toHaveAttribute("aria-pressed", "true");
  await appOnly.click();
  await expect(appOnly).toHaveAttribute("aria-pressed", "true");
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_set_app_detail_capture",
    args: {
      identifier: "com.example.editor",
      name: "Example Editor",
      mode: "appNameOnly",
    },
  });
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_exclude_app" }),
  );
  await titles.click();
  await expect(titles).toHaveAttribute("aria-pressed", "true");
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_set_app_detail_capture",
    args: {
      identifier: "com.example.editor",
      name: "Example Editor",
      mode: "includeDetails",
    },
  });
});

const NATIVE_BROWSER = {
  identifier: "native-classified.browser",
  name: "Native Browser",
};

/** A day with one browser the native side classified, used for an hour. */
const BROWSER_DAY = {
  ...SNAPSHOT,
  captureDetails: true,
  detailsAccess: "ready",
  browserApps: [NATIVE_BROWSER],
  segments: [
    ...SNAPSHOT.segments,
    {
      appIdentifier: NATIVE_BROWSER.identifier,
      appName: NATIVE_BROWSER.name,
      start: "2026-10-07T09:30:00Z",
      end: "2026-10-07T10:30:00Z",
    },
  ],
} satisfies ActivityDaySnapshot;

test("a browser records its app name until titles are chosen for it in settings", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: BROWSER_DAY,
  });
  const titles = captureMode(
    page,
    NATIVE_BROWSER.name,
    "captureModeBrowserTitles",
  );
  const appOnly = captureMode(page, NATIVE_BROWSER.name, "captureModeAppOnly");
  await expect(appOnly).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByText(enMessages.activity.browserPrivacyNote, { exact: true }),
  ).toBeVisible();
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_set_browser_title_capture" }),
  );
  await titles.click();
  await expect(titles).toHaveAttribute("aria-pressed", "true");
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_set_browser_title_capture",
    args: { ...NATIVE_BROWSER, enabled: true },
  });
  await appOnly.click();
  await expect(appOnly).toHaveAttribute("aria-pressed", "true");
  const changes = (await tauriInvocations(page)).filter(({ command }) =>
    [
      "activity_set_browser_title_capture",
      "activity_set_app_detail_capture",
    ].includes(command),
  );
  // Titles stop first; the name-only choice keeps the browser decided.
  expect(changes.slice(-2)).toEqual([
    {
      command: "activity_set_browser_title_capture",
      args: { ...NATIVE_BROWSER, enabled: false },
    },
    {
      command: "activity_set_app_detail_capture",
      args: { ...NATIVE_BROWSER, mode: "appNameOnly" },
    },
  ]);
});

test("an excluded app is recorded again only after its new mode is saved", async ({
  page,
}) => {
  const music = { identifier: "com.example.music", name: "Example Music" };
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: {
      ...SNAPSHOT,
      captureDetails: true,
      detailsAccess: "ready",
      excludedApps: [music],
    },
  });
  const appOnly = captureMode(page, music.name, "captureModeAppOnly");
  await expect(
    captureMode(page, music.name, "captureModeNothing"),
  ).toHaveAttribute("aria-pressed", "true");
  await appOnly.click();
  await expect(appOnly).toHaveAttribute("aria-pressed", "true");
  const changes = (await tauriInvocations(page)).filter(({ command }) =>
    [
      "activity_set_app_detail_capture",
      "activity_remove_app_exclusion",
    ].includes(command),
  );
  expect(changes).toEqual([
    {
      command: "activity_set_app_detail_capture",
      args: { ...music, mode: "appNameOnly" },
    },
    {
      command: "activity_remove_app_exclusion",
      args: { identifier: music.identifier },
    },
  ]);
});

test("with details off the modes say why window titles are unavailable", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: {
      ...BROWSER_DAY,
      captureDetails: false,
      detailsAccess: "disabled",
      browserTitleApps: [NATIVE_BROWSER],
    },
  });
  for (const [app, titleLabel] of [
    ["Example Editor", "captureModeTitles"],
    [NATIVE_BROWSER.name, "captureModeBrowserTitles"],
  ] as const) {
    const titles = captureMode(page, app, titleLabel);
    await expect(titles).toBeDisabled();
    await expect(titles).toHaveAttribute("aria-pressed", "false");
    await expect(captureMode(page, app, "captureModeAppOnly")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(
      page.getByRole("group", {
        name: enMessages.activity.captureModeLabel.replace("{name}", () => app),
      }),
    ).toHaveAccessibleDescription(enMessages.activity.captureModesDetailsOff);
  }
  await expect(
    page.getByText(enMessages.activity.captureModesDetailsOff, { exact: true }),
  ).toBeVisible();
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({
      command: "activity_set_browser_title_capture",
    }),
  );
});

const browserQuestion = (page: Page) =>
  page.getByRole("region", {
    name: enMessages.activity.browserQuestionTitle.replace(
      "<bdi>{browser}</bdi>",
      () => NATIVE_BROWSER.name,
    ),
    exact: true,
  });

for (const [answer, expected] of [
  [
    "browserQuestionRecordTitles",
    {
      command: "activity_set_browser_title_capture",
      args: { ...NATIVE_BROWSER, enabled: true },
    },
  ],
  [
    "browserQuestionAppNameOnly",
    {
      command: "activity_set_app_detail_capture",
      args: { ...NATIVE_BROWSER, mode: "appNameOnly" },
    },
  ],
] as const) {
  test(`answering the browser question with ${answer} saves that choice and hides it`, async ({
    page,
  }) => {
    await installNativeBoundary({ page, snapshot: BROWSER_DAY });
    const question = browserQuestion(page);
    await expect(question).toBeVisible();
    expect(await tauriInvocations(page)).not.toContainEqual(
      expect.objectContaining({
        command: "activity_set_browser_title_capture",
      }),
    );
    const button = question.getByRole("button", {
      name: enMessages.activity[answer],
      exact: true,
    });
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(question).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText(NATIVE_BROWSER.name);
    await expect(page.getByRole("status")).toBeFocused();
    const changes = (await tauriInvocations(page)).filter(({ command }) =>
      [
        "activity_set_browser_title_capture",
        "activity_set_app_detail_capture",
        "activity_remove_app_exclusion",
      ].includes(command),
    );
    expect(changes).toEqual([expected]);
  });
}

test("the browser question can be put off without a choice", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: BROWSER_DAY });
  const question = browserQuestion(page);
  await question
    .getByRole("button", {
      name: enMessages.activity.browserQuestionLater,
      exact: true,
    })
    .click();
  await expect(question).toHaveCount(0);
  const commands = (await tauriInvocations(page)).map(({ command }) => command);
  expect(commands).not.toContain("activity_set_browser_title_capture");
  expect(commands).not.toContain("activity_set_app_detail_capture");
});

test("the browser question waits for detail recording", async ({ page }) => {
  await installNativeBoundary({
    page,
    snapshot: { ...BROWSER_DAY, captureDetails: false },
  });
  await expect(page.locator("[data-activity-browser-question]")).toHaveCount(0);
  await page.evaluate((next) => {
    const setSnapshot: ((snapshot: typeof next) => void) | undefined =
      Reflect.get(window, "__STELLA_TEST_SET_SNAPSHOT__");
    if (typeof setSnapshot === "function") {
      setSnapshot(next);
    }
  }, BROWSER_DAY);
  await expect(browserQuestion(page)).toBeVisible();
});

test("document names render locally without publishing full paths", async ({
  page,
}) => {
  const document = "/private/synthetic/memo.docx";
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      captureDetails: true,
      detailsAccess: "ready",
      segments: SNAPSHOT.segments.map((entry) => ({
        ...entry,
        document,
        windowTitle: "Synthetic title",
      })),
    },
  });
  await expect(
    page.locator(ACTIVITY_BLOCKS).filter({ hasText: "memo.docx" }),
  ).toHaveCount(1);
  await expect(page.getByText(document)).toHaveCount(0);
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await expect(card.getByRole("tabpanel")).toContainText("memo.docx");
  await expect(card).not.toContainText(document);
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_copy_text" }),
  );
  await card
    .getByRole("button", { name: enMessages.activity.copySummary })
    .click();
  await expect(
    page.getByRole("button", { name: enMessages.activity.copied }),
  ).toBeVisible();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_copy_text",
    args: { text: expect.stringContaining("memo.docx") },
  });
  expect(await tauriInvocations(page)).not.toContainEqual({
    command: "activity_copy_text",
    args: { text: expect.stringContaining(document) },
  });
});

test("short matched activity counts toward its matter draft", async ({
  page,
}) => {
  const sample = SNAPSHOT.segments.at(0);
  if (!sample) {
    throw new TypeError("Activity fixture must contain a segment");
  }
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      segments: [
        {
          ...sample,
          start: "2026-10-07T09:00:00Z",
          end: "2026-10-07T09:02:59Z",
        },
      ],
    },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await expect(card).toContainText("0.1 h");
  await expect(
    card.getByRole("button", { name: acceptName(enMessages) }),
  ).toBeEnabled();
});

for (const language of ["en", "ar"] as const) {
  test(`welcome privacy details disclose on request in ${language}`, async ({
    page,
  }, testInfo) => {
    const messages = language === "ar" ? arMessages : enMessages;
    await page.setViewportSize({ width: 560, height: 950 });
    await installNativeBoundary({
      page,
      snapshot: FIRST_OPEN_SNAPSHOT,
      language,
    });
    await expect(
      page.getByText(messages.activity.disclosure.aiDraftProvider),
    ).toBeHidden();
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      language === "ar" ? "rtl" : "ltr",
    );
    await expect(page.locator("[data-activity-preview-matter]")).toHaveCSS(
      "opacity",
      "1",
    );
    await page.screenshot({
      path: testInfo.outputPath(`welcome-${language}.png`),
      fullPage: true,
    });
    const disclosure = page.getByRole("button", {
      name: messages.activity.welcomeLearnMore,
      exact: true,
    });
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await disclosure.focus();
    await disclosure.press("Enter");
    await expect(disclosure).toBeFocused();
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    // The drafts fact opens a detail that names the provider a draft goes to.
    const details = page.getByRole("button", {
      name: messages.activity.disclosure.sent.aiDrafts,
      exact: true,
    });
    const provider = page.getByText(
      messages.activity.disclosure.aiDraftProvider,
    );
    await expect(details).toBeVisible();
    await expect(provider).toBeHidden();
    await details.click();
    await expect(provider).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(provider).toBeHidden();
    await expect(details).toBeVisible();
    const card = page
      .getByRole("heading", { name: messages.activity.welcomeTitle })
      .locator("..");
    await expect
      .poll(
        async () =>
          await details.evaluate((element) => {
            const section = element.closest("section");
            const content = element.getBoundingClientRect();
            const bounds = section?.getBoundingClientRect();
            return (
              bounds !== undefined &&
              content.left >= bounds.left &&
              content.right <= bounds.right &&
              content.bottom <= bounds.bottom &&
              element.scrollWidth <= element.clientWidth
            );
          }),
      )
      .toBe(true);
    await expect(
      card.getByRole("button", { name: messages.activity.welcomeStart }),
    ).toBeVisible();
    await disclosure.press("Space");
    await expect(disclosure).toBeFocused();
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect(details).toBeHidden();
    await disclosure.click();
    await expect(details).toBeVisible();
    for (const command of [
      "activity_set_recording_status",
      "activity_set_capture_details",
    ]) {
      expect(await tauriInvocations(page)).not.toContainEqual(
        expect.objectContaining({ command }),
      );
    }
  });
}

const ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=";

const VISUALS_SNAPSHOT = {
  ...SNAPSHOT,
  sourceAppVisuals: [
    { key: "com.example.editor", iconDataUrl: ICON_DATA_URL, color: null },
  ],
  segments: [
    ...SNAPSHOT.segments,
    {
      appIdentifier: "com.example.viewer",
      appName: "Preview",
      start: "2026-10-07T10:00:00Z",
      end: "2026-10-07T10:30:00Z",
    },
  ],
} satisfies ActivityDaySnapshot;

test("the calendar reuses local app visuals and keeps a neutral fallback", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: VISUALS_SNAPSHOT });
  const blocks = page.locator(ACTIVITY_BLOCKS);
  await expect(
    blocks.filter({ hasText: "Example Editor" }).locator("img"),
  ).toHaveAttribute("src", ICON_DATA_URL);
  const fallback = blocks.filter({ hasText: "Preview" });
  await expect(fallback.locator("img")).toHaveCount(0);
  await expect(fallback.locator("svg").first()).toBeAttached();
});

test("hovering an Activity block lists its apps with time and title, then counts the rest", async ({
  page,
}) => {
  const apps = Array.from({ length: 7 }, (_, index) => ({
    appIdentifier: `com.example.app-${String(index)}`,
    appName: `App ${String(index)}`,
    windowTitle: `Window ${String(index)}`,
    // Longest first: app 0 has seven minutes, app 6 one.
    minutes: 7 - index,
  }));
  let minute = 0;
  const segments = apps.map(({ minutes, ...app }) => {
    const start = minute;
    minute += minutes;
    return {
      ...app,
      start: new Date(Date.UTC(2026, 9, 7, 9, start)).toISOString(),
      end: new Date(Date.UTC(2026, 9, 7, 9, minute)).toISOString(),
    };
  });
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      captureDetails: true,
      detailsAccess: "ready",
      segments,
    },
  });
  await page
    .locator(ACTIVITY_BLOCKS)
    .and(page.locator('[data-kind="mixed"]'))
    .hover();
  const details = page.locator('[data-slot="tooltip-popup"]');
  await expect(details).toBeVisible();
  for (const { appName, windowTitle } of apps.slice(0, 5)) {
    await expect(details).toContainText(appName);
    await expect(details).toContainText(windowTitle);
  }
  await expect(details).not.toContainText("App 5");
  await expect(details).toContainText(
    enMessages.activity.moreApps.replace("{count}", "2"),
  );
  await expect(details).toContainText(
    enMessages.activity.durationMinutes.replace("{minutes}", "7"),
  );
});

/** Chrome recorded today but never allowed to record its titles. */
const CHROME = { identifier: "com.google.chrome", name: "Google Chrome" };
const UNTITLED_CHROME_SNAPSHOT = {
  ...SNAPSHOT,
  captureDetails: true,
  detailsAccess: "ready",
  browserApps: [CHROME],
  segments: [
    {
      // The segment keeps the bundle's own casing; the consent list does not.
      appIdentifier: "com.google.Chrome",
      appName: CHROME.name,
      matterId: "matter-1",
      start: "2026-10-07T09:00:00Z",
      end: "2026-10-07T09:30:00Z",
    },
  ],
} satisfies ActivityDaySnapshot;

const RECORD_CHROME_TITLES = {
  command: "activity_set_browser_title_capture",
  args: { identifier: CHROME.identifier, name: CHROME.name, enabled: true },
};

test("an Activity block says a browser's titles are withheld and records them from now on", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: UNTITLED_CHROME_SNAPSHOT });
  // Room above the block, so reaching the action needs no scroll that would
  // carry the block away from the pointer.
  await page.setViewportSize({ height: 640, width: 1100 });
  const block = page.locator(ACTIVITY_BLOCKS).filter({ hasText: CHROME.name });
  await block.hover();
  const details = page.locator('[data-slot="popover-popup"]');
  await expect(details).toContainText(
    enMessages.activity.browserTitlesWithheld.replace(
      "{browser}",
      () => CHROME.name,
    ),
  );
  await expect(details).toContainText(
    enMessages.activity.earlierTimeStaysUntitled,
  );
  // The pointer travels from the block to the action as a hand would.
  const action = details.getByRole("button", {
    name: enMessages.activity.recordTitlesFromNow,
  });
  const box = await action.boundingBox();
  if (box === null) {
    throw new TypeError("The titles action is not laid out");
  }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
    steps: 12,
  });
  await page.mouse.down();
  await page.mouse.up();
  await expect
    .poll(async () => tauriInvocations(page))
    .toContainEqual(RECORD_CHROME_TITLES);
  // The hover stays open and the action confirms in place.
  await expect(details).toContainText(
    enMessages.activity.browserTitlesRecordedFromNow.replace(
      "{browser}",
      () => CHROME.name,
    ),
  );
  await expect(
    details.getByRole("button", {
      name: enMessages.activity.recordTitlesFromNow,
    }),
  ).toHaveCount(0);
});

test("an Activity block's titles action is reachable from the keyboard", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: UNTITLED_CHROME_SNAPSHOT });
  const block = page.locator(ACTIVITY_BLOCKS).filter({ hasText: CHROME.name });
  await block.focus();
  await page.keyboard.press("Enter");
  const action = page
    .locator('[data-slot="popover-popup"]')
    .getByRole("button", { name: enMessages.activity.recordTitlesFromNow });
  // Opening from the keyboard moves focus to the action.
  await expect(action).toBeFocused();
  await page.keyboard.press("Enter");
  expect(await tauriInvocations(page)).toContainEqual(RECORD_CHROME_TITLES);
  // Escape closes it and hands focus back to the block.
  await page.keyboard.press("Escape");
  await expect(block).toBeFocused();
});

test("a block with titles from an allowed browser offers no action", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: { ...UNTITLED_CHROME_SNAPSHOT, browserTitleApps: [CHROME] },
  });
  const block = page.locator(ACTIVITY_BLOCKS).filter({ hasText: CHROME.name });
  await expect(block).toHaveJSProperty("tagName", "ARTICLE");
  await block.hover();
  await expect(page.locator('[data-slot="tooltip-popup"]')).toBeVisible();
  await expect(
    page.getByText(enMessages.activity.earlierTimeStaysUntitled),
  ).toHaveCount(0);
});

test("a suggestion card without titles says beside its description which browser withheld them", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: UNTITLED_CHROME_SNAPSHOT });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  // The reason is in view without opening a tab; the empty tab stays disabled.
  await expect(
    card.getByRole("tab", { name: enMessages.activity.evidenceTitles }),
  ).toBeDisabled();
  const reason = card.locator("[data-activity-titles-reason]");
  await expect(reason).toBeVisible();
  await expect(reason).toContainText(
    enMessages.activity.browserTitlesWithheld.replace(
      "{browser}",
      () => CHROME.name,
    ),
  );
  await reason
    .getByRole("button", { name: enMessages.activity.recordTitlesFromNow })
    .click();
  expect(await tauriInvocations(page)).toContainEqual(RECORD_CHROME_TITLES);
});

test("the activity window says when Accessibility keeps titles out and opens its settings", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: {
      ...UNTITLED_CHROME_SNAPSHOT,
      detailsAccess: "accessibilityRequired",
    },
  });
  const strip = page.getByRole("region", {
    name: enMessages.activity.titlesNotRecorded,
  });
  await expect(strip).toContainText(
    enMessages.activity.accessibilityAccessMissing,
  );
  await strip
    .getByRole("button", {
      name: enMessages.activity.openAccessibilitySettings,
    })
    .click();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_open_accessibility_settings",
    args: {},
  });
  // Turning Chrome on would record nothing yet, so its block offers no action.
  await page.locator(ACTIVITY_BLOCKS).filter({ hasText: CHROME.name }).hover();
  await expect(page.locator('[data-slot="tooltip-popup"]')).toBeVisible();
  await expect(
    page.getByRole("button", { name: enMessages.activity.recordTitlesFromNow }),
  ).toHaveCount(0);
});

test("the Accessibility strip is absent once access is granted", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: UNTITLED_CHROME_SNAPSHOT });
  await expect(
    page.getByRole("region", { name: enMessages.activity.titlesNotRecorded }),
  ).toHaveCount(0);
});

test("the settings app list reuses local app visuals and keeps a neutral fallback", async ({
  page,
}) => {
  const iconDataUrl = ICON_DATA_URL;
  await installNativeBoundary({
    page,
    view: "settings",
    snapshot: VISUALS_SNAPSHOT,
  });
  const totals = page.getByRole("region", {
    name: enMessages.activity.captureModesTitle,
    exact: true,
  });
  const editor = totals
    .getByRole("listitem")
    .filter({ hasText: "Example Editor" });
  await expect(editor.locator("img")).toHaveAttribute("src", iconDataUrl);
  const fallback = totals.getByRole("listitem").filter({ hasText: "Preview" });
  await expect(fallback.locator("img")).toHaveCount(0);
  await expect(fallback.locator("svg").first()).toBeVisible();
  await captureMode(page, "Example Editor", "captureModeNothing").click();
  await expect(
    page.getByRole("alertdialog").getByRole("heading").locator("img"),
  ).toHaveAttribute("src", iconDataUrl);
});

for (const motion of ["no-preference", "reduce"] as const) {
  test(`welcome sample completes once with ${motion} motion`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: motion });
    await installNativeBoundary({
      page,
      snapshot: { ...SNAPSHOT, recordingStatus: "off", segments: [] },
    });
    const preview = page.locator("[data-activity-preview]");
    await expect(preview).toHaveAttribute("aria-hidden", "true");
    await expect(preview).toHaveAttribute("inert", "");
    await expect(
      preview.getByText(enMessages.activity.calendarHint, { exact: true }),
    ).toHaveCount(0);
    await expect(
      preview.getByRole("slider", {
        name: enMessages.activity.selectRange,
        includeHidden: true,
      }),
    ).toHaveCount(0);
    const matterSegments = preview.locator(
      '[data-column-id="activity"] [data-slot="day-calendar-block"]',
    );
    await expect(matterSegments).toHaveCount(previewApps.length);
    for (const segment of await matterSegments.all()) {
      await expect(
        segment.locator('[data-slot="matter-tile"] rect'),
      ).toHaveAttribute("fill", "var(--option-teal-soft)");
    }
    const proposed = preview.locator("[data-activity-preview-matter]");
    if (motion === "reduce") {
      await expect(proposed).toHaveCSS("animation-name", "none");
      await expect(
        preview.locator("[data-activity-preview-duration-before]"),
      ).toBeHidden();
    } else {
      await expect(proposed).toHaveCSS("animation-duration", "0.2s");
      await expect(proposed).toHaveCSS("animation-delay", "2.4s");
      await expect(proposed).toHaveCSS("animation-iteration-count", "1");
    }
    await expect(proposed).toHaveCSS("opacity", "1");
    await expect(
      preview.locator("[data-activity-preview-duration-after]"),
    ).toContainText("18");
    expect(
      await preview.evaluate(
        (node) =>
          node
            .getAnimations({ subtree: true })
            .filter((animation) => animation.playState === "running").length,
      ),
    ).toBe(0);
    await page
      .getByRole("button", { name: enMessages.activity.welcomeStart })
      .click();
    await expect(preview).toHaveCount(0);
  });
}

test("welcome uses native icons for sample apps without recorded activity", async ({
  page,
}) => {
  const iconDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=";
  const missing = previewApps.at(-1);
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      recordingStatus: "off",
      segments: [],
      sourceAppVisuals: previewApps
        .filter(({ appIdentifier }) => appIdentifier !== missing?.appIdentifier)
        .map(({ appIdentifier }) => ({
          key: appIdentifier,
          iconDataUrl,
          color: null,
        })),
    },
  });
  const preview = page.locator("[data-activity-preview]");
  for (const { appIdentifier, appName } of previewApps) {
    const total = preview.locator("li").filter({ hasText: appName });
    if (appIdentifier === missing?.appIdentifier) {
      await expect(total.locator("img")).toHaveCount(0);
      await expect(total.locator("svg")).toBeVisible();
    } else {
      await expect(total.locator("img")).toHaveAttribute("src", iconDataUrl);
      const timelineApp = preview
        .locator('[data-column-id="activity"] [data-slot="day-calendar-block"]')
        .filter({ hasText: appName });
      await expect(timelineApp.locator("img")).toHaveAttribute(
        "src",
        iconDataUrl,
      );
    }
  }
});

test("a suggestion card shows each app with its native icon", async ({
  page,
}) => {
  const iconDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=";
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      sourceAppVisuals: [
        { key: "com.example.editor", iconDataUrl, color: null },
      ],
    },
  });
  await page.locator(SUGGESTION_BLOCKS).first().click();
  const card = suggestionCard(page, "Example matter");
  await card
    .getByRole("tab", { name: enMessages.activity.evidenceApps })
    .click();
  const app = card.getByRole("listitem").filter({ hasText: "Example Editor" });
  await expect(app.locator("img")).toHaveAttribute("src", iconDataUrl);
});

test("a call segment reads as a call in the calendar", async ({ page }) => {
  const teamsIcon =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=";
  await installNativeBoundary({
    page,
    snapshot: {
      ...SNAPSHOT,
      sourceAppVisuals: [
        { key: "com.microsoft.teams2", iconDataUrl: teamsIcon, color: null },
      ],
      segments: [
        ...SNAPSHOT.segments,
        {
          appIdentifier: "com.microsoft.teams2",
          appName: "Microsoft Teams",
          call: true,
          start: "2026-10-07T09:30:00Z",
          end: "2026-10-07T10:00:00Z",
        },
      ],
    },
  });
  const callLabel = enMessages.activity.callIn.replace(
    "{app}",
    "Microsoft Teams",
  );
  const blocks = page.locator(ACTIVITY_BLOCKS);
  const call = blocks.filter({ hasText: callLabel });
  await expect(call).toHaveCount(1);
  await expect(call).toHaveAttribute(
    "aria-label",
    new RegExp(`^${escapePattern(callLabel)}, `, "u"),
  );
  // A call shows the app it was held in by that app's own icon; an app
  // with no icon of its own shows the generic app window.
  await expect(call.locator("img")).toHaveAttribute("src", teamsIcon);
  await expect(page.locator("svg.lucide-phone")).toHaveCount(0);
  const editor = blocks.filter({ hasText: "Example Editor" });
  await expect(editor.locator("svg.lucide-app-window").first()).toBeVisible();
});

test("call recording is on by default and changes only on explicit choice", async ({
  page,
}) => {
  await installNativeBoundary({ page, view: "settings" });
  const calls = page.getByRole("switch", {
    name: enMessages.activity.detectCalls,
  });
  await expect(calls).toBeChecked();
  await expect(
    page.getByText(enMessages.activity.detectCallsDescription),
  ).toBeVisible();
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_set_detect_calls" }),
  );
  await calls.uncheck();
  await expect(calls).not.toBeChecked();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_set_detect_calls",
    args: { enabled: false },
  });
  expect(await tauriInvocations(page)).not.toContainEqual({
    command: "activity_set_detect_calls",
    args: { enabled: true },
  });
  await calls.check();
  await expect(calls).toBeChecked();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "activity_set_detect_calls",
    args: { enabled: true },
  });
  expect(await tauriInvocations(page)).not.toContainEqual(
    expect.objectContaining({ command: "activity_set_capture_details" }),
  );
});

test("suggestions have a solid outline and the day is triaged from the keyboard", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: TRIAGE_SNAPSHOT });
  const suggestions = page.locator(SUGGESTION_BLOCKS);
  await expect(suggestions).toHaveCount(4);
  await expect(suggestions.first()).toHaveCSS("border-top-style", "solid");
  await expect(suggestions.first()).toHaveCSS("border-top-width", "1px");
  await openSuggestion(page, "Example matter");
  await pressCardShortcut(page, "Enter");
  await expect(suggestionCard(page, "Second matter")).toBeFocused();
  expect(batchRequests(await tauriInvocations(page))).toEqual([
    {
      date: "2026-10-07",
      idempotencyKey: expect.any(String),
      items: [
        {
          entry: expect.objectContaining({
            matterId: "matter-1",
            durationMinutes: 30,
            narrative: "Work on “Lease draft.docx”",
            billable: true,
          }),
          ranges: [
            { start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:30:00Z" },
          ],
        },
      ],
    },
  ]);
  await pressCardShortcut(page, "Backspace");
  await expect(suggestionCard(page, "Third matter")).toBeFocused();
  await expect(suggestions.filter({ hasText: "Second matter" })).toHaveCount(0);
  await expect(suggestions).toHaveCount(2);
  expect(batchRequests(await tauriInvocations(page))).toHaveLength(1);
  const card = suggestionCard(page, "Third matter");
  await expect(
    card.getByRole("button", { name: acceptName(enMessages) }),
  ).toContainText(/↵|Enter/u);
  await expect(
    card.getByRole("button", { name: rejectName(enMessages) }),
  ).toContainText(/⌫|Backspace/u);
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
});

for (const language of ["en", "ar"] as const) {
  const platform = language === "en" ? "mac" : "windows";
  test(`${language} on ${platform}: selecting a range in Time entries keeps the full hour across a saved entry`, async ({
    page,
  }) => {
    const messages = language === "ar" ? arMessages : enMessages;
    await page.addInitScript((userAgent) => {
      Object.defineProperty(navigator, "userAgent", { get: () => userAgent });
    }, DESKTOP_USER_AGENTS[platform]);
    await installNativeBoundary({
      page,
      language,
      snapshot: {
        ...SNAPSHOT,
        draftedEntries: [
          {
            entryId: "earlier",
            start: "2026-10-07T09:40:00Z",
            end: "2026-10-07T09:50:00Z",
          },
        ],
      },
      dayEntries: [
        {
          id: "earlier",
          matterId: "matter-2",
          matterName: "Other matter",
          matterReference: "A/1",
          narrative: "Call",
          durationMinutes: 10,
          billedMinutes: 10,
          splitFrom: null,
        },
      ],
    });
    // Activity is the record and takes no drag; entries are drawn where
    // they are kept.
    await expect(
      page.locator(
        '[data-column-id="activity"] [role="slider"][data-slot="day-calendar-surface"]',
      ),
    ).toHaveCount(0);
    const block = page.locator(ACTIVITY_BLOCKS).first();
    await block.scrollIntoViewIfNeeded();
    const box = await block.boundingBox();
    const entries = await page
      .locator('[data-column-id="entries"] [data-slot="day-calendar-surface"]')
      .boundingBox();
    if (!box || !entries) {
      throw new TypeError("The activity block and entries column need bounds");
    }
    // The suggestion covers the block's time in Time entries; the drag starts
    // in the empty time just after it and runs up across it.
    const x = entries.x + entries.width / 2;
    await page.mouse.move(x, box.y + box.height + 8);
    await page.mouse.down();
    await page.mouse.move(x, box.y + 3, { steps: 6 });
    await page.mouse.up();
    const card = suggestionCard(page, "Example matter");
    await expect(card).toBeFocused();
    const dayReads = async () =>
      (await tauriInvocations(page)).filter(
        ({ command }) => command === "time_entry_day_entries",
      ).length;
    const beforeSave = await dayReads();
    await card.getByRole("button", { name: acceptName(messages) }).click();
    await expect(page.getByRole("status")).toBeVisible();
    await expect.poll(dayReads).toBeGreaterThan(beforeSave);
    // The selected range is the entry: the whole hour the drag snapped to, not
    // only the half hour recorded inside it.
    expect(batchRequests(await tauriInvocations(page))).toEqual([
      expect.objectContaining({
        items: [
          expect.objectContaining({
            entry: expect.objectContaining({
              durationMinutes: 60,
              matterId: "matter-1",
            }),
            ranges: [
              { start: "2026-10-07T09:00:00Z", end: "2026-10-07T10:00:00Z" },
            ],
          }),
        ],
      }),
    ]);

    const surface = page.getByRole("slider", {
      name: messages.activity.selectRange,
    });
    await surface.focus();
    await surface.press("ArrowDown");
    await surface.press("Enter");
    const empty = suggestionCard(page, messages.activity.newEntry);
    await expect(empty).toBeFocused();
    await expect(empty).toContainText(messages.activity.rangeEmpty);
    await expect(
      empty.getByRole("button", { name: acceptName(messages) }),
    ).toBeDisabled();
  });
}

const DRAWN_BLOCKS = "__STELLA_TEST_DRAWN_BLOCKS__";

test("the day's blocks wait for its matters and are drawn once", async ({
  page,
}) => {
  // Every Activity block the page ever puts in the document, by its name.
  await page.addInitScript((key) => {
    const drawn: string[] = [];
    Reflect.set(window, key, drawn);
    const record = (node: Node) => {
      if (!(node instanceof Element)) {
        return;
      }
      for (const block of [node, ...node.querySelectorAll("*")]) {
        if (
          block.matches('[data-slot="day-calendar-block"]') &&
          block.closest('[data-column-id="activity"]') !== null
        ) {
          drawn.push(block.getAttribute("aria-label") ?? "");
        }
      }
    };
    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          record(node);
        }
      }
    }).observe(document, { childList: true, subtree: true });
  }, DRAWN_BLOCKS);
  await installNativeBoundary({ page, candidates: "held" });
  await expect(page.locator('[data-slot="day-calendar"]')).toBeVisible();
  const blocks = page.locator(ACTIVITY_BLOCKS);
  await expect(blocks).toHaveCount(0);

  await releaseCandidates(page);
  await expect(blocks).toHaveCount(1);
  await expect(blocks).toHaveAccessibleName(
    /^Example matter · Example Editor/u,
  );
  const drawn: unknown = await page.evaluate(
    (key): unknown => Reflect.get(window, key),
    DRAWN_BLOCKS,
  );
  expect(drawn).toEqual([expect.stringMatching(/^Example matter · /u)]);
});

/** An hour mostly spent on mail no matter claimed, ending on a matter's
 * document. */
const MINORITY_SNAPSHOT = {
  ...SNAPSHOT,
  captureDetails: true,
  detailsAccess: "ready",
  segments: [
    {
      appIdentifier: "com.example.mail",
      appName: "Example Mail",
      matterId: null,
      windowTitle: "Training invite",
      start: "2026-10-07T09:00:00Z",
      end: "2026-10-07T09:42:00Z",
    },
    {
      appIdentifier: "com.example.editor",
      appName: "Example Editor",
      matterId: "matter-1",
      windowTitle: "Lease draft.docx",
      start: "2026-10-07T09:42:00Z",
      end: "2026-10-07T10:00:00Z",
    },
  ],
} satisfies ActivityDaySnapshot;

test("a range a matter holds only a minority of starts on no matter, billable and undescribed", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: MINORITY_SNAPSHOT });
  const blocks = page.locator(ACTIVITY_BLOCKS);
  await blocks
    .first()
    .evaluate((element) => element.scrollIntoView({ block: "center" }));
  const mail = await blocks.first().boundingBox();
  const lease = await blocks.last().boundingBox();
  const entries = await page
    .locator('[data-column-id="entries"] [data-slot="day-calendar-surface"]')
    .boundingBox();
  if (!mail || !lease || !entries) {
    throw new TypeError("The activity blocks and entries column need bounds");
  }
  // Across the whole hour: 42 minutes of mail, 18 of the lease draft.
  const x = entries.x + entries.width / 2;
  await page.mouse.move(x, mail.y + 3);
  await page.mouse.down();
  await page.mouse.move(x, lease.y + lease.height - 3, { steps: 6 });
  await page.mouse.up();
  const card = suggestionCard(page, enMessages.activity.newEntry);
  await expect(card).toBeFocused();
  // No matter yet: the entry starts billable.
  await expect(
    card.getByRole("switch", { name: enMessages.activity.entryBillable }),
  ).toBeChecked();
  await expect(card.getByText(enMessages.activity.chooseMatter)).toBeVisible();
  await expect(
    card.getByText(enMessages.activity.rangeMostlyUnmatched),
  ).toBeVisible();
  await expect(
    card.getByRole("textbox", { name: enMessages.activity.entryNarrative }),
  ).toHaveValue("");
  // The evidence keeps both titles; the matter's row names it faintly.
  await expect(card.getByText("Training invite")).toBeVisible();
  await expect(
    card.locator("[data-activity-evidence-matter]", {
      hasText: "Example matter",
    }),
  ).toBeVisible();
  await expect(
    card.getByRole("button", { name: acceptName(enMessages) }),
  ).toBeDisabled();
  // The first matter chosen sets the firm's default for it, as a matter's
  // card starts: this firm bills the fourth matter's time only by choice.
  await card
    .getByRole("button", { name: enMessages.activity.chooseMatter })
    .click();
  await chooseMatter(page, /Fourth matter/u);
  const chosen = suggestionCard(page, "Fourth matter");
  await expect(
    chosen.getByRole("switch", { name: enMessages.activity.entryBillable }),
  ).not.toBeChecked();
  // Only a billable entry says what it bills.
  await expect(chosen).not.toContainText(/\bbills\b/u);
  const billable = chosen.getByRole("switch", {
    name: enMessages.activity.entryBillable,
  });
  // The empty rest of the row is not part of the switch; its label is.
  const track = await billable.boundingBox();
  expect(track).not.toBeNull();
  if (track !== null) {
    await page.mouse.click(
      track.x + track.width + 80,
      track.y + track.height / 2,
    );
  }
  await expect(billable).not.toBeChecked();
  await chosen
    .getByText(enMessages.activity.entryBillable, { exact: true })
    .click();
  await expect(billable).toBeChecked();
  await expect(chosen).toContainText(/\bbills\b/u);
  await expect(
    chosen.getByText(enMessages.activity.rangeMostlyUnmatched),
  ).toHaveCount(0);
});

test("a range a matter holds most of starts on it, described by that matter's titles only", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: {
      ...MINORITY_SNAPSHOT,
      // 42 minutes of the lease draft, then 18 of mail.
      segments: [
        {
          appIdentifier: "com.example.editor",
          appName: "Example Editor",
          matterId: "matter-1",
          windowTitle: "Lease draft.docx",
          start: "2026-10-07T09:00:00Z",
          end: "2026-10-07T09:42:00Z",
        },
        {
          appIdentifier: "com.example.mail",
          appName: "Example Mail",
          matterId: null,
          windowTitle: "Training invite",
          start: "2026-10-07T09:42:00Z",
          end: "2026-10-07T10:00:00Z",
        },
      ],
    },
  });
  const surface = page.getByRole("slider", {
    name: enMessages.activity.selectRange,
  });
  const blocks = page.locator(ACTIVITY_BLOCKS);
  await blocks
    .first()
    .evaluate((element) => element.scrollIntoView({ block: "center" }));
  const first = await blocks.first().boundingBox();
  const last = await blocks.last().boundingBox();
  const entries = await surface.boundingBox();
  if (!first || !last || !entries) {
    throw new TypeError("The activity blocks and entries column need bounds");
  }
  // The lease's suggestion covers its own time in Time entries, so the drag
  // starts in the mail's time and runs up.
  const x = entries.x + entries.width / 2;
  await page.mouse.move(x, last.y + last.height - 3);
  await page.mouse.down();
  await page.mouse.move(x, first.y + 3, { steps: 6 });
  await page.mouse.up();
  const card = suggestionCard(page, "Example matter");
  await expect(card).toBeFocused();
  await expect(
    card.getByRole("switch", { name: enMessages.activity.entryBillable }),
  ).toBeChecked();
  const narrative = card.getByRole("textbox", {
    name: enMessages.activity.entryNarrative,
  });
  await expect(narrative).toHaveValue(/Lease draft\.docx/u);
  await expect(narrative).not.toHaveValue(/Training invite/u);
});

/** Asks stella AI for a draft on an open card: nothing drafts on its own. */
const askForDraft = async (card: Locator) => {
  await card
    .getByRole("button", { name: enMessages.activity.aiDraftWrite })
    .click();
};

const draftInvocations = async (page: Page) =>
  (await tauriInvocations(page)).filter(
    ({ command }) => command === "billing_draft_create_confirmed",
  );

test("a card asks for consent once, names what a draft sends, drafts only when asked and shows the earlier entry it follows", async ({
  page,
}) => {
  await installNativeBoundary({ page, snapshot: TRIAGE_SNAPSHOT });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  // One line asks; what a draft sends is a click away.
  await expect(card.getByText(enMessages.activity.aiDraftOffer)).toBeVisible();
  await expect(card.getByText(AI_DRAFT_CONSENT_TEXT)).toBeHidden();
  await card
    .getByRole("button", { name: enMessages.activity.aiDraftWhatIsSent })
    .click();
  await expect(card.getByText(AI_DRAFT_CONSENT_TEXT)).toBeVisible();
  // Nothing is drafted before the user allows it.
  expect(await draftInvocations(page)).toEqual([]);
  await card
    .getByRole("button", { name: enMessages.activity.aiDraftAllow })
    .click();
  // Allowing drafts nothing: the card names what a draft would send, and
  // waits to be asked.
  const sends = card.locator("[data-activity-draft-sends]");
  await expect(sends).toContainText(enMessages.activity.aiDraftSends);
  await expect(sends).toContainText("Example Editor");
  await expect(sends).toContainText("Lease draft.docx");
  const narrative = card.getByRole("textbox", {
    name: enMessages.activity.entryNarrative,
  });
  await expect(narrative).not.toHaveValue(GENERATED_NARRATIVE);
  expect(await draftInvocations(page)).toEqual([]);
  await askForDraft(card);
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
  expect(await tauriInvocations(page)).toContainEqual({
    command: "billing_draft_grant_consent",
    args: {
      scopeKey: '["org_fixture","user_fixture"]',
      revision: "revision-1",
    },
  });
  const [draft] = await draftInvocations(page);
  // Only the entry's matter, date, duration, app names and, as titles are
  // recorded, the names the card shows are sent.
  expect(draft?.args).toEqual({
    request: {
      entries: [
        {
          entryId: "entry_1",
          matterId: expect.any(String),
          date: TRIAGE_SNAPSHOT.date,
          timezone: expect.any(String),
          durationMinutes: expect.any(Number),
          appNames: ["Example Editor"],
          evidence: { documentNames: [], windowTitles: ["Lease draft.docx"] },
        },
      ],
    },
  });
  await expect(card.getByText(AI_DRAFT_CONSENT_TEXT)).toHaveCount(0);
  const detail = page.locator("[data-slot=dotted-detail-card]");
  const sent = sends.getByRole("button", {
    name: enMessages.activity.aiDraftWhatIsSent,
  });
  await sent.press("Enter");
  await expect(detail).toContainText("Example Editor");
  await expect(
    detail.getByRole("listitem").filter({ hasText: "Lease draft.docx" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(detail).toBeHidden();
  await narrative.focus();
  await sent.hover();
  await expect(detail).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(detail).toBeHidden();
  await expect(narrative).toBeFocused();
  const aboutDraft = page.locator("[data-slot=ai-label-card]");
  await card.locator("[data-slot=ai-label]").hover();
  await expect(aboutDraft).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(aboutDraft).toBeHidden();
  await expect(narrative).toBeFocused();
  // The English plural for one earlier entry.
  await card.getByRole("button", { name: "Follows 1 earlier entry" }).click();
  await expect(
    detail.getByRole("listitem").filter({ hasText: EARLIER_ENTRY.narrative }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(detail).toBeHidden();
  // The next card opens on its template: consent is asked once, and a draft
  // still waits to be asked for.
  await pressCardShortcut(page, "Backspace");
  const next = suggestionCard(page, "Second matter");
  await expect(next).toBeFocused();
  await expect(
    next.getByRole("button", { name: enMessages.activity.aiDraftWrite }),
  ).toBeVisible();
  await expect(
    next.getByRole("textbox", { name: enMessages.activity.entryNarrative }),
  ).not.toHaveValue(GENERATED_NARRATIVE);
  await expect(page.getByText(AI_DRAFT_CONSENT_TEXT)).toHaveCount(0);
  expect(await draftInvocations(page)).toHaveLength(1);
});

test("the keyboard reaches the end of a long earlier entry", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: {
      ...DRAFTING,
      consent: "granted",
      earlierNarrative:
        "Reviewed the lease. ".repeat(45) + "Appendix".repeat(20),
    },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  await card
    .getByRole("button", { name: "Follows 1 earlier entry" })
    .press("Enter");
  const area = page.locator(
    "[data-slot=dotted-detail-card] [data-slot=scroll-area-viewport]",
  );
  await expect(area).toBeVisible();
  await expect(area).toHaveAttribute("tabindex", "0");
  if (!(await area.evaluate((el) => el === document.activeElement))) {
    await page.keyboard.press("Tab");
  }
  await expect(area).toBeFocused();
  expect(await area.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
    true,
  );
  await page.keyboard.press("End");
  await expect
    .poll(
      async () =>
        await area.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
        ),
    )
    .toBeLessThanOrEqual(1);
  expect(
    await area.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(card).toBeVisible();
});

test("a long card keeps its actions in view in the activity window, its details scrolling inside", async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP_WINDOW_SIZES.activity);
  // Late in the day, with a guided draft's notes and many titles: taller
  // than the window.
  const titles = Array.from(
    { length: 10 },
    (_, index) => `Lease schedule ${String(index + 1)}.docx`,
  );
  await installNativeBoundary({
    page,
    snapshot: {
      ...TRIAGE_SNAPSHOT,
      segments: titles.map((windowTitle, index) => ({
        appIdentifier: "com.example.editor",
        appName: "Example Editor",
        matterId: "matter-1",
        windowTitle,
        start: `2026-10-07T14:${String(index * 5).padStart(2, "0")}:00Z`,
        end: `2026-10-07T14:${String(index * 5 + 4).padStart(2, "0")}:00Z`,
      })),
    },
    drafting: { ...DRAFTING, mode: "guided", consent: "granted" },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  await expect(card.getByText("List each task separately.")).toBeAttached();
  const body = card.locator(
    '[data-activity-card-body] [data-slot="scroll-area-viewport"]',
  );
  // The fixture must outgrow the window, or nothing here is tested.
  await expect
    .poll(async () =>
      body.evaluate((element) => element.scrollHeight > element.clientHeight),
    )
    .toBe(true);
  const box = await card.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.y).toBeGreaterThanOrEqual(0);
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(
    DESKTOP_WINDOW_SIZES.activity.height,
  );
  for (const action of [
    card.getByRole("button", { name: acceptName(enMessages) }),
    card.getByRole("button", { name: rejectName(enMessages) }),
    card.getByRole("switch", { name: enMessages.activity.entryBillable }),
  ]) {
    await expect(action).toBeInViewport({ ratio: 1 });
  }
  await expect(card).toBeFocused();
  await pressCardShortcut(page, "Enter");
  await expect
    .poll(async () => batchRequests(await tauriInvocations(page)))
    .toHaveLength(1);
});

test("an accepted drafted entry carries the drafted description", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: { ...DRAFTING, consent: "granted" },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  await expect(
    card.getByRole("textbox", { name: enMessages.activity.entryNarrative }),
  ).toHaveValue(GENERATED_NARRATIVE);
  await pressCardShortcut(page, "Enter");
  await expect(suggestionCard(page, "Second matter")).toBeFocused();
  expect(batchRequests(await tauriInvocations(page))).toEqual([
    expect.objectContaining({
      items: [
        expect.objectContaining({
          entry: expect.objectContaining({ narrative: GENERATED_NARRATIVE }),
        }),
      ],
    }),
  ]);
});

test("text typed while a draft is written is kept over the draft", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: { ...DRAFTING, consent: "granted", held: true },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  await expect(
    card.getByText(enMessages.activity.aiDraftWriting),
  ).toBeVisible();
  const narrative = card.getByRole("textbox", {
    name: enMessages.activity.entryNarrative,
  });
  await narrative.fill("My own words");
  await releaseDraft(page);
  await expect(card.getByText(enMessages.activity.aiDraftWriting)).toHaveCount(
    0,
  );
  await expect(
    card.getByRole("button", { name: enMessages.activity.aiDraftAgain }),
  ).toBeVisible();
  await expect(narrative).toHaveValue("My own words");
  // Asking again replaces the description with a new draft.
  await card
    .getByRole("button", { name: enMessages.activity.aiDraftAgain })
    .click();
  await releaseDraft(page);
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
  expect(await draftInvocations(page)).toHaveLength(2);
});

test("a billing choice made while a draft is written is kept over the draft's", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: {
      ...DRAFTING,
      mode: "guided",
      consent: "granted",
      held: true,
      operations: [{ type: "set_billable", billable: true }],
    },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  await expect(
    card.getByText(enMessages.activity.aiDraftWriting),
  ).toBeVisible();
  const billable = card.getByRole("switch", {
    name: enMessages.activity.entryBillable,
  });
  await expect(billable).toBeChecked();
  await billable.click();
  await expect(billable).not.toBeChecked();
  await releaseDraft(page);
  await expect(
    card.getByRole("textbox", { name: enMessages.activity.entryNarrative }),
  ).toHaveValue(GENERATED_NARRATIVE);
  await expect(billable).not.toBeChecked();
});

test("Undo takes back a draft but keeps the billing choice made after it", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: {
      ...DRAFTING,
      mode: "guided",
      consent: "granted",
      operations: [{ type: "set_billable", billable: true }],
    },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  const narrative = card.getByRole("textbox", {
    name: enMessages.activity.entryNarrative,
  });
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
  const billable = card.getByRole("switch", {
    name: enMessages.activity.entryBillable,
  });
  // The member writes their own words and asks for a draft over them.
  await narrative.fill("My own words");
  await card
    .getByRole("button", { name: enMessages.activity.aiDraftAgain })
    .click();
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
  // After the draft, the member unticks Billable, then undoes the draft.
  await expect(billable).toBeChecked();
  await billable.click();
  await expect(billable).not.toBeChecked();
  await card.getByRole("button", { name: enMessages.activity.aiUndo }).click();
  await expect(narrative).toHaveValue("My own words");
  await expect(billable).not.toBeChecked();
});

test("a guided draft shows its codes and guideline notes, and the accepted entry carries its classification", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: { ...DRAFTING, mode: "guided", consent: "granted" },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  await expect(card.getByText("Task L120 · Activity A104")).toBeVisible();
  const notes = card.getByRole("region", {
    name: enMessages.activity.aiDraftFlags,
  });
  await expect(notes).toContainText("List each task separately.");
  await expect(notes).toContainText("Outside counsel guidelines.pdf, 4.2");
  await pressCardShortcut(page, "Enter");
  await expect(suggestionCard(page, "Second matter")).toBeFocused();
  expect(batchRequests(await tauriInvocations(page))).toEqual([
    expect.objectContaining({
      items: [
        expect.objectContaining({
          entry: expect.objectContaining({
            narrative: GENERATED_NARRATIVE,
            classification: {
              type: "ledes",
              taskCode: "L120",
              activityCode: "A104",
            },
          }),
        }),
      ],
    }),
  ]);
});

test("a guided split creates its parts as entries, each over its own share of the time", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: {
      ...DRAFTING,
      mode: "guided",
      consent: "granted",
      flagFix: "split",
      operations: [
        {
          type: "split",
          parts: [10, 20].map((durationMinutes, index) => ({
            durationMinutes,
            narrative: `Part ${String(index + 1)}`,
            classification: {
              type: "ledes",
              taskCode: "L120",
              activityCode: "A104",
            },
            billable: true,
          })),
        },
      ],
    },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  const proposal = card.getByRole("region", {
    name: "stella AI suggests splitting this into 2 entries",
  });
  await expect(proposal).toContainText("Part 1");
  await expect(proposal).toContainText("Part 2");
  // Nothing is created until the split is accepted.
  expect(batchRequests(await tauriInvocations(page))).toEqual([]);
  await card
    .getByRole("region", { name: enMessages.activity.aiDraftFlags })
    .getByRole("button", { name: enMessages.activity.aiFlagSplit })
    .click();
  await expect(suggestionCard(page, "Second matter")).toBeFocused();
  const [batch] = batchRequests(await tauriInvocations(page));
  expect(batch).toEqual(
    expect.objectContaining({
      items: [
        {
          entry: expect.objectContaining({
            matterId: "matter-1",
            durationMinutes: 10,
            narrative: "Part 1",
          }),
          ranges: [
            { start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:10:00Z" },
          ],
        },
        {
          entry: expect.objectContaining({
            matterId: "matter-1",
            durationMinutes: 20,
            narrative: "Part 2",
          }),
          ranges: [
            { start: "2026-10-07T09:10:00Z", end: "2026-10-07T09:30:00Z" },
          ],
        },
      ],
    }),
  );
});

/** A matter the server named from the firm's records, outside the card's
 * candidates. */
const OTHER_CLIENT_MATTER_ID = "00000000-0000-4000-8000-0000000000b2";

test("a guided move of part of the time keeps the rest on the card's matter", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: {
      ...DRAFTING,
      mode: "guided",
      consent: "granted",
      operations: [
        {
          type: "move",
          targetMatterId: OTHER_CLIENT_MATTER_ID,
          targetMatterName: "Other client matter",
          durationMinutes: 10,
          narrative: "Called about the service agreement.",
          classification: { type: "activity_group", activityGroup: "client" },
          billable: false,
        },
      ],
    },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  const proposal = card.getByRole("region", {
    name: /Other client matter/u,
  });
  await expect(proposal).toContainText("Called about the service agreement.");
  await proposal
    .getByRole("button", { name: enMessages.activity.aiStructureMoveAccept })
    .click();
  await expect(suggestionCard(page, "Second matter")).toBeFocused();
  const [batch] = batchRequests(await tauriInvocations(page));
  expect(batch).toEqual(
    expect.objectContaining({
      items: [
        {
          entry: expect.objectContaining({
            matterId: "matter-1",
            durationMinutes: 20,
            narrative: GENERATED_NARRATIVE,
            billable: true,
          }),
          ranges: [
            { start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:20:00Z" },
          ],
        },
        {
          entry: expect.objectContaining({
            matterId: OTHER_CLIENT_MATTER_ID,
            durationMinutes: 10,
            narrative: "Called about the service agreement.",
            billable: false,
            classification: {
              type: "activity_group",
              activityGroup: "client",
            },
          }),
          ranges: [
            { start: "2026-10-07T09:20:00Z", end: "2026-10-07T09:30:00Z" },
          ],
        },
      ],
    }),
  );
});

test("a split proposed for one matter is not offered once the card's matter changes", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: {
      ...DRAFTING,
      mode: "guided",
      consent: "granted",
      operations: [
        {
          type: "split",
          parts: [15, 15].map((durationMinutes) => ({
            durationMinutes,
            narrative: "Half",
            classification: {
              type: "ledes",
              taskCode: "L120",
              activityCode: "A104",
            },
            billable: true,
          })),
        },
      ],
    },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  const proposal = card.getByRole("region", {
    name: "stella AI suggests splitting this into 2 entries",
  });
  await expect(proposal).toBeVisible();
  await card.getByRole("button", { name: "Example matter" }).click();
  await chooseMatter(page, /Second matter/u);
  await expect(proposal).toHaveCount(0);
});

test("choosing another matter drops a guided draft's codes", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: { ...DRAFTING, mode: "guided", consent: "granted" },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  await expect(card.getByText("Task L120 · Activity A104")).toBeVisible();
  await card.getByRole("button", { name: "Example matter" }).click();
  await chooseMatter(page, /Second matter/u);
  await expect(page.getByText("Task L120 · Activity A104")).toHaveCount(0);
});

test("refining a draft proposes the change, accepting applies it and Undo restores the draft", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: { ...DRAFTING, consent: "granted" },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  const narrative = card.getByRole("textbox", {
    name: enMessages.activity.entryNarrative,
  });
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
  await card
    .getByRole("button", { name: enMessages.activity.aiSteerShorter })
    .click();
  await card
    .getByRole("button", { name: enMessages.activity.aiRefine, exact: true })
    .click();
  const proposal = card.getByRole("region", {
    name: enMessages.activity.aiProposal,
  });
  await expect(proposal).toBeVisible();
  // The proposal reads as a change to the draft until it is accepted.
  expect(
    (await proposal.getByRole("deletion").allTextContents()).join(""),
  ).toBe("draft and its annexes.");
  expect(
    (await proposal.getByRole("insertion").allTextContents()).join(""),
  ).toBe("draft.");
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
  const [, refined] = await draftInvocations(page);
  // The instruction goes with the entry and the server's first result, sent
  // back as it came.
  expect(refined?.args).toEqual({
    request: {
      entries: [expect.objectContaining({ entryId: "entry_1" })],
      steer: enMessages.activity.aiSteerShorter,
      previousResult: {
        mode: "plain",
        drafts: [
          {
            entryId: "entry_1",
            narrative: GENERATED_NARRATIVE,
            narrativeLanguage: "en",
            matchedEarlierEntryIds: [EARLIER_ENTRY.id],
          },
        ],
      },
    },
  });
  await proposal
    .getByRole("button", { name: enMessages.activity.aiApplyChange })
    .click();
  await expect(narrative).toHaveValue(REFINED_NARRATIVE);
  await card.getByRole("button", { name: enMessages.activity.aiUndo }).click();
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
});

test("dismissing a proposal keeps the draft, and Use original brings back the template", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: { ...DRAFTING, consent: "granted" },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  const narrative = card.getByRole("textbox", {
    name: enMessages.activity.entryNarrative,
  });
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
  await card
    .getByRole("textbox", { name: enMessages.activity.aiRefinePlaceholder })
    .fill("Mention the annex numbers");
  await card
    .getByRole("button", { name: enMessages.activity.aiRefine, exact: true })
    .click();
  await card
    .getByRole("region", { name: enMessages.activity.aiProposal })
    .getByRole("button", { name: enMessages.activity.aiDismiss })
    .click();
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
  await card
    .getByRole("button", { name: enMessages.activity.aiUseOriginal })
    .click();
  await expect(narrative).toHaveValue("Work on “Lease draft.docx”");
});

test("an instruction remembered while refining becomes the drafting preference", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: { ...DRAFTING, consent: "granted" },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  await expect(
    card.getByRole("textbox", { name: enMessages.activity.entryNarrative }),
  ).toHaveValue(GENERATED_NARRATIVE);
  await card
    .getByRole("button", { name: enMessages.activity.aiSteerShorter })
    .click();
  await card
    .getByRole("checkbox", { name: enMessages.activity.aiSteerRemember })
    .click();
  await card
    .getByRole("button", { name: enMessages.activity.aiRefine, exact: true })
    .click();
  await expect
    .poll(async () =>
      (await tauriInvocations(page)).filter(
        ({ command }) => command === "billing_draft_set_preference",
      ),
    )
    .toEqual([
      {
        command: "billing_draft_set_preference",
        args: {
          scopeKey: '["org_fixture","user_fixture"]',
          revision: "revision-1",
          preference: enMessages.activity.aiSteerShorter,
        },
      },
    ]);
});

test("Settings shows the remembered drafting preference and forgets it", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    drafting: { ...DRAFTING, consent: "granted", preference: "Shorter" },
  });
  await expect(
    page.getByText(enMessages.activity.billingDraftsPreference),
  ).toBeVisible();
  await expect(page.getByText("Shorter", { exact: true })).toBeVisible();
  await page
    .getByRole("button", {
      name: enMessages.activity.billingDraftsForgetPreference,
    })
    .click();
  await expect(
    page.getByText(enMessages.activity.billingDraftsPreference),
  ).toHaveCount(0);
  expect(await tauriInvocations(page)).toContainEqual({
    command: "billing_draft_set_preference",
    args: {
      scopeKey: '["org_fixture","user_fixture"]',
      revision: "revision-1",
      preference: null,
    },
  });
});

test("a failed draft keeps the template and offers to try again", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: { ...DRAFTING, consent: "granted", generation: "fail" },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await askForDraft(card);
  await expect(card.getByText(enMessages.activity.aiDraftFailed)).toBeVisible();
  await expect(
    card.getByRole("textbox", { name: enMessages.activity.entryNarrative }),
  ).toHaveValue("Work on “Lease draft.docx”");
  await expect(
    card.getByRole("button", { name: enMessages.activity.aiDraftRetry }),
  ).toBeVisible();
  await expect(
    card.getByRole("button", { name: acceptName(enMessages) }),
  ).toBeEnabled();
});

test("with drafting switched off for the firm, a card says so quietly and sends nothing", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: TRIAGE_SNAPSHOT,
    drafting: { ...DRAFTING, mode: "off", consent: "granted" },
  });
  await openSuggestion(page, "Example matter");
  const card = suggestionCard(page, "Example matter");
  await expect(card).toBeFocused();
  await expect(card.getByText(enMessages.activity.aiDraftOff)).toBeVisible();
  await expect(card.getByText(AI_DRAFT_CONSENT_TEXT)).toHaveCount(0);
  await expect(
    card.getByRole("button", { name: enMessages.activity.aiDraftWrite }),
  ).toHaveCount(0);
  expect(await draftInvocations(page)).toEqual([]);
});

test("Settings withdraws consent to stella AI drafts and sends nothing else", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    drafting: { ...DRAFTING, consent: "granted" },
  });
  await expect(
    page.getByText(enMessages.activity.billingDraftsGranted),
  ).toBeVisible();
  await page
    .getByRole("switch", { name: enMessages.activity.billingDraftsTitle })
    .click();
  await expect(
    page.getByText(enMessages.activity.billingDraftsRevoked),
  ).toBeVisible();
  expect(await tauriInvocations(page)).toContainEqual({
    command: "billing_draft_withdraw_consent",
    args: { scopeKey: '["org_fixture","user_fixture"]' },
  });
  expect(await draftInvocations(page)).toEqual([]);
});

test("Settings allows stella AI drafts again with the consent a card asks for", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    view: "settings",
    drafting: { ...DRAFTING, consent: "revoked" },
  });
  await expect(
    page.getByText(enMessages.activity.billingDraftsRevoked),
  ).toBeVisible();
  // What a draft sends opens from the keyboard, and Escape puts it away.
  await page
    .getByRole("button", { name: enMessages.activity.aiDraftWhatIsSent })
    .press("Enter");
  const sent = page.locator("[data-slot=dotted-detail-card]");
  await expect(sent).toContainText(
    enMessages.activity.aiDraftConsent.slice(0, 20),
  );
  await page.keyboard.press("Escape");
  await expect(sent).toBeHidden();
  await page
    .getByRole("switch", { name: enMessages.activity.billingDraftsTitle })
    .click();
  await expect(
    page.getByText(enMessages.activity.billingDraftsGranted),
  ).toBeVisible();
  await expect
    .poll(async () =>
      (await tauriInvocations(page)).map(({ command }) => command),
    )
    .toContain("billing_draft_grant_consent");
  expect(await draftInvocations(page)).toEqual([]);
});

/** A day to review: a document on a matter, then correspondence no rule
 * files yet. */
const REVIEW_SNAPSHOT = {
  ...SNAPSHOT,
  captureDetails: true,
  detailsAccess: "ready",
  segments: [
    {
      appIdentifier: "com.example.editor",
      appName: "Example Editor",
      document: "/Matters/Lease review.docx",
      matterId: "matter-1",
      start: "2026-10-07T09:00:00Z",
      end: "2026-10-07T09:30:00Z",
    },
    {
      appIdentifier: "com.example.mail",
      appName: "Example Mail",
      windowTitle: "Client correspondence",
      start: "2026-10-07T09:40:00Z",
      end: "2026-10-07T09:55:00Z",
    },
  ],
} satisfies ActivityDaySnapshot;

const review = enMessages.activity.review;

test("Review saves a row as the entry it shows, through the confirmed batch", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  const lease = page
    .getByRole("listitem")
    .filter({ hasText: "Lease review.docx" });
  await lease.getByRole("button", { name: review.makeEntry }).click();
  const editor = page.locator("[data-activity-entry-editor]");
  // Review says why the row is on its matter, as the card does.
  await expect(editor.locator("[data-activity-match-reason]")).toHaveText(
    enMessages.activity.matchReasonSession,
  );
  await expect(
    editor.getByRole("checkbox", { name: enMessages.activity.entryBillable }),
  ).toBeChecked();
  await editor.getByRole("button", { name: review.createEntry }).click();
  await expect
    .poll(async () => batchRequests(await tauriInvocations(page)))
    .toEqual([
      expect.objectContaining({
        date: REVIEW_SNAPSHOT.date,
        items: [
          {
            entry: expect.objectContaining({
              matterId: "matter-1",
              durationMinutes: 30,
              billable: true,
            }),
            // Exactly the recorded work, never the time around it.
            ranges: [
              { start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:30:00Z" },
            ],
          },
        ],
      }),
    ]);
});

test("with drafts allowed, opening a row sends nothing until Draft is pressed", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
    drafting: { ...DRAFTING, consent: "granted" },
  });
  const lease = page
    .getByRole("listitem")
    .filter({ hasText: "Lease review.docx" });
  await lease.getByRole("button", { name: review.makeEntry }).click();
  const editor = page.locator("[data-activity-entry-editor]");
  // The row names what a draft sends, and sends nothing on its own.
  await expect(editor.locator("[data-activity-draft-sends]")).toContainText(
    "Lease review.docx",
  );
  const narrative = editor.getByRole("textbox", {
    name: enMessages.activity.entryNarrative,
  });
  await expect(narrative).not.toHaveValue(GENERATED_NARRATIVE);
  expect(await draftInvocations(page)).toEqual([]);
  await askForDraft(editor);
  await expect(narrative).toHaveValue(GENERATED_NARRATIVE);
  expect(await draftInvocations(page)).toHaveLength(1);
});

test("the minutes an entry claims can be set apart from what was recorded, and taken back", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  const lease = page
    .getByRole("listitem")
    .filter({ hasText: "Lease review.docx" });
  await lease.getByRole("button", { name: review.makeEntry }).click();
  const editor = page.locator("[data-activity-entry-editor]");
  const worked = editor.getByRole("textbox", {
    name: enMessages.activity.entryWorked,
  });
  await expect(worked).toHaveValue("0:30");
  await worked.fill("45");
  await worked.blur();
  const useRecorded = editor.getByRole("button", {
    name: enMessages.activity.useRecordedMinutes,
  });
  await expect(useRecorded).toBeVisible();
  await useRecorded.click();
  await expect(worked).toHaveValue("0:30");
  await expect(useRecorded).toHaveCount(0);
  // A text that is no duration claims nothing, not the last one typed.
  await worked.fill("soon");
  await worked.blur();
  await expect(worked).toHaveAttribute("aria-invalid", "true");
  await expect(
    editor.getByRole("button", { name: review.createEntry }),
  ).toBeDisabled();
  await worked.fill("45 min");
  await worked.blur();
  await editor.getByRole("button", { name: review.createEntry }).click();
  await expect
    .poll(async () => batchRequests(await tauriInvocations(page)))
    .toEqual([
      expect.objectContaining({
        items: [
          {
            entry: expect.objectContaining({ durationMinutes: 45 }),
            // The recorded work stays the evidence.
            ranges: [
              { start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:30:00Z" },
            ],
          },
        ],
      }),
    ]);
});

test("rows picked together become one entry on one matter, holding all their time", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  const combine = page.getByRole("button", {
    name: /^Combine 2 \(45 min\) into one entry$/u,
  });
  await page
    .getByRole("checkbox", {
      name: review.selectRow.replace("{title}", "Lease review.docx"),
    })
    .click();
  // One row alone is not combined.
  await expect(combine).toHaveCount(0);
  await page
    .getByRole("checkbox", {
      name: review.selectRow.replace("{title}", "Client correspondence"),
    })
    .click();
  await combine.click();
  const editor = page.locator("[data-activity-entry-editor]");
  await expect(editor).toHaveCount(1);
  await expect(page.locator("[data-activity-combined-parts]")).toHaveText(
    "Lease review.docx and Client correspondence",
  );
  // The rows are on different matters, so the member chooses one.
  await expect(
    editor.getByRole("button", { name: review.createEntry }),
  ).toBeDisabled();
  await editor
    .getByRole("button", { name: enMessages.activity.chooseMatter })
    .click();
  await chooseMatter(page, /Example matter/u);
  // As for one row, time that started on no matter has no description yet.
  await editor
    .getByRole("textbox", { name: enMessages.activity.entryNarrative })
    .fill("Lease review and client correspondence");
  await expect(
    editor.getByRole("textbox", { name: enMessages.activity.entryWorked }),
  ).toHaveValue("0:45");
  await editor.getByRole("button", { name: review.createEntry }).click();
  await expect
    .poll(async () => batchRequests(await tauriInvocations(page)))
    .toEqual([
      expect.objectContaining({
        items: [
          {
            entry: expect.objectContaining({
              matterId: "matter-1",
              durationMinutes: 45,
            }),
            ranges: [
              { start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:30:00Z" },
              { start: "2026-10-07T09:40:00Z", end: "2026-10-07T09:55:00Z" },
            ],
          },
        ],
      }),
    ]);
  // The one entry holds both rows' time, so neither is left to review.
  await expect(editor).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: /^Select /u })).toHaveCount(
    0,
  );
});

test("opening one row closes a combined entry, and a row skipped on its own comes back unpicked", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  const pick = (title: string) =>
    page.getByRole("checkbox", {
      name: review.selectRow.replace("{title}", () => title),
    });
  await pick("Lease review.docx").click();
  await pick("Client correspondence").click();
  await page
    .getByRole("button", { name: /^Combine 2 \(45 min\) into one entry$/u })
    .click();
  const editor = page.locator("[data-activity-entry-editor]");
  const parts = page.locator("[data-activity-combined-parts]");
  await expect(parts).toHaveCount(1);
  const mail = page
    .getByRole("listitem")
    .filter({ hasText: "Client correspondence" });
  await mail.getByRole("button", { name: review.makeEntry }).click();
  // One editor at a time: the row's own, without the combined one.
  await expect(editor).toHaveCount(1);
  await expect(parts).toHaveCount(0);
  await editor
    .getByRole("button", { name: enMessages.onboarding.skip })
    .click();
  await page.getByRole("button", { name: "1 skipped" }).click();
  await page.getByRole("button", { name: review.putBack }).click();
  await expect(pick("Client correspondence")).not.toBeChecked();
  await expect(pick("Lease review.docx")).toBeChecked();
  await expect(page.getByRole("button", { name: /^Combine /u })).toHaveCount(0);
});

test("short activities picked together combine with nothing else left to review", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: {
      ...REVIEW_SNAPSHOT,
      segments: [
        {
          appIdentifier: "com.example.mail",
          appName: "Example Mail",
          windowTitle: "Inbox",
          start: "2026-10-07T09:57:00Z",
          end: "2026-10-07T09:58:30Z",
        },
        {
          appIdentifier: "com.example.editor",
          appName: "Example Editor",
          document: "/Matters/Notes.docx",
          start: "2026-10-07T10:20:00Z",
          end: "2026-10-07T10:21:30Z",
        },
      ],
    },
    windowView: "review",
  });
  await page.getByRole("button", { name: /^Short activities/u }).click();
  const picks = page.getByRole("checkbox", { name: /^Select /u });
  await expect(picks).toHaveCount(2);
  await picks.nth(0).click();
  await picks.nth(1).click();
  await page
    .getByRole("button", { name: /^Combine 2 \(3 min\) into one entry$/u })
    .click();
  await expect(page.locator("[data-activity-combined-parts]")).toHaveCount(1);
  await expect(page.locator("[data-activity-entry-editor]")).toHaveCount(1);
  await expect(page.getByText(review.noMatches)).toHaveCount(0);
});

test("a matter's billing default sets Billable, and a skipped row can be put back", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  const mail = page
    .getByRole("listitem")
    .filter({ hasText: "Client correspondence" });
  await mail.getByRole("button", { name: review.makeEntry }).click();
  const editor = page.locator("[data-activity-entry-editor]");
  const billable = editor.getByRole("checkbox", {
    name: enMessages.activity.entryBillable,
  });
  // No matter yet: the entry starts billable.
  await expect(billable).toBeChecked();
  await editor
    .getByRole("button", { name: enMessages.activity.chooseMatter })
    .click();
  await chooseMatter(page, /Fourth matter/u);
  await expect(billable).not.toBeChecked();

  await editor
    .getByRole("button", { name: enMessages.onboarding.skip })
    .click();
  await expect(mail).toHaveCount(0);
  await page.getByRole("button", { name: "1 skipped" }).click();
  await page.getByRole("button", { name: review.putBack }).click();
  await expect(
    page.getByRole("listitem").filter({ hasText: "Client correspondence" }),
  ).toHaveCount(1);
  expect(batchRequests(await tauriInvocations(page))).toEqual([]);
});

test("a skip the day file cannot keep is taken back and said", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
    skippedWrite: "fail",
  });
  const mail = page
    .getByRole("listitem")
    .filter({ hasText: "Client correspondence" });
  await mail.getByRole("button", { name: review.makeEntry }).click();
  await page
    .locator("[data-activity-entry-editor]")
    .getByRole("button", { name: enMessages.onboarding.skip })
    .click();
  await expect(page.getByRole("alert")).toHaveText(
    enMessages.activity.skipFailed,
  );
  // The row is back to review, never shown as skipped when it is not.
  await expect(mail).toHaveCount(1);
  await expect(page.getByRole("button", { name: "1 skipped" })).toHaveCount(0);
});

test("with every row skipped, the review is not caught up and its totals count what was skipped", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  const editor = page.locator("[data-activity-entry-editor]");
  const rowOf = (title: string) =>
    page.getByRole("listitem").filter({ hasText: title });
  // Rows come in day order, and skipping one opens the next.
  await rowOf("Lease review.docx")
    .getByRole("button", { name: review.makeEntry })
    .click();
  for (const title of ["Lease review.docx", "Client correspondence"]) {
    // Open: the row offers no Make time entry while its editor shows.
    await expect(
      rowOf(title).getByRole("button", { name: review.makeEntry }),
    ).toHaveCount(0);
    await editor
      .getByRole("button", { name: enMessages.onboarding.skip })
      .click();
    await expect(rowOf(title)).toHaveCount(0);
  }
  await expect(page.getByText(review.caughtUpTitle)).toHaveCount(0);
  await expect(page.getByText(review.allSkippedTitle)).toBeVisible();
  await expect(dayLeft(page)).toHaveText(
    enMessages.activity.dayLine.nothingLeft,
  );
  await expect(dayLinePart(page, "skipped")).toHaveText(
    filled(enMessages.activity.dayLine.skipped, { duration: "45 min" }),
  );
});

/** One part of the header's day line. */
const dayLinePart = (page: Page, part: string) =>
  page.locator(`[data-activity-day-line] [data-part="${part}"]`);

/** The header's large figure: what is left of the day to enter. */
const dayLeft = (page: Page) => page.locator("[data-activity-day-left]");

/** A message with its arguments in place. */
const filled = (message: string, values: Record<string, string>) => {
  let text = message;
  for (const [name, value] of Object.entries(values)) {
    text = text.replace(`{${name}}`, () => value);
  }
  return text;
};

test("the day line sets recorded time against the timesheet, and the review lists the timesheet's entries", async ({
  page,
}) => {
  const entry = {
    matterId: "matter-1",
    matterName: "Lease review",
    matterReference: "L/7",
  };
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
    dayEntries: [
      {
        ...entry,
        id: "web-1",
        narrative: "Reviewed the lease and its annexes",
        durationMinutes: 45,
        billedMinutes: 48,
        splitFrom: null,
      },
      {
        ...entry,
        id: "web-2",
        narrative: "Call with the landlord",
        durationMinutes: 12,
        billedMinutes: 0,
        splitFrom: null,
      },
    ],
  });
  const { dayLine } = enMessages.activity;
  for (const [part, duration] of [
    ["recorded", "45 min"],
    ["entered", "57 min"],
    ["billed", "48 min"],
  ] as const) {
    await expect(dayLinePart(page, part)).toHaveText(
      filled(dayLine[part], { duration }),
    );
  }
  await expect(dayLeft(page)).toHaveText(`45 min${dayLine.left}`);
  // A part with nothing in it is left out.
  for (const part of ["missing", "skipped"]) {
    await expect(dayLinePart(page, part)).toHaveCount(0);
  }
  const entries = page.getByRole("region", {
    name: enMessages.activity.timeEntries,
  });
  await expect(entries.getByRole("listitem")).toHaveCount(2);
  await expect(
    entries.getByRole("listitem").filter({ hasText: "Reviewed the lease" }),
  ).toContainText("45 min · bills 48 min");
  await expect(
    entries.getByRole("listitem").filter({ hasText: "Call with the landlord" }),
  ).toContainText("12 min · not billed");
});

test("a timesheet that cannot be read leaves the day line's entered and billed time unknown, with a way to read it again", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
    dayEntries: "unreadable",
  });
  const { dayLine } = enMessages.activity;
  for (const part of ["entered", "billed"] as const) {
    await expect(dayLinePart(page, part)).toHaveText(
      filled(dayLine[part], { duration: dayLine.unknown }),
    );
  }
  await expect(page.getByText(review.timeEntriesUnread)).toBeVisible();
  const reads = async () =>
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "time_entry_day_entries",
    ).length;
  const before = await reads();
  await page
    .locator("header")
    .getByRole("button", { name: enMessages.activity.retry })
    .click();
  await expect.poll(reads).toBe(before + 1);
});

test("a matter's seconds that claim no whole minute leave nothing to review, and the header still counts them as left", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: {
      ...REVIEW_SNAPSHOT,
      segments: [
        ...REVIEW_SNAPSHOT.segments.slice(0, 1),
        {
          appIdentifier: "com.example.editor",
          appName: "Example Editor",
          document: "/Matters/Annex.docx",
          matterId: "matter-2",
          start: "2026-10-07T09:31:00Z",
          end: "2026-10-07T09:31:10Z",
        },
      ],
    },
    windowView: "review",
  });
  const lease = page
    .getByRole("listitem")
    .filter({ hasText: "Lease review.docx" });
  await lease.getByRole("button", { name: review.makeEntry }).click();
  await page
    .locator("[data-activity-entry-editor]")
    .getByRole("button", { name: enMessages.onboarding.skip })
    .click();
  await expect(page.getByText(review.allSkippedTitle)).toBeVisible();
  // Left is recorded time no entry holds and nobody skipped, the seconds in
  // no row included.
  await expect(dayLeft(page)).toHaveText(
    `${enMessages.activity.durationUnderMinute}${enMessages.activity.dayLine.left}`,
  );
  await expect(dayLinePart(page, "skipped")).toHaveText(
    filled(enMessages.activity.dayLine.skipped, { duration: "30 min" }),
  );
});

test("with only short activities left, nothing hidden opens and no search message shows", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: {
      ...REVIEW_SNAPSHOT,
      segments: [
        ...REVIEW_SNAPSHOT.segments.slice(1),
        {
          appIdentifier: "com.example.mail",
          appName: "Example Mail",
          windowTitle: "Inbox",
          start: "2026-10-07T09:57:00Z",
          end: "2026-10-07T09:58:30Z",
        },
      ],
    },
    windowView: "review",
  });
  const mail = page
    .getByRole("listitem")
    .filter({ hasText: "Client correspondence" });
  await mail.getByRole("button", { name: review.makeEntry }).click();
  const editor = page.locator("[data-activity-entry-editor]");
  await editor
    .getByRole("button", { name: enMessages.onboarding.skip })
    .click();
  await expect(mail).toHaveCount(0);
  // The short activities stay closed: none of them opens behind the toggle.
  await expect(editor).toHaveCount(0);
  await expect(page.getByText(review.noMatches)).toHaveCount(0);
  await page.getByRole("button", { name: /^Short activities/u }).click();
  await expect(
    page.getByRole("listitem").filter({ hasText: "Inbox" }),
  ).toHaveCount(1);
});

test("adding time by hand starts clean each time", async ({ page }) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  const addManually = page.getByRole("button", { name: review.addManually });
  const narrative = page
    .locator("[data-activity-entry-editor]")
    .getByRole("textbox", { name: enMessages.activity.entryNarrative });
  await addManually.click();
  // A manual entry claims its range's length, never minutes set apart.
  await expect(
    page
      .locator("[data-activity-entry-editor]")
      .getByRole("textbox", { name: enMessages.activity.entryWorked }),
  ).toHaveCount(0);
  await narrative.fill("Call with the other side");
  await page
    .locator("[data-activity-entry-editor]")
    .getByRole("button", { name: enMessages.onboarding.skip })
    .click();
  await addManually.click();
  await expect(narrative).toHaveValue("");
});

test("Review's header opens Settings from a quiet link", async ({ page }) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  await page
    .locator("header")
    .getByRole("button", { name: enMessages.activity.settings, exact: true })
    .click();
  await expect
    .poll(async () =>
      (await tauriInvocations(page)).map(({ command }) => command),
    )
    .toContain("activity_open_settings");
});

test("with history and recording off, the day's review shows with a way to start", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: { ...REVIEW_SNAPSHOT, recordingStatus: "off" },
    windowView: "review",
  });
  await expect(
    page.getByRole("listitem").filter({ hasText: "Lease review.docx" }),
  ).toHaveCount(1);
  await page
    .locator("header")
    .getByRole("button", { name: enMessages.activity.welcomeStart })
    .click();
  await expect
    .poll(async () => await tauriInvocations(page))
    .toContainEqual({
      command: "activity_set_recording_status",
      args: { status: "recording" },
    });
});

test("Review offers a stored batch's retry and saves it under the same key", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: {
      ...REVIEW_SNAPSHOT,
      pendingBatch: PENDING_BATCH,
      deletionStatus: "pending",
    },
    windowView: "review",
  });
  await expect(page.getByRole("alert")).toContainText(
    enMessages.activity.batchUnconfirmed,
  );
  await page
    .getByRole("button", {
      name: retryTimeEntries,
      exact: true,
    })
    .click();
  await expect(page.getByRole("status")).toContainText("1 draft created");
  expect(batchRequests(await tauriInvocations(page))).toEqual([
    expect.objectContaining({
      idempotencyKey: PENDING_BATCH.idempotencyKey,
    }),
  ]);
});

test("the header says when recorded work is kept only in memory", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: { ...REVIEW_SNAPSHOT, persistence: "memoryOnly" },
    windowView: "review",
  });
  await expect(page.locator("header")).toContainText(
    `${enMessages.activity.recording} · ${enMessages.activity.memoryOnly}`,
  );
});

test("Review says why titles are not recorded, with the way to fix it", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: { ...REVIEW_SNAPSHOT, detailsAccess: "accessibilityRequired" },
    windowView: "review",
  });
  await expect(
    page.getByRole("region", { name: enMessages.activity.titlesNotRecorded }),
  ).toBeVisible();
});

test("Review's rows wait for the day's matters, so none changes under an edit", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
    candidates: "held",
  });
  const rows = page.getByRole("button", { name: review.makeEntry });
  await expect(page.locator('[aria-busy="true"]')).toBeVisible();
  await expect(rows).toHaveCount(0);
  await releaseCandidates(page);
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
  await expect(
    page.getByRole("listitem").filter({ hasText: "Lease review.docx" }),
  ).toHaveCount(1);
});

/** A day that names a matter outside the shortlist. */
const OUTSIDE_MATTER_SNAPSHOT = {
  ...REVIEW_SNAPSHOT,
  segments: [
    {
      appIdentifier: "com.example.editor",
      appName: "Example Editor",
      document: "/Matters/Side letter.docx",
      matterId: "0b9f4c7e-3d2a-4f1b-9c8e-5a6d7e8f9a0b",
      start: "2026-10-07T09:00:00Z",
      end: "2026-10-07T09:30:00Z",
    },
  ],
} satisfies ActivityDaySnapshot;

test("Review's rows wait for the matters the day names outside the shortlist", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: OUTSIDE_MATTER_SNAPSHOT,
    windowView: "review",
    resolve: "held",
  });
  // The shortlist has answered; only the matter outside it is still read.
  await readHeld(page, RELEASE_RESOLVE);
  const rows = page.getByRole("button", { name: review.makeEntry });
  await expect(page.locator('[aria-busy="true"]')).toBeVisible();
  await expect(rows).toHaveCount(0);
  await releaseHeld(page, RELEASE_RESOLVE);
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
  await expect(
    page.getByRole("listitem").filter({ hasText: "Side letter.docx" }),
  ).toContainText("Outside matter");
});

test("Review lists the day's rows when a resolve read names nothing for a matter", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: OUTSIDE_MATTER_SNAPSHOT,
    windowView: "review",
    resolve: "silent",
  });
  await expect(
    page.getByRole("listitem").filter({ hasText: "Side letter.docx" }),
  ).toHaveCount(1);
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
});

test("an entry says what its matter already has from elsewhere that day", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
    dayEntries: [
      {
        id: "web-1",
        matterId: "matter-1",
        matterName: "Lease review",
        matterReference: "L/7",
        narrative: "Reviewed the lease",
        durationMinutes: 45,
        billedMinutes: 48,
        splitFrom: null,
      },
    ],
  });
  await page
    .getByRole("listitem")
    .filter({ hasText: "Lease review.docx" })
    .getByRole("button", { name: review.makeEntry })
    .click();
  await expect(
    page
      .locator("[data-activity-entry-editor]")
      .locator("[data-activity-recorded-elsewhere]"),
  ).toContainText("45 min");
});

test("choosing the same matter again keeps Billable as the member set it, and unbilled time shows no billed amount", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  await page
    .getByRole("listitem")
    .filter({ hasText: "Lease review.docx" })
    .getByRole("button", { name: review.makeEntry })
    .click();
  const editor = page.locator("[data-activity-entry-editor]");
  const billable = editor.getByRole("checkbox", {
    name: enMessages.activity.entryBillable,
  });
  await expect(editor).toContainText("bills");
  await billable.click();
  await expect(billable).not.toBeChecked();
  await expect(editor).not.toContainText("bills");
  await editor.getByRole("button", { name: "Example matter" }).click();
  await chooseMatter(page, /Example matter/u);
  await expect(billable).not.toBeChecked();
});

test("matter rules that cannot be read are said in Review, and Remember waits for them", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
    matterLearning: "unreadable",
  });
  await expect(page.getByRole("alert")).toContainText(
    enMessages.activity.matterLearningFailed,
  );
  await page
    .getByRole("listitem")
    .filter({ hasText: "Lease review.docx" })
    .getByRole("button", { name: review.makeEntry })
    .click();
  await expect(
    page
      .locator("[data-activity-entry-editor]")
      .getByRole("checkbox", { name: review.rememberForDocument }),
  ).toHaveCount(0);
});

test("Remember files exactly the one document, not every path that starts with it", async ({
  page,
}) => {
  await installNativeBoundary({
    page,
    snapshot: REVIEW_SNAPSHOT,
    windowView: "review",
  });
  await page
    .getByRole("listitem")
    .filter({ hasText: "Lease review.docx" })
    .getByRole("button", { name: review.makeEntry })
    .click();
  const editor = page.locator("[data-activity-entry-editor]");
  await editor
    .getByRole("checkbox", { name: review.rememberForDocument })
    .click();
  await editor.getByRole("button", { name: review.createEntry }).click();
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "activity_save_matter_learning")
        .map(({ args }) => JSON.stringify(args)),
    )
    .toContainEqual(
      expect.stringMatching(
        /"field":"documentPath","id":"[^"]+","matterId":"matter-1","op":"equals","value":"\/Matters\/Lease review\.docx"/u,
      ),
    );
});

/** A day as it was lived: a terminal session with a chat inside it, then
 * two more sessions, none on a matter yet; and two entries this computer
 * made, the afternoon one first, with one from the web. */
const OUT_OF_ORDER_SNAPSHOT = {
  ...SNAPSHOT,
  captureDetails: true,
  detailsAccess: "ready",
  draftedEntries: [
    {
      start: "2026-10-07T13:00:00Z",
      end: "2026-10-07T13:40:00Z",
      entryId: "afternoon",
    },
    {
      start: "2026-10-07T07:00:00Z",
      end: "2026-10-07T07:30:00Z",
      entryId: "early",
    },
  ],
  segments: [
    ["terminal", "08:41", "08:44"],
    ["chat", "08:44", "08:52"],
    ["terminal", "08:52", "09:01"],
    ["terminal", "09:11", "10:09"],
    ["terminal", "10:46", "10:57"],
    ["notes", "11:02", "11:40"],
    ["browser", "11:41", "12:20"],
    ["mail", "12:21", "12:50"],
  ].map(([app = "", start = "", end = ""]) => ({
    appIdentifier: `com.example.${app}`,
    appName: `Example ${app.charAt(0).toUpperCase()}${app.slice(1)}`,
    matterId: null,
    start: `2026-10-07T${start}:00Z`,
    end: `2026-10-07T${end}:00Z`,
  })),
} satisfies ActivityDaySnapshot;

for (const platform of ["mac", "windows"] as const) {
  test(`on ${platform}, Review lists the day in order and scrolls below the window buttons`, async ({
    page,
  }) => {
    await page.setViewportSize(DESKTOP_WINDOW_SIZES.activity);
    await page.addInitScript((userAgent) => {
      Object.defineProperty(navigator, "userAgent", { get: () => userAgent });
    }, DESKTOP_USER_AGENTS[platform]);
    const entry = {
      matterId: "matter-1",
      matterName: "Lease review",
      matterReference: "L/7",
      narrative: "Reviewed the lease",
      durationMinutes: 30,
      billedMinutes: 30,
      splitFrom: null,
    };
    await installNativeBoundary({
      page,
      snapshot: OUT_OF_ORDER_SNAPSHOT,
      windowView: "review",
      dayEntries: [
        { ...entry, id: "afternoon", narrative: "Afternoon entry" },
        { ...entry, id: "web", narrative: "Entry from the web" },
        { ...entry, id: "early", narrative: "Early entry" },
      ],
    });
    // Earliest start first, as the calendar reads: the chat inside the
    // first terminal session follows it.
    const rows = page
      .getByRole("region", { name: review.toReview })
      .getByRole("listitem")
      .filter({ has: page.getByRole("button", { name: review.makeEntry }) });
    await expect(rows.first()).toBeVisible();
    const titles = await rows.allInnerTexts();
    const firstOf = (app: string) =>
      titles.findIndex((text) => text.includes(`Example ${app}`));
    expect(
      ["Terminal", "Chat", "Notes", "Browser", "Mail"].map(firstOf),
    ).toEqual(
      ["Terminal", "Chat", "Notes", "Browser", "Mail"]
        .map(firstOf)
        .toSorted((left, right) => left - right),
    );
    expect(firstOf("Terminal")).toBe(0);
    expect(["Chat", "Notes", "Browser", "Mail"].map(firstOf)).not.toContain(-1);
    // This computer's entries by their time, then the one from the web.
    await expect(
      page
        .getByRole("region", { name: enMessages.activity.timeEntries })
        .getByRole("listitem"),
    ).toHaveText([/Early entry/u, /Afternoon entry/u, /Entry from the web/u]);

    // The window never scrolls as a whole, so the header can never slide
    // under the macOS window buttons, scrolled to the end or not.
    const heading = page.getByRole("heading", { level: 1 });
    for (const end of [false, true]) {
      const scrolledBy = await page
        .locator("[data-slot=scroll-area-viewport]")
        .first()
        .evaluate((viewport, toEnd) => {
          viewport.scrollTop = toEnd ? viewport.scrollHeight : 0;
          return viewport.scrollTop;
        }, end);
      // The day is longer than the window, so the end is really scrolled to.
      expect(scrolledBy > 0).toBe(end);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollHeight <= window.innerHeight &&
            window.scrollY === 0,
        ),
      ).toBe(true);
      const box = await heading.boundingBox();
      // macOS draws its window buttons over the top 28 pixels.
      expect(box?.y ?? -1).toBeGreaterThanOrEqual(28);
    }
  });
}
