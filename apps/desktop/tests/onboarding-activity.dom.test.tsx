import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { nextMacrotask } from "@stll/concurrency/event-loop";

// The platform is read from the user agent when the modules load.
GlobalRegistrator.register({
  settings: {
    navigator: {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    },
  },
  url: "http://localhost/",
});

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { clearMocks } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { default: OnboardingApp } =
  await import("../src/onboarding/OnboardingApp");
const {
  ACTIVITY_INTRODUCTION,
  ACTIVITY_OFF,
  installNativeSide,
  nativeSide,
  sentCommands,
} = await import("./onboarding-activity-native");

// React's scheduler and the mocked IPC answers run on a macrotask; each
// test and the file let one pass while the DOM is still registered.
afterEach(async () => {
  await act(nextMacrotask);
  cleanup();
  clearMocks();
  localStorage.clear();
});

afterAll(async () => {
  await nextMacrotask();
  await GlobalRegistrator.unregister();
});

const onboarding = defaultMessages.onboarding;
const setup = defaultMessages.onboarding.activitySetup;
const activity = defaultMessages.activity;
const settings = defaultMessages.settings;

const renderSetup = async (native: ReturnType<typeof nativeSide>) => {
  installNativeSide(native);
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <OnboardingApp />
    </DesktopIntlProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return view;
};

type View = Awaited<ReturnType<typeof renderSetup>>;

const heading = async (view: View, name: string) =>
  view.findByRole("heading", { level: 1, name });

const click = async (view: View, name: string) => {
  fireEvent.click(await view.findByRole("button", { name }));
  await act(nextMacrotask);
};

const RECORDING = { ...ACTIVITY_OFF, recordingStatus: "recording" } as const;

type DetailsChoice = keyof typeof setup.details.choices;

const detailsChoice = (view: View, choice: DetailsChoice) =>
  view.getByRole("radio", {
    name: (name) => name.startsWith(setup.details.choices[choice]),
  });

const isChecked = (element: HTMLElement) =>
  element instanceof HTMLInputElement && element.checked;

const answerDetails = async (view: View, choice: DetailsChoice) => {
  fireEvent.click(detailsChoice(view, choice));
  await act(nextMacrotask);
};

const screenNames = (view: View) =>
  [...view.container.querySelectorAll("[data-slot=step]")].map(
    (step) => step.textContent,
  );

const advanced = {
  args: { from: "activity", input: "continue" },
  command: "onboarding_advance",
} as const;

test("the first screen tells what is recorded and sent, and starts nothing on its own", async () => {
  const native = nativeSide();
  const view = await renderSetup(native);

  await heading(view, onboarding.howActivity);
  const steps = [...view.container.querySelectorAll("[data-slot=step]")];
  expect(steps.map((step) => step.textContent)).toEqual([
    setup.screens.recording,
    setup.screens.details,
  ]);
  expect(steps[0]?.getAttribute("aria-current")).toBe("step");
  await view.findByText(onboarding.activityEssentials);
  // The same facts as every other surface, from their one owner, folded
  // under one line until asked for.
  const disclosure = view.getByRole("button", {
    name: onboarding.activityDisclosureTitle,
  });
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  await click(view, onboarding.activityDisclosureTitle);
  expect(disclosure.getAttribute("aria-expanded")).toBe("true");
  const aiDraftsLine = activity.disclosure.sent.aiDrafts.replace(
    "{provider}",
    () => activity.disclosure.aiDraftProvider,
  );
  const timeEntriesTrigger = await view.findByRole("button", {
    name: activity.disclosure.sent.timeEntries,
  });
  const aiDraftsTrigger = await view.findByRole("button", {
    name: aiDraftsLine,
  });
  // Complete lists stay behind DottedDetail so the disclosure stays concise.
  expect(
    view.queryByText(activity.disclosure.sent.timeEntriesDetail),
  ).toBeNull();
  fireEvent.click(timeEntriesTrigger);
  await view.findByText(activity.disclosure.sent.timeEntriesDetail);
  fireEvent.click(aiDraftsTrigger);
  await view.findByText(
    (content) =>
      content.includes(activity.disclosure.aiDraftProvider) &&
      Object.values(activity.disclosure.aiDraftInputs).every((input) =>
        content.includes(input),
      ),
  );
  await view.findByText(activity.disclosure.recorded.browserTitles);
  await view.findByText(activity.disclosure.never.webAddresses);
  view.getByRole("button", { name: activity.welcomeStart });

  await click(view, onboarding.skip);
  expect(sentCommands(native)).not.toContain("activity_set_recording_status");
  expect(sentCommands(native)).toContain("onboarding_advance");
});

test("Start recording starts it and moves on to window details", async () => {
  const native = nativeSide();
  const view = await renderSetup(native);

  await click(view, activity.welcomeStart);
  await heading(view, setup.details.title);
  expect(native.calls).toContainEqual({
    args: { status: "recording" },
    command: "activity_set_recording_status",
  });
  expect(native.activity.recordingStatus).toBe("recording");
});

test("the details screen offers both answers, neither chosen, and continues only once one is", async () => {
  const native = nativeSide({ activity: RECORDING });
  const view = await renderSetup(native);
  await click(view, onboarding.continue);
  await heading(view, setup.details.title);

  for (const choice of ["appNamesOnly", "withDetails"] as const) {
    expect(isChecked(detailsChoice(view, choice))).toBe(false);
  }
  // What each answer records, and where it stays.
  view.getByText(setup.details.body);
  view.getByText(setup.details.choiceNotes.appNamesOnly);
  view.getByText(setup.details.choiceNotes.withDetailsMac);
  expect(view.queryByText(settings.permissionAccessibility)).toBeNull();
  const next = view.getByRole("button", { name: onboarding.continue });
  // A disabled button with a reason stays focusable: `aria-disabled`.
  expect(next.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(next);
  await act(nextMacrotask);
  await heading(view, setup.details.title);
  expect(sentCommands(native)).not.toContain("activity_set_capture_details");

  await answerDetails(view, "withDetails");
  expect(native.calls).toContainEqual({
    args: { enabled: true },
    command: "activity_set_capture_details",
  });
  await waitFor(() => {
    expect(isChecked(detailsChoice(view, "withDetails"))).toBe(true);
  });
  await view.findByText(settings.permissionAccessibility);
  await view.findByText(setup.details.browsers);

  await answerDetails(view, "appNamesOnly");
  expect(native.calls).toContainEqual({
    args: { enabled: false },
    command: "activity_set_capture_details",
  });
  await waitFor(() => {
    expect(view.queryByText(settings.permissionAccessibility)).toBeNull();
  });
  // The last screen leaves the step with the tour's Continue, and setup
  // asks for no drafting consent on the way.
  expect(view.queryByRole("button", { name: onboarding.skipRest })).toBeNull();
  await click(view, onboarding.continue);
  expect(native.calls).toContainEqual(advanced);
  expect(native.activity.captureDetails).toBe(false);
  expect(sentCommands(native)).not.toContain("billing_draft_grant_consent");
});

test("where policy keeps browser titles off, the details screen says so instead of offering browsers", async () => {
  const native = nativeSide({
    activity: { ...RECORDING, browserTitlesManaged: true },
  });
  const view = await renderSetup(native);
  await click(view, onboarding.continue);
  await heading(view, setup.details.title);

  await answerDetails(view, "withDetails");
  await view.findByText(activity.browserTitlesManaged);
  expect(view.queryByText(setup.details.browsers)).toBeNull();
});

test("a choice saved before is not shown as chosen; the screen asks again", async () => {
  const native = nativeSide({
    activity: { ...RECORDING, captureDetails: true, detailsAccess: "ready" },
  });
  const view = await renderSetup(native);
  await click(view, onboarding.continue);
  await heading(view, setup.details.title);

  for (const choice of ["appNamesOnly", "withDetails"] as const) {
    expect(isChecked(detailsChoice(view, choice))).toBe(false);
  }
  expect(view.queryByText(settings.permissionAccessibility)).toBeNull();
  // Leaving without an answer keeps what was saved.
  await click(view, onboarding.back);
  await heading(view, onboarding.howActivity);
  await click(view, onboarding.skipRest);
  expect(native.calls).toContainEqual(advanced);
  expect(sentCommands(native)).not.toContain("activity_set_capture_details");
  expect(native.activity.captureDetails).toBe(true);
});

test("a refused window-title choice says so, is not shown as chosen and can be tried again", async () => {
  const native = nativeSide({ activity: RECORDING, captureRefusals: 1 });
  const view = await renderSetup(native);
  await click(view, onboarding.continue);
  await heading(view, setup.details.title);

  await answerDetails(view, "withDetails");
  await view.findByText(activity.errorUpdate);
  expect(isChecked(detailsChoice(view, "withDetails"))).toBe(false);
  expect(
    view
      .getByRole("button", { name: onboarding.continue })
      .getAttribute("aria-disabled"),
  ).toBe("true");

  await answerDetails(view, "withDetails");
  await waitFor(() => {
    expect(isChecked(detailsChoice(view, "withDetails"))).toBe(true);
  });
  expect(view.queryByText(activity.errorUpdate)).toBeNull();
  expect(native.activity.captureDetails).toBe(true);
});

test("a window-title choice that keeps failing can be skipped, and only then", async () => {
  const native = nativeSide({ activity: RECORDING, captureRefusals: 1 });
  const view = await renderSetup(native);
  await click(view, onboarding.continue);
  await heading(view, setup.details.title);
  expect(view.queryByRole("button", { name: onboarding.skip })).toBeNull();

  await answerDetails(view, "withDetails");
  await view.findByText(activity.errorUpdate);
  await click(view, onboarding.skip);
  expect(native.calls).toContainEqual(advanced);
  expect(native.activity.captureDetails).toBe(RECORDING.captureDetails);
});

test("the introduction offers to open activity once recording has started, paused or not", async () => {
  const native = nativeSide({
    activity: { ...ACTIVITY_OFF, recordingStatus: "paused" },
    onboarding: ACTIVITY_INTRODUCTION,
  });
  const view = await renderSetup(native);
  await click(view, onboarding.continue);
  await heading(view, setup.details.title);
  view.getByRole("button", { name: onboarding.openActivity });
  expect(sentCommands(native)).not.toContain("activity_set_recording_status");
});

test("where details cannot be read or policy keeps them off, the overview is the only screen", async () => {
  for (const detailsAccess of ["unavailable", "managed"] as const) {
    const native = nativeSide({ activity: { ...RECORDING, detailsAccess } });
    const view = await renderSetup(native);
    await heading(view, onboarding.howActivity);
    expect(screenNames(view)).toEqual([setup.screens.recording]);
    await click(view, onboarding.continue);
    expect(native.calls).toContainEqual(advanced);
    expect(sentCommands(native)).not.toContain("activity_set_capture_details");
    await act(nextMacrotask);
    cleanup();
  }
});

test("Skip the rest leaves the step with what was chosen", async () => {
  const native = nativeSide({ activity: RECORDING });
  const view = await renderSetup(native);
  await heading(view, onboarding.howActivity);

  await click(view, onboarding.skipRest);
  expect(sentCommands(native)).toContain("onboarding_advance");
  expect(sentCommands(native)).not.toContain("activity_set_capture_details");
});

test("a state that cannot be read says so and reads again", async () => {
  const native = nativeSide({ activityUnreadable: true });
  const view = await renderSetup(native);

  await view.findByText(onboarding.errorLoad);
  native.activityUnreadable = false;
  await click(view, onboarding.tryAgain);
  await heading(view, onboarding.howActivity);
});

test("the introduction runs the same screens and ends in Done", async () => {
  const native = nativeSide({ onboarding: ACTIVITY_INTRODUCTION });
  const view = await renderSetup(native);

  await heading(view, onboarding.howActivity);
  await view.findByText(onboarding.introduceActivityBody);
  view.getByRole("navigation", { name: onboarding.introduceActivityTitle });

  await click(view, activity.welcomeStart);
  await heading(view, setup.details.title);
  await answerDetails(view, "appNamesOnly");
  view.getByRole("button", { name: onboarding.openActivity });
  await click(view, onboarding.done);
  expect(sentCommands(native)).toContain("onboarding_dismiss");
});

test("Later on the introduction's first screen leaves recording off", async () => {
  const native = nativeSide({ onboarding: ACTIVITY_INTRODUCTION });
  const view = await renderSetup(native);

  await click(view, onboarding.later);
  expect(sentCommands(native)).toContain("onboarding_dismiss");
  expect(sentCommands(native)).not.toContain("activity_set_recording_status");
});
