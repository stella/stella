import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { ActivityScopedExclusion } from "../src/activity/activity-types";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { emit } = await import("@tauri-apps/api/event");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { ActivitySettingsPane } =
  await import("../src/activity/ActivitySettings");
const { ACTIVITY_CHANGED_EVENT } =
  await import("../src/activity/activity-types");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");

afterEach(() => {
  cleanup();
  clearMocks();
  // A withdrawal not yet confirmed is remembered there.
  localStorage.clear();
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  await GlobalRegistrator.unregister();
});

const messages = defaultMessages.activity;

const SETTINGS = {
  date: "2026-03-10",
  today: "2026-03-10",
  earliestDate: "2026-02-09",
  latestDate: "2026-03-10",
  deletionStatus: "available",
  persistence: "encrypted",
  recordingStatus: "recording",
  stoppedReason: null,
  retention: "month",
  excludedApps: [],
  scopedExclusions: [],
  otherAccountHistoryDays: 0,
  captureDetails: false,
  detectCalls: true,
  calendarSource: "off",
  appNameOnlyApps: [],
  detailsAccess: "disabled",
  browserApps: [],
  browserTitleApps: [],
  browserTitlesManaged: false,
  apps: [],
  sourceAppVisuals: [],
};

const CHROME = { identifier: "com.google.chrome", name: "Google Chrome" };

/** Renders the pane over a native side whose reads follow `native`. */
const renderPane = async (native: {
  readable: boolean;
  /** What an unreadable native side rejects with, besides an error. */
  refusal?: string;
  /** Fields of the settings snapshot besides the defaults. */
  snapshot?: Record<string, unknown>;
  draftConsent?: "granted" | "revoked";
  /** Every command the pane sends, in order. */
  calls?: { command: string; args: unknown }[];
  captureDetails?: boolean;
  detailsAccess?: "disabled" | "managed" | "ready";
  draftPolicy?: "account" | "managedOff";
  /** Answers the drafts settings read in place of the settings. */
  draftSettingsAnswer?: unknown;
  browserTitlesManaged?: boolean;
  rulePreviewDates?: string[];
  reviewRuleIds?: string[];
  apps?: { identifier: string; name: string }[];
  /** The commands the native side refuses. */
  refused?: readonly string[];
  deleteDayOutcome?: string;
  deleteOtherOutcome?: string;
  excludedApps?: unknown[];
  excludeOutcome?: string;
  /** What excluding an app is refused with. */
  excludeRefusal?: { type: string; message?: string };
  scoped?: {
    rule: ActivityScopedExclusion;
    rules: ActivityScopedExclusion[];
    writes: unknown[];
    preview: (args: unknown) => number;
  };
}) => {
  mockIPC(
    (command, args) => {
      native.calls?.push({ command, args });
      if (native.refused?.includes(command) === true) {
        throw new Error("refused");
      }
      if (native.rulePreviewDates !== undefined) {
        const matterId = "2d0b882a-911b-404b-98b2-ff61c8dcec96";
        if (command === "activity_get_matter_rules") {
          return {
            type: "stored",
            revision: 1,
            rules: [
              {
                id: "lease",
                field: "title",
                op: "contains",
                value: "Renewal notes",
                matterId,
              },
            ],
            reviewRuleIds: native.reviewRuleIds ?? [],
          };
        }
        if (command === "time_entry_resolve_rule_matters") {
          return [
            {
              type: "accessible",
              matter: { id: matterId, name: "Quayside lease renewal" },
            },
          ];
        }
        if (
          command === "activity_get_matter_rule_preview_day" &&
          args &&
          "date" in args &&
          typeof args["date"] === "string"
        ) {
          native.rulePreviewDates.push(args["date"]);
          return {
            protectedMs: 120_000,
            evidence: [
              {
                app: "Microsoft Word",
                title: "Quayside lease renewal",
                documentPath: null,
                browserHost: null,
                durationMs: 600_000,
              },
            ],
          };
        }
      }
      if (command === "activity_delete_day" && native.deleteDayOutcome) {
        return native.deleteDayOutcome;
      }
      if (
        command === "activity_delete_other_account_history" &&
        native.deleteOtherOutcome
      ) {
        return native.deleteOtherOutcome;
      }
      if (command === "activity_exclude_app") {
        if (native.excludeRefusal !== undefined) {
          // oxlint-disable-next-line typescript/only-throw-error -- a native command rejects with its serialized error
          throw native.excludeRefusal;
        }
        native.excludedApps?.push(args);
        return native.excludeOutcome ?? "deleted";
      }
      if (command === "activity_get_settings") {
        if (!native.readable) {
          if (native.refusal !== undefined) {
            // oxlint-disable-next-line typescript/only-throw-error -- a native command rejects with a plain string
            throw native.refusal;
          }
          throw new Error("activity account unavailable");
        }
        return {
          ...SETTINGS,
          ...native.snapshot,
          captureDetails: native.captureDetails ?? SETTINGS.captureDetails,
          detailsAccess: native.detailsAccess ?? SETTINGS.detailsAccess,
          apps: native.apps ?? SETTINGS.apps,
          scopedExclusions: native.scoped?.rules ?? SETTINGS.scopedExclusions,
          ...(native.browserTitlesManaged === undefined
            ? {}
            : {
                apps: [CHROME],
                browserApps: [CHROME],
                browserTitlesManaged: native.browserTitlesManaged,
              }),
        };
      }
      if (command === "activity_preview_scoped_exclusion") {
        return native.scoped?.preview(args);
      }
      if (command === "activity_set_scoped_exclusion" && native.scoped) {
        native.scoped.writes.push(args);
        native.scoped.rules =
          args !== undefined && "enabled" in args && args["enabled"] === true
            ? [native.scoped.rule]
            : [];
        void emit(ACTIVITY_CHANGED_EVENT);
      }
      // Each failed read is reported once per window, so a read left without
      // an answer here would fail whichever test happens to mount it first.
      if (command === "activity_get_matter_rules") {
        return { type: "unavailable" };
      }
      if (command === "billing_draft_get_settings") {
        if (native.draftSettingsAnswer !== undefined) {
          return native.draftSettingsAnswer;
        }
        const policy = native.draftPolicy ?? "account";
        return {
          policy,
          scopeKey: '["org_fixture","user_fixture"]',
          settings: {
            consent: native.draftConsent ?? "revoked",
            effectiveMode: policy === "managedOff" ? "off" : "plain",
            preference: null,
            revision: "revision-1",
          },
        };
      }
      if (command === "activity_set_detect_calls") {
        throw new Error("rejected");
      }
      if (
        command === "activity_set_capture_details" &&
        args !== undefined &&
        "enabled" in args &&
        typeof args["enabled"] === "boolean"
      ) {
        native.captureDetails = args["enabled"];
      }
      return null;
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <ActivitySettingsPane />
    </DesktopIntlProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return view;
};

test("editing a rule previews the selected day before a save", async () => {
  const rulePreviewDates: string[] = [];
  const { findAllByText, findByRole, findByText, queryByText } =
    await renderPane({
      readable: true,
      rulePreviewDates,
    });
  const input = await findByRole("textbox", { name: messages.matterRuleValue });
  expect(rulePreviewDates).toEqual([]);
  fireEvent.change(input, { target: { value: "Quayside" } });
  await findByText(messages.matterRulePreviewNew);
  await findByText(messages.matterRulePreviewProtected);
  expect(await findAllByText("10 min")).toHaveLength(2);
  expect(rulePreviewDates).toEqual([SETTINGS.date]);
  fireEvent.change(input, { target: { value: "Woodland" } });
  await findByText(messages.matterRulePreviewEmpty);
  expect(queryByText(messages.matterRulePreviewNew)).toBeNull();
  expect(rulePreviewDates).toEqual([SETTINGS.date]);
  expect(queryByText(messages.matterRuleReview)).toBeNull();
});

test("a rule the native side flags asks for review and keeps its value", async () => {
  const { findByRole, findByText } = await renderPane({
    readable: true,
    rulePreviewDates: [],
    reviewRuleIds: ["lease"],
  });
  await findByText(messages.matterRuleReview);
  const input = await findByRole("textbox", { name: messages.matterRuleValue });
  expect(input).toHaveProperty("value", "Renewal notes");
});

test("a read that succeeds clears the error an earlier read left", async () => {
  const native = { readable: false };
  const { findByRole, findByText, queryByText } = await renderPane(native);
  await findByText(messages.errorRead);

  native.readable = true;
  await act(async () => {
    await emit(ACTIVITY_CHANGED_EVENT);
  });

  await findByRole("switch", { name: messages.detectCalls });
  expect(queryByText(messages.errorRead)).toBeNull();
});

test("a read refused while the account opens waits without an error", async () => {
  const native = {
    readable: false,
    refusal: "local feature is not available now",
    calls: new Array<{ command: string; args: unknown }>(),
  };
  const { findByRole, queryByText } = await renderPane(native);
  await waitFor(() =>
    expect(native.calls.map(({ command }) => command)).toContain(
      "activity_get_settings",
    ),
  );
  expect(queryByText(messages.errorRead)).toBeNull();

  native.readable = true;
  await act(async () => {
    await emit(ACTIVITY_CHANGED_EVENT);
  });

  await findByRole("switch", { name: messages.detectCalls });
  expect(native.calls.map(({ command }) => command)).not.toContain(
    "desktop_report_error",
  );
});

test("a read that succeeds leaves the error of a failed change in place", async () => {
  const { findByRole, findByText } = await renderPane({ readable: true });
  fireEvent.click(await findByRole("switch", { name: messages.detectCalls }));
  await findByText(messages.errorUpdate);

  await act(async () => {
    await emit(ACTIVITY_CHANGED_EVENT);
  });

  await findByText(messages.errorUpdate);
});

test("the title setting describes what flipping it does in its current state", async () => {
  const native = { readable: true, captureDetails: false };
  const { findByRole } = await renderPane(native);
  const toggle = await findByRole("switch", {
    name: messages.captureDetails,
  });
  const description = () =>
    document.querySelector(`#${toggle.getAttribute("aria-describedby") ?? ""}`)
      ?.textContent;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(description()).toBe(messages.captureDetailsOffDescription);

  fireEvent.click(toggle);
  // The native side applies the change, then announces it.
  await waitFor(() => {
    expect(native.captureDetails).toBe(true);
  });
  await act(async () => {
    await emit(ACTIVITY_CHANGED_EVENT);
  });

  expect(
    (
      await findByRole("switch", { name: messages.captureDetails })
    ).getAttribute("aria-checked"),
  ).toBe("true");
  expect(description()).toBe(messages.captureDetailsDescription);
});

test("where policy keeps details off, the row says so and offers nothing to turn on", async () => {
  const { findAllByText, queryByRole } = await renderPane({
    readable: true,
    detailsAccess: "managed",
  });
  // The row and the per-app list both say who decided.
  expect((await findAllByText(messages.detailsManaged)).length).toBeGreaterThan(
    0,
  );
  expect(queryByRole("switch", { name: messages.captureDetails })).toBeNull();
  expect(
    document.body.textContent.includes(messages.captureModesDetailsOff),
  ).toBe(false);
});

test("where policy keeps browser titles off, the browser recording choice is disabled and the list says who decided", async () => {
  const { findByRole, findByText } = await renderPane({
    readable: true,
    captureDetails: true,
    detailsAccess: "ready",
    browserTitlesManaged: true,
  });
  const note = await findByText(messages.browserTitlesManaged);
  const group = await findByRole("group", {
    name: messages.captureModeLabel.replace("{name}", () => CHROME.name),
  });
  expect(group.getAttribute("aria-describedby")).toBe(note.id);
  const titles = [...group.querySelectorAll("button")].find(
    (button) => button.textContent === messages.captureModeBrowserTitles,
  );
  expect(titles?.disabled).toBe(true);
});

test("without the browser policy, a browser can still be chosen for tab titles and sites", async () => {
  const { findByRole, queryByText } = await renderPane({
    readable: true,
    captureDetails: true,
    detailsAccess: "ready",
    browserTitlesManaged: false,
  });
  const group = await findByRole("group", {
    name: messages.captureModeLabel.replace("{name}", () => CHROME.name),
  });
  expect(queryByText(messages.browserTitlesManaged)).toBeNull();
  const titles = [...group.querySelectorAll("button")].find(
    (button) => button.textContent === messages.captureModeBrowserTitles,
  );
  expect(titles?.disabled).toBe(false);
});

test("a password manager offers no titles and its row says why, beside an app that keeps them", async () => {
  const vault = { identifier: "1password.exe", name: "1Password" };
  const word = { identifier: "winword.exe", name: "Microsoft Word" };
  const { findByRole, findByText, getAllByText } = await renderPane({
    readable: true,
    captureDetails: true,
    detailsAccess: "ready",
    apps: [vault, word],
  });
  const note = await findByText(messages.passwordManagerNote);
  expect(getAllByText(messages.captureModePasswordManager)).toHaveLength(1);
  const titlesIn = async (name: string) => {
    const group = await findByRole("group", {
      name: messages.captureModeLabel.replace("{name}", () => name),
    });
    const titles = [...group.querySelectorAll("button")].find(
      (button) => button.textContent === messages.captureModeTitles,
    );
    return { group, titles };
  };
  const manager = await titlesIn(vault.name);
  expect(manager.group.getAttribute("aria-describedby")).toBe(note.id);
  expect(manager.titles?.disabled).toBe(true);
  const other = await titlesIn(word.name);
  expect(other.group.getAttribute("aria-describedby")).toBeNull();
  expect(other.titles?.disabled).toBe(false);
});

test("where policy turns drafts off, the drafts row says so and asks for no consent", async () => {
  const { findByText, getByRole } = await renderPane({
    readable: true,
    draftPolicy: "managedOff",
  });
  await findByText(messages.billingDraftsManaged);
  const consent = getByRole("switch", { name: messages.billingDraftsTitle });
  expect(consent.getAttribute("aria-checked")).toBe("false");
  expect(consent.getAttribute("aria-disabled")).toBe("true");
});

test("a title rule previews a count before adding or removing it", async () => {
  const app = {
    identifier: "com.microsoft.outlook",
    name: "Microsoft Outlook",
  };
  const previewed = Promise.withResolvers<null>();
  const previews: unknown[] = [];
  const savedRules: ActivityScopedExclusion[] = [];
  const writes: unknown[] = [];
  const rule = { app, keyword: "Osobní" };
  const scoped = {
    rule,
    rules: savedRules,
    writes,
    preview: (args: unknown) => {
      previews.push(args);
      previewed.resolve(null);
      return 2;
    },
  };
  const { getByRole } = await renderPane({
    apps: [app],
    captureDetails: true,
    detailsAccess: "ready",
    readable: true,
    scoped,
  });
  const rules = within(
    getByRole("region", { name: messages.scopedExclusionsTitle }),
  );
  const input = rules.getByRole("textbox", {
    name: messages.scopedExclusionKeyword,
  });
  expect(previews).toEqual([]);
  fireEvent.change(input, { target: { value: "  Osobní  " } });
  await act(async () => {
    await previewed.promise;
  });
  expect(previews).toEqual([{ ...rule, date: SETTINGS.date }]);
  expect(rules.getByRole("status").textContent).toBe(
    "Matching activity segments on March 10, 2026 (2)",
  );
  expect(scoped.rules).toEqual([]);
  const add = rules.getByRole("button", { name: messages.scopedExclusionAdd });
  await act(async () => {
    fireEvent.submit(add.closest("form") ?? add);
  });
  expect(rules.queryByText("Osobní")).not.toBeNull();
  expect(scoped.rules).toEqual([rule]);

  await act(async () => {
    fireEvent.click(
      rules.getByRole("button", { name: messages.scopedExclusionRemove }),
    );
  });
  expect(rules.queryByText("Osobní")).toBeNull();
  expect(scoped.rules).toEqual([]);
  expect(writes).toEqual([
    { ...rule, enabled: true },
    { ...rule, enabled: false },
  ]);
});

/** The settings row whose text includes `text`. */
const rowWith = async (
  findByText: (text: string) => Promise<HTMLElement>,
  text: string,
) => {
  const row = (await findByText(text)).closest<HTMLElement>(
    "[data-slot=settings-row]",
  );
  if (row === null) {
    throw new Error(`No settings row holds "${text}"`);
  }
  return row;
};

test("the first row says Activity records, with pause as its control, above the switches", async () => {
  const { findByText } = await renderPane({ readable: true });
  const row = await rowWith(findByText, messages.recording);
  expect(row.textContent).toContain(messages.encrypted);
  expect(within(row).getAllByRole("button")).toEqual([
    within(row).getByRole("button", { name: messages.pause }),
  ]);
  const rows = [
    ...(row.parentElement?.querySelectorAll("[data-slot=settings-row]") ?? []),
  ];
  expect(rows.indexOf(row)).toBe(0);
  expect(rows[1]?.textContent).toContain(messages.detectCalls);
});

test("a timed pause says when recording resumes, and Resume in the same row records again", async () => {
  const calls: { command: string; args: unknown }[] = [];
  const { findByText } = await renderPane({
    calls,
    readable: true,
    snapshot: {
      pause: { resumeAt: "2026-03-10T15:30:00Z", type: "timed" },
      recordingStatus: "paused",
    },
  });
  const row = await rowWith(findByText, messages.paused);
  // The time follows the window's language, here English's 12-hour clock.
  expect(within(row).getByRole("status").textContent).toMatch(
    new RegExp(
      messages.resumeAt.replace("{time}", "\\d{1,2}:\\d{2}\\s[AP]M"),
      "u",
    ),
  );
  // One control: Resume, never a pause menu beside it.
  expect(
    within(row)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual([messages.resume]);
  fireEvent.click(within(row).getByRole("button", { name: messages.resume }));
  expect(calls).toContainEqual({
    args: { status: "recording" },
    command: "activity_set_recording_status",
  });
});

test("history kept only in memory pauses with one plain button and resumes with one", async () => {
  const calls: { command: string; args: unknown }[] = [];
  const recording = await renderPane({
    calls,
    readable: true,
    snapshot: { persistence: "memoryOnly" },
  });
  const row = await rowWith(recording.findByText, messages.recording);
  expect(row.textContent).toContain(messages.memoryOnly);
  expect(
    within(row)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual([messages.pause]);
  fireEvent.click(within(row).getByRole("button", { name: messages.pause }));
  expect(calls).toContainEqual({
    args: { status: "paused" },
    command: "activity_set_recording_status",
  });
  recording.unmount();

  const paused = await renderPane({
    readable: true,
    snapshot: {
      pause: { resumeAt: "2026-03-10T15:30:00Z", type: "timed" },
      persistence: "memoryOnly",
      recordingStatus: "paused",
    },
  });
  const pausedRow = await rowWith(paused.findByText, messages.paused);
  expect(
    within(pausedRow)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual([messages.resume]);
});

test("while Activity cannot record, the first row says why and offers no pause", async () => {
  const { findByText } = await renderPane({
    readable: true,
    snapshot: { stoppedReason: "signedOut" },
  });
  const row = await rowWith(findByText, messages.notRecording);
  expect(row.textContent).toContain(messages.stopReason.signedOut);
  expect(within(row).queryAllByRole("button")).toEqual([]);
});

test("stella AI drafts ask in one row: one line, what is sent on request, and a switch", async () => {
  const { findByText, queryByText } = await renderPane({
    draftPolicy: "account",
    readable: true,
  });
  const row = await rowWith(findByText, messages.billingDraftsRevoked);
  expect(row.textContent).toContain(messages.billingDraftsTitle);
  expect(
    within(row).getByRole("button", { name: messages.aiDraftWhatIsSent }),
  ).toBeTruthy();
  const consent = within(row).getByRole("switch", {
    name: messages.billingDraftsTitle,
  });
  expect(consent.getAttribute("aria-checked")).toBe("false");
  // The card's own offer is not repeated under the row.
  expect(queryByText(messages.aiDraftOffer)).toBeNull();
});

test("the drafts row is there, greyed out, before its settings are read", async () => {
  const { findByRole, findByText } = await renderPane({
    draftConsent: "granted",
    draftPolicy: "account",
    draftSettingsAnswer: Promise.withResolvers<never>().promise,
    readable: true,
  });
  const consent = await findByRole("switch", {
    name: messages.billingDraftsTitle,
  });
  expect(consent.getAttribute("aria-disabled")).toBe("true");
  expect(await findByText(messages.billingDraftsTitle)).toBeTruthy();
});

test("with consent given, the drafts row switch is on", async () => {
  const { findByText } = await renderPane({
    draftConsent: "granted",
    draftPolicy: "account",
    readable: true,
  });
  const row = await rowWith(findByText, messages.billingDraftsGranted);
  const consent = within(row).getByRole("switch", {
    name: messages.billingDraftsTitle,
  });
  expect(consent.getAttribute("aria-checked")).toBe("true");
});

test("until a withdrawal is confirmed, it can be sent again and consent cannot be given over it", async () => {
  const { findByRole, findByText } = await renderPane({
    draftConsent: "granted",
    // The firm has drafts off: only withdrawing applies.
    draftPolicy: "managedOff",
    readable: true,
  });
  // The native side confirms no withdrawal here.
  fireEvent.click(
    await findByRole("switch", { name: messages.billingDraftsTitle }),
  );
  const row = await rowWith(findByText, messages.billingDraftsWithdrawPending);
  await within(row).findByRole("button", { name: messages.retry });
  const consent = within(row).getByRole("switch", {
    name: messages.billingDraftsTitle,
  });
  expect(consent.getAttribute("aria-checked")).toBe("false");
  expect(consent.getAttribute("aria-disabled")).toBe("true");
});

test("retention and every deletion sit together in the last section", async () => {
  const { findByRole, getAllByRole } = await renderPane({
    readable: true,
    snapshot: { otherAccountHistoryDays: 2 },
  });
  await findByRole("button", { name: messages.deleteDay });
  const sections = getAllByRole("region");
  const last = sections.at(-1);
  expect(last).toBeDefined();
  const history = within(last ?? document.body);
  expect(history.getByText(messages.retention)).toBeTruthy();
  for (const name of [
    messages.deleteDay,
    messages.deleteAll,
    messages.deleteOtherAccountHistory,
  ]) {
    expect(history.getByRole("button", { name })).toBeTruthy();
  }
});

test("a deletion that failed is said in its question and nowhere else", async () => {
  const { findByRole, getAllByRole, queryByRole, queryByText } =
    await renderPane({
      readable: true,
      refused: ["activity_delete_day"],
    });
  fireEvent.click(await findByRole("button", { name: messages.deleteDay }));
  const question = await findByRole("alertdialog");
  fireEvent.click(
    within(question).getByRole("button", { name: messages.deleteDay }),
  );
  const alert = await within(question).findByRole("alert");
  expect(alert.textContent).not.toBe("");
  // The page's own matter rules, not read here, are its only other alert.
  const alerts = getAllByRole("alert", { hidden: true });
  expect(
    alerts.filter(({ textContent }) => textContent === alert.textContent),
  ).toEqual([alert]);

  fireEvent.click(
    within(question).getByRole("button", { name: messages.cancel }),
  );
  await waitFor(() => expect(queryByRole("alertdialog") === null).toBe(true));
  expect(queryByText(alert.textContent) === null).toBe(true);
});

test("delete day on a newer-format day shows one plain line and keep-history exclusion stays enabled", async () => {
  const excludedApps: unknown[] = [];
  const { container, findByRole, queryByRole, queryByText } = await renderPane({
    readable: true,
    deleteDayOutcome: "newerDaysKept",
    excludedApps,
    apps: [CHROME],
  });
  expect(queryByText(messages.incompatibleActivity)).toBeNull();

  // Delete day succeeds with newerDaysKept and shows the plain muted line.
  fireEvent.click(await findByRole("button", { name: messages.deleteDay }));
  const question = await findByRole("alertdialog");
  fireEvent.click(
    within(question).getByRole("button", { name: messages.deleteDay }),
  );
  await waitFor(() => {
    const notice = container.querySelector("[data-activity-newer-part-kept]");
    expect(notice?.textContent).toBe(messages.newerPartKept);
    expect(notice?.className).not.toContain("text-destructive");
    expect(queryByRole("alertdialog")).toBeNull();
  });

  // Stop recording an app with "keep history" works from the same day.
  const group = await findByRole("group", {
    name: messages.captureModeLabel.replace("{name}", () => CHROME.name),
  });
  const nothing = [...group.querySelectorAll("button")].find(
    (button) => button.textContent === messages.captureModeNothing,
  );
  expect(nothing?.disabled).toBe(false);
  if (nothing) {
    fireEvent.click(nothing);
  }
  const excludeDialog = await findByRole("alertdialog");
  fireEvent.click(
    within(excludeDialog).getByRole("button", { name: messages.keepHistory }),
  );
  await waitFor(() => {
    expect(excludedApps).toContainEqual({ ...CHROME, history: "keep" });
    expect(queryByRole("alertdialog")).toBeNull();
  });
});

test("deletion-only settings view shows the partial deletion line for other accounts", async () => {
  const { container, findByRole, queryByRole } = await renderPane({
    readable: true,
    deleteOtherOutcome: "newerDaysKept",
    snapshot: {
      persistence: "deletionOnly",
      deletionStatus: "keyMissing",
      otherAccountHistoryDays: 2,
    },
  });
  fireEvent.click(
    await findByRole("button", { name: messages.deleteOtherAccountHistory }),
  );
  const question = await findByRole("alertdialog");
  fireEvent.click(
    within(question).getByRole("button", {
      name: messages.deleteOtherAccountHistory,
    }),
  );
  await waitFor(() => {
    const notice = container.querySelector("[data-activity-newer-part-kept]");
    expect(notice?.textContent).toBe(messages.newerPartKept);
    expect(queryByRole("alertdialog")).toBeNull();
  });
});

for (const { deletionStatus, notice } of [
  { deletionStatus: "unreadable", notice: messages.unreadableEraseNotice },
  { deletionStatus: "keyMissing", notice: messages.deletionOnly },
  { deletionStatus: "unavailable", notice: messages.errorRead },
] as const) {
  test(`deleting an app's history is blocked on ${deletionStatus} without sending a command`, async () => {
    const calls: { command: string; args: unknown }[] = [];
    const { findByRole } = await renderPane({
      readable: true,
      apps: [CHROME],
      calls,
      snapshot: { deletionStatus },
    });
    const group = await findByRole("group", {
      name: messages.captureModeLabel.replace("{name}", () => CHROME.name),
    });
    fireEvent.click(
      within(group).getByRole("button", { name: messages.captureModeNothing }),
    );
    const excludeDialog = await findByRole("alertdialog");
    fireEvent.click(
      within(excludeDialog).getByRole("button", {
        name: messages.deleteHistory,
      }),
    );
    await within(excludeDialog).findByText(notice);
    expect(calls.map(({ command }) => command)).not.toContain(
      "activity_exclude_app",
    );
  });
}

for (const { refusal, notice } of [
  {
    refusal: { type: "pendingBatch" },
    notice: messages.pendingActivityProtected,
  },
  {
    refusal: { type: "unavailable", message: "activity write failed" },
    notice: messages.errorUpdate,
  },
]) {
  test(`deleting an app's history refused with ${refusal.type} says why in its question`, async () => {
    const { findByRole } = await renderPane({
      readable: true,
      apps: [CHROME],
      excludeRefusal: refusal,
    });
    const group = await findByRole("group", {
      name: messages.captureModeLabel.replace("{name}", () => CHROME.name),
    });
    fireEvent.click(
      within(group).getByRole("button", { name: messages.captureModeNothing }),
    );
    const question = await findByRole("alertdialog");
    fireEvent.click(
      within(question).getByRole("button", { name: messages.deleteHistory }),
    );
    await within(question).findByText(notice);
  });
}

test("deleting an app's history refused as unreadable offers to erase what cannot be read", async () => {
  const calls: { command: string; args: unknown }[] = [];
  const { findByRole } = await renderPane({
    readable: true,
    apps: [CHROME],
    calls,
    excludeRefusal: { type: "unreadable" },
  });
  const group = await findByRole("group", {
    name: messages.captureModeLabel.replace("{name}", () => CHROME.name),
  });
  fireEvent.click(
    within(group).getByRole("button", { name: messages.captureModeNothing }),
  );
  fireEvent.click(await findByRole("button", { name: messages.deleteHistory }));
  const question = await findByRole("alertdialog", {
    name: messages.unreadableEraseAction,
  });
  expect(calls.map(({ command }) => command)).not.toContain(
    "activity_delete_all",
  );
  fireEvent.click(
    within(question).getByRole("button", {
      name: messages.unreadableEraseAction,
    }),
  );
  await waitFor(() =>
    expect(calls).toContainEqual({
      command: "activity_delete_all",
      args: { recovery: "discardUnreadable" },
    }),
  );
});

test("closing the erase question sends nothing and keeps the app's setting", async () => {
  const calls: { command: string; args: unknown }[] = [];
  const { findByRole, queryByRole } = await renderPane({
    readable: true,
    apps: [CHROME],
    calls,
    excludeRefusal: { type: "unreadable" },
  });
  const group = await findByRole("group", {
    name: messages.captureModeLabel.replace("{name}", () => CHROME.name),
  });
  const pressed = () =>
    within(group)
      .getAllByRole("button")
      .filter((button) => button.getAttribute("aria-pressed") === "true")
      .map((button) => button.textContent);
  const before = pressed();
  expect(before).toHaveLength(1);
  expect(before).not.toContain(messages.captureModeNothing);
  fireEvent.click(
    within(group).getByRole("button", { name: messages.captureModeNothing }),
  );
  fireEvent.click(await findByRole("button", { name: messages.deleteHistory }));
  const question = await findByRole("alertdialog", {
    name: messages.unreadableEraseAction,
  });
  const sent = calls.length;
  fireEvent.click(
    within(question).getByRole("button", { name: messages.cancel }),
  );
  await waitFor(() => expect(queryByRole("alertdialog")).toBeNull());
  expect(calls.slice(sent)).toEqual([]);
  expect(pressed()).toEqual(before);
});

for (const { outcome, notice } of [
  { outcome: "newerDaysKept", notice: messages.newerPartKept },
  { outcome: "unmergedDaysKept", notice: messages.unmergedPartKept },
]) {
  test(`deleting an app's history with ${outcome} says what brings the rest back`, async () => {
    const { container, findByRole } = await renderPane({
      readable: true,
      apps: [CHROME],
      excludeOutcome: outcome,
    });
    const group = await findByRole("group", {
      name: messages.captureModeLabel.replace("{name}", () => CHROME.name),
    });
    fireEvent.click(
      within(group).getByRole("button", { name: messages.captureModeNothing }),
    );
    fireEvent.click(
      await findByRole("button", { name: messages.deleteHistory }),
    );
    await waitFor(() =>
      expect(
        container.querySelector("[data-activity-newer-part-kept]")?.textContent,
      ).toBe(notice),
    );
  });
}
