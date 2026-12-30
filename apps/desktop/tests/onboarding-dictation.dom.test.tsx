import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { nextMacrotask } from "@stll/concurrency/event-loop";
import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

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
const { emit } = await import("@tauri-apps/api/event");
const { clearMocks } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { default: OnboardingApp } =
  await import("../src/onboarding/OnboardingApp");
const {
  DICTATION_OFF,
  DICTATION_STEP,
  installNativeSide,
  MICROPHONE_ALLOWED,
  nativeSide,
  sentCommands,
} = await import("./onboarding-dictation-native");

// React's scheduler and the mocked IPC answers run on a macrotask; each
// test and the file let one pass while the DOM is still registered.
afterEach(async () => {
  await act(drainReactScheduler);
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const onboarding = defaultMessages.onboarding;
const setup = defaultMessages.onboarding.dictationSetup;
const dictation = defaultMessages.dictation;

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

/** Clicks Continue until `title` heads the step. */
const continueTo = async (view: View, title: string) => {
  for (let screen = 0; screen < 3; screen += 1) {
    if (view.queryByRole("heading", { level: 1, name: title }) !== null) {
      return;
    }
    fireEvent.click(
      await view.findByRole("button", { name: onboarding.continue }),
    );
    await act(nextMacrotask);
  }
  await view.findByRole("heading", { level: 1, name: title });
};

const DICTATION_ON = { ...DICTATION_OFF, enabled: true } as const;
/** Dictation on, for an account that can use stella AI and has not picked. */
const DICTATION_WITH_CLOUD = {
  ...DICTATION_ON,
  cloudAccess: "available",
} as const;

const radio = (view: View, destination: "cloud" | "local") => {
  const found = view
    .getAllByRole("radio")
    .find((candidate) => candidate.getAttribute("value") === destination);
  if (!(found instanceof HTMLInputElement)) {
    throw new TypeError(`No ${destination} radio`);
  }
  return found;
};

const screenNames = (view: View) =>
  [...view.container.querySelectorAll("[data-slot=step]")].map(
    (step) => step.textContent,
  );

const advanced = (input: "back" | "continue") => ({
  args: { from: "dictation", input },
  command: "onboarding_advance",
});

test("the first screen names the macOS shortcut and asks for the microphone, then Accessibility", async () => {
  const { container, findByText, getByRole } = await renderSetup(nativeSide());

  await findByText(setup.microphone.body.replace("{shortcut}", "⌃⌥Space"));
  expect(getByRole("heading", { level: 1 }).textContent).toBe(
    setup.microphone.title,
  );
  await findByText(onboarding.dictationMicrophone);
  await findByText(onboarding.dictationAccessibility);
  const text = container.textContent;
  expect(text.indexOf(onboarding.dictationMicrophone)).toBeLessThan(
    text.indexOf(onboarding.dictationAccessibility),
  );
  // The screens in the footer's dots, in order, with the first one current.
  const steps = [...container.querySelectorAll("[data-slot=step]")];
  expect(steps.map((step) => step.textContent)).toEqual([
    setup.screens.microphone,
    setup.screens.transcription,
    setup.screens.cleanup,
  ]);
  expect(steps[0]?.getAttribute("aria-current")).toBe("step");
});

test("setup names the silent input and opens the microphone choice", async () => {
  const native = nativeSide({
    dictation: {
      ...DICTATION_ON,
      failure: "microphoneSilent",
      failureInputDevice: "AirPods Pro 3",
    },
    dictationNotice: {
      fix: "chooseMicrophone",
      inputDevice: "AirPods Pro 3",
      kind: "microphoneSilent",
      missing: null,
    },
    permissions: MICROPHONE_ALLOWED,
  });
  const view = await renderSetup(native);
  await view.findByText("No sound from AirPods Pro 3.");
  fireEvent.click(
    await view.findByRole("button", {
      name: dictation.notice.chooseMicrophone,
    }),
  );
  expect(view.queryByText("Listening to AirPods Pro 3.")).toBeNull();
  await waitFor(() => {
    expect(native.calls).toContainEqual({
      args: { action: "fix", kind: "microphoneSilent" },
      command: "dictation_notice_respond",
    });
  });
  expect(native.calls).toContainEqual({
    args: { kind: "microphoneSilent" },
    command: "dictation_notice_get_state",
  });
  expect(sentCommands(native)).not.toContain("permissions_open_settings");
});

test("the first screen picks the microphone and tests it with its level", async () => {
  const native = nativeSide({
    dictation: DICTATION_ON,
    permissions: MICROPHONE_ALLOWED,
  });
  const view = await renderSetup(native);

  const select = await view.findByRole("combobox", {
    name: defaultMessages.dictation.microphone.title,
  });
  expect(select.textContent).toContain(
    dictation.microphone.systemDefaultNamed.replace("{name}", "AirPods Pro 3"),
  );
  fireEvent.click(
    view.getByRole("button", { name: dictation.microphone.test }),
  );
  await waitFor(() => {
    expect(native.calls).toContainEqual({
      args: { id: null, testId: expect.any(String) },
      command: "dictation_test_microphone_start",
    });
  });
  const startCall = native.calls.find(
    ({ command }) => command === "dictation_test_microphone_start",
  );
  const testId =
    typeof startCall?.args === "object" && startCall.args !== null
      ? Reflect.get(startCall.args, "testId")
      : undefined;
  await act(async () => {
    await emit("dictation-microphone-level", {
      testId,
      device: "AirPods Pro 3",
      finished: false,
      levelDb: -20,
      peakDb: -14,
      status: "hearing",
    });
  });
  await view.findByText(dictation.microphone.hearing);
  await act(async () => {
    await emit("dictation-microphone-level", {
      testId,
      device: "AirPods Pro 3",
      finished: true,
      levelDb: -90,
      peakDb: -90,
      status: "silent",
    });
  });
  await view.findByText(
    dictation.microphone.noSound.replace("{device}", "AirPods Pro 3"),
  );
});

test("a late ended from the previous test does not stop a new microphone test in onboarding", async () => {
  const native = nativeSide({
    dictation: DICTATION_ON,
    permissions: MICROPHONE_ALLOWED,
  });
  const view = await renderSetup(native);
  const startButton = { name: dictation.microphone.test };
  const stopButton = { name: dictation.microphone.stopTest };

  fireEvent.click(await view.findByRole("button", startButton));
  await waitFor(() => {
    expect(
      native.calls.filter(
        ({ command }) => command === "dictation_test_microphone_start",
      ),
    ).toHaveLength(1);
  });
  const firstId = ((): unknown => {
    const args = native.calls.find(
      ({ command }) => command === "dictation_test_microphone_start",
    )?.args;
    return typeof args === "object" && args !== null
      ? Reflect.get(args, "testId")
      : undefined;
  })();

  fireEvent.click(view.getByRole("button", stopButton));
  fireEvent.click(await view.findByRole("button", startButton));
  await waitFor(() => {
    expect(
      native.calls.filter(
        ({ command }) => command === "dictation_test_microphone_start",
      ),
    ).toHaveLength(2);
  });

  await act(async () => {
    await emit("dictation-microphone-level", {
      testId: firstId,
      device: "AirPods Pro 3",
      finished: false,
      levelDb: -20,
      peakDb: -14,
      status: "hearing",
    });
    await emit("dictation-microphone-test-ended", firstId);
    await emit("dictation-microphone-test-ended", undefined);
  });

  expect(view.getByRole("button", stopButton)).toBeTruthy();
  expect(view.queryByText(dictation.microphone.hearing)).toBeNull();
  expect(view.queryByText(dictation.microphone.interrupted)).toBeNull();
});

test("without dictation on this computer the step offers only to skip it", async () => {
  // A whole snapshot, so only its `available` flag hides the setup.
  const { findByRole, queryByRole, queryByText } = await renderSetup(
    nativeSide({ dictation: { ...DICTATION_OFF, access: "unavailable" } }),
  );

  await findByRole("button", { name: onboarding.skip });
  expect(queryByRole("button", { name: onboarding.continue })).toBeNull();
  expect(queryByText(setup.microphone.title)).toBeNull();
});

test("Continue on the first screen turns dictation on without downloading the model", async () => {
  const native = nativeSide();
  const view = await renderSetup(native);

  await continueTo(view, setup.transcription.titleLocal);

  expect(native.calls).toContainEqual({
    args: { enabled: true },
    command: "dictation_set_enabled",
  });
  expect(sentCommands(native)).not.toContain("dictation_download_model");
});

test("without stella AI the transcription screen offers this computer alone, with the model's download and progress", async () => {
  const native = nativeSide({ dictation: DICTATION_ON });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.titleLocal);

  expect(view.getAllByRole("radio")).toHaveLength(1);
  expect(radio(view, "local").checked).toBe(true);
  // The picture beside the step names stella AI, so ask for the card's line.
  expect(view.queryByText(setup.transcription.cloudBody)).toBeNull();
  await view.findByText(setup.transcription.localBody);
  fireEvent.click(
    await view.findByRole("button", {
      name: setup.transcription.downloadModel.replace("{size}", "740"),
    }),
  );

  const progress = setup.transcription.downloading;
  await view.findByText(progress.replace("{percent}", "0"));
  native.dictation = {
    ...DICTATION_ON,
    model: { received: 370_181_584, status: "downloading", total: 740_363_168 },
  };
  await act(async () => {
    await emit("dictation-changed");
  });
  await view.findByText(progress.replace("{percent}", "50"));
});

test("a model already in place is not offered for download again", async () => {
  const native = nativeSide({
    dictation: { ...DICTATION_ON, model: { status: "ready" } },
  });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.titleLocal);

  expect(
    view.queryByRole("button", {
      name: setup.transcription.downloadModel.replace("{size}", "740"),
    }),
  ).toBeNull();
  expect(sentCommands(native)).not.toContain("dictation_download_model");
});

test("stella AI is suggested where the account can use it, and nothing is saved until Continue", async () => {
  const native = nativeSide({ dictation: DICTATION_WITH_CLOUD });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.title);

  expect(view.getAllByRole("radio")).toHaveLength(2);
  await waitFor(() => {
    expect(radio(view, "cloud").checked).toBe(true);
  });
  expect(sentCommands(native)).not.toContain("dictation_set_destination");

  fireEvent.click(view.getByRole("button", { name: onboarding.continue }));
  await view.findByRole("heading", { level: 1, name: setup.cleanup.title });
  expect(native.calls).toContainEqual({
    args: { destination: "cloud" },
    command: "dictation_set_destination",
  });
});

test("a suggestion that cannot be saved keeps the screen, says so and can be skipped", async () => {
  const native = nativeSide({ dictation: DICTATION_WITH_CLOUD });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.title);
  await waitFor(() => {
    expect(radio(view, "cloud").checked).toBe(true);
  });

  // The native side refuses stella AI although the window has not heard.
  native.dictation = DICTATION_ON;
  fireEvent.click(view.getByRole("button", { name: onboarding.continue }));

  await view.findByText(onboarding.dictationFailed);
  expect(sentCommands(native)).not.toContain("onboarding_advance");

  fireEvent.click(view.getByRole("button", { name: onboarding.skip }));
  await waitFor(() => {
    expect(native.calls).toContainEqual(advanced("continue"));
  });
});

test("a microphone test started again is not stopped by the one before", async () => {
  const started = Promise.withResolvers<null>();
  const native = nativeSide({
    dictation: DICTATION_ON,
    microphoneTestStarted: started.promise,
    permissions: MICROPHONE_ALLOWED,
  });
  const view = await renderSetup(native);
  const testCommands = () =>
    sentCommands(native).filter((command) =>
      command.startsWith("dictation_test_microphone"),
    );
  const start = { name: dictation.microphone.test };
  fireEvent.click(await view.findByRole("button", start));
  await waitFor(() => {
    expect(testCommands()).toEqual(["dictation_test_microphone_start"]);
  });
  fireEvent.click(
    view.getByRole("button", { name: dictation.microphone.stopTest }),
  );
  fireEvent.click(await view.findByRole("button", start));
  await act(nextMacrotask);

  started.resolve(null);
  await waitFor(() => {
    expect(testCommands()).toEqual([
      "dictation_test_microphone_start",
      "dictation_test_microphone_stop",
      "dictation_test_microphone_start",
    ]);
  });
});

test("leaving while the microphone test is starting still stops it", async () => {
  const started = Promise.withResolvers<null>();
  const native = nativeSide({
    dictation: DICTATION_ON,
    microphoneTestStarted: started.promise,
    permissions: MICROPHONE_ALLOWED,
  });
  const view = await renderSetup(native);
  fireEvent.click(
    await view.findByRole("button", { name: dictation.microphone.test }),
  );
  await waitFor(() => {
    expect(sentCommands(native)).toContain("dictation_test_microphone_start");
  });

  view.unmount();
  await nextMacrotask();
  expect(sentCommands(native)).not.toContain("dictation_test_microphone_stop");

  started.resolve(null);
  await waitFor(() => {
    expect(sentCommands(native).at(-1)).toBe("dictation_test_microphone_stop");
  });
});

test("a destination the user picked is shown, not the suggestion, and not saved again", async () => {
  const native = nativeSide({
    dictation: { ...DICTATION_WITH_CLOUD, destinationChosen: true },
  });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.title);

  expect(radio(view, "local").checked).toBe(true);
  fireEvent.click(view.getByRole("button", { name: onboarding.continue }));
  await view.findByRole("heading", { level: 1, name: setup.cleanup.title });
  expect(sentCommands(native)).not.toContain("dictation_set_destination");
});

test("choosing this computer over the suggestion saves it at once", async () => {
  const native = nativeSide({ dictation: DICTATION_WITH_CLOUD });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.title);
  await waitFor(() => {
    expect(radio(view, "cloud").checked).toBe(true);
  });
  // The speech model is offered only for transcription on this computer.
  const download = {
    name: setup.transcription.downloadModel.replace("{size}", "740"),
  } as const;
  expect(view.queryByRole("button", download)).toBeNull();

  const local = radio(view, "local");
  fireEvent.click(local);

  await view.findByRole("button", download);
  expect(native.calls).toContainEqual({
    args: { destination: "local" },
    command: "dictation_set_destination",
  });
  // The model appearing under the card keeps the chosen radio in place.
  expect(local.isConnected).toBe(true);
  expect(local.checked).toBe(true);
});

test("a chosen stella AI model whose provider keeps the audio warns", async () => {
  const native = nativeSide({ dictation: DICTATION_WITH_CLOUD });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.title);
  await waitFor(() => {
    expect(radio(view, "cloud").checked).toBe(true);
  });
  expect(view.queryByRole("alert")).toBeNull();

  native.dictation = {
    ...DICTATION_WITH_CLOUD,
    cloudModel: "elevenlabs-direct/scribe-v3",
    destination: "cloud",
    destinationChosen: true,
  };
  await act(async () => {
    await emit("dictation-changed");
  });

  const summary = await view.findByText(
    dictation.destination.retentionSummary.replace("{provider}", "ElevenLabs"),
  );
  const region = view.getByText(dictation.destination.outsideRegion);
  const warning = view.getByRole("alert");
  expect(region.className).toContain("text-xs");
  expect(region.className).toContain("text-muted-foreground");
  expect(region.parentElement).toBe(warning.parentElement);
  expect(region.nextElementSibling).toBe(warning);
  expect(summary).toBeTruthy();
});

test("a withdrawn model note in setup uses small muted text", async () => {
  const native = nativeSide({
    dictation: {
      ...DICTATION_WITH_CLOUD,
      cloudModel: "removed/model",
      destination: "cloud",
      destinationChosen: true,
    },
  });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.title);

  const withdrawn = await view.findByText(dictation.destination.modelWithdrawn);
  expect(withdrawn.className).toContain("text-xs");
  expect(withdrawn.className).toContain("text-muted-foreground");
});

test("stella AI turned off by the organization shows who decided and cannot be chosen", async () => {
  const native = nativeSide({
    dictation: { ...DICTATION_ON, cloudAccess: "managed" },
  });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.title);

  await view.findByText(onboarding.setByOrganization);
  // Why it is not offered stands in place of what it would do.
  expect(view.queryByText(setup.transcription.cloudBody)).toBeNull();
  expect(radio(view, "cloud").disabled).toBe(true);
  expect(radio(view, "cloud").checked).toBe(false);
  expect(radio(view, "local").checked).toBe(true);
});

test("the cleanup screen shows AI cleanup, on by default, and turns it off", async () => {
  const native = nativeSide({ dictation: DICTATION_ON });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.titleLocal);
  expect(view.queryByRole("switch")).toBeNull();
  await continueTo(view, setup.cleanup.title);

  const toggle = await view.findByRole("switch", {
    name: dictation.cleanup.title,
  });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await view.findByText(setup.cleanup.cloud);

  fireEvent.click(toggle);
  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
  expect(native.calls).toContainEqual({
    args: { enabled: false },
    command: "dictation_set_cleanup",
  });
});

test("a role that may not use AI is not asked about cleanup", async () => {
  const native = nativeSide({
    dictation: { ...DICTATION_ON, cleanupComputerMiss: "notPermitted" },
  });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.titleLocal);

  expect(view.queryByText(setup.screens.cleanup)).toBeNull();
  fireEvent.click(view.getByRole("button", { name: onboarding.continue }));
  await waitFor(() => {
    expect(native.calls).toContainEqual(advanced("continue"));
  });
});

test("past the microphone a choice is on view, and only Continue saves it: there is nothing to skip", async () => {
  const native = nativeSide({ dictation: DICTATION_ON });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.titleLocal);
  expect(view.queryByRole("button", { name: onboarding.skipRest })).toBeNull();

  await continueTo(view, setup.cleanup.title);
  expect(view.queryByRole("button", { name: onboarding.skipRest })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: onboarding.continue }));
  await waitFor(() => {
    expect(native.calls).toContainEqual(advanced("continue"));
  });
});

test("Skip on the first screen moves the tour on without turning dictation on", async () => {
  const native = nativeSide();
  const { findByRole } = await renderSetup(native);

  fireEvent.click(await findByRole("button", { name: onboarding.skip }));

  await waitFor(() => {
    expect(native.calls).toContainEqual({
      args: { from: "dictation", input: "continue" },
      command: "onboarding_advance",
    });
  });
  expect(sentCommands(native)).not.toContain("dictation_set_enabled");
});

test("Skip the rest leaves the step and keeps what was chosen", async () => {
  const native = nativeSide({ dictation: DICTATION_ON });
  const view = await renderSetup(native);

  fireEvent.click(
    await view.findByRole("button", { name: onboarding.skipRest }),
  );

  await waitFor(() => {
    expect(native.calls).toContainEqual({
      args: { from: "dictation", input: "continue" },
      command: "onboarding_advance",
    });
  });
  expect(sentCommands(native)).not.toContain("dictation_set_enabled");
});

test("Back walks the screens back, then leaves for the step before", async () => {
  const native = nativeSide({ dictation: DICTATION_ON });
  const view = await renderSetup(native);
  await continueTo(view, setup.transcription.titleLocal);

  fireEvent.click(view.getByRole("button", { name: onboarding.back }));
  await view.findByRole("heading", { level: 1, name: setup.microphone.title });
  expect(sentCommands(native)).not.toContain("onboarding_advance");

  fireEvent.click(view.getByRole("button", { name: onboarding.back }));
  await waitFor(() => {
    expect(native.calls).toContainEqual({
      args: { from: "dictation", input: "back" },
      command: "onboarding_advance",
    });
  });
});

test("a dictation state that cannot be read says so and reads again on request", async () => {
  const native = nativeSide({ dictationUnreadable: true });
  const { findByRole, findByText, queryByRole, queryByText } =
    await renderSetup(native);

  await findByText(onboarding.errorLoad);
  expect(queryByRole("button", { name: onboarding.continue })).toBeNull();

  native.dictationUnreadable = false;
  fireEvent.click(await findByRole("button", { name: onboarding.tryAgain }));

  await findByRole("button", { name: onboarding.continue });
  expect(queryByText(onboarding.errorLoad)).toBeNull();
});

test("a later read that fails keeps the screen and says so", async () => {
  const native = nativeSide();
  const { findByRole, findByText, getByRole } = await renderSetup(native);
  await findByRole("button", { name: onboarding.continue });

  native.dictationUnreadable = true;
  await act(async () => {
    await emit("dictation-changed");
  });

  await findByText(onboarding.errorLoad);
  expect(getByRole("heading", { level: 1 }).textContent).toBe(
    setup.microphone.title,
  );
  expect(getByRole("button", { name: onboarding.tryAgain })).toBeTruthy();
});

test("a dictation that typed nothing says why on the microphone screen", async () => {
  const { findByText } = await renderSetup(
    nativeSide({
      dictation: { ...DICTATION_ON, failure: "shortcutHeld" },
    }),
  );

  await findByText(dictation.failure.shortcutHeld);
});

test("a failure setup has no text for leaves the screen as it is", async () => {
  const { findByRole, queryByRole, queryByText } = await renderSetup(
    nativeSide({
      dictation: { ...DICTATION_ON, failure: "notNamedHere" },
    }),
  );

  await findByRole("heading", { level: 1, name: setup.microphone.title });
  expect(queryByRole("status")).toBeNull();
  expect(queryByText(onboarding.errorLoad)).toBeNull();
});

test("dictation that arrives after setup walks the same screens and closes once", async () => {
  const native = nativeSide({
    onboarding: {
      ...DICTATION_STEP,
      mode: { feature: "dictation", type: "introduce" },
      step: "done",
    },
  });
  const { container, findByRole, findByText, queryByRole } =
    await renderSetup(native);

  await findByRole("heading", { level: 1, name: setup.microphone.title });
  await findByText(onboarding.introduceDictationTitle);
  expect(container.querySelectorAll("[data-slot=step]")).toHaveLength(3);
  // Nothing comes before it in this window.
  expect(queryByRole("button", { name: onboarding.back })).toBeNull();
  fireEvent.click(await findByRole("button", { name: onboarding.later }));

  await waitFor(() => {
    expect(sentCommands(native)).toContain("onboarding_dismiss");
  });
  expect(sentCommands(native)).not.toContain("onboarding_advance");
  expect(sentCommands(native)).not.toContain("dictation_set_enabled");
});

test("the introduction ends in Done on the same screens, with Settings one click away", async () => {
  const native = nativeSide({
    dictation: DICTATION_ON,
    onboarding: {
      ...DICTATION_STEP,
      mode: { feature: "dictation", type: "introduce" },
      step: "done",
    },
  });
  const view = await renderSetup(native);
  await view.findByRole("heading", { level: 1, name: setup.microphone.title });
  expect(screenNames(view)).toEqual([
    setup.screens.microphone,
    setup.screens.transcription,
    setup.screens.cleanup,
  ]);
  fireEvent.click(view.getByRole("button", { name: onboarding.continue }));
  await view.findByRole("heading", {
    level: 1,
    name: setup.transcription.titleLocal,
  });
  // Leaving for Settings here would skip the screen that follows.
  expect(
    view.queryByRole("button", { name: onboarding.openSettings }),
  ).toBeNull();
  await continueTo(view, setup.cleanup.title);

  view.getByRole("button", { name: onboarding.openSettings });
  fireEvent.click(view.getByRole("button", { name: onboarding.done }));
  await waitFor(() => {
    expect(sentCommands(native)).toContain("onboarding_dismiss");
  });
  expect(sentCommands(native)).not.toContain("onboarding_advance");
});

const INPUT_FIX_CASES = [
  {
    button: dictation.notice.chooseMicrophone,
    failure: "lidClosed" as const,
    otherButton: /Sound settings/iu,
    otherDevice: "USB Mic",
    otherFailure: "nothingHeard" as const,
  },
  {
    button: /Open (?:System )?Settings/u,
    failure: "microphone" as const,
    otherButton: /Sound settings/iu,
    otherDevice: "USB Mic",
    otherFailure: "nothingHeard" as const,
  },
  {
    button: dictation.notice.chooseMicrophone,
    failure: "microphoneSilent" as const,
    otherButton: /Sound settings/iu,
    otherDevice: "USB Mic",
    otherFailure: "nothingHeard" as const,
  },
  {
    button: /Sound settings/iu,
    failure: "nothingHeard" as const,
    otherButton: dictation.notice.chooseMicrophone,
    otherDevice: "Other Mic",
    otherFailure: "lidClosed" as const,
  },
] as const;

type InputFixKind = (typeof INPUT_FIX_CASES)[number]["failure"];

const INPUT_FIX_BY_KIND = {
  lidClosed: "chooseMicrophone",
  microphone: "openSettings",
  microphoneSilent: "chooseMicrophone",
  nothingHeard: "openSound",
} as const satisfies Record<InputFixKind, string>;

const isInputFixKind = (value: unknown): value is InputFixKind =>
  value === "lidClosed" ||
  value === "microphone" ||
  value === "microphoneSilent" ||
  value === "nothingHeard";

const requestedNoticeKind = (args: unknown): InputFixKind | null => {
  if (typeof args !== "object" || args === null || !("kind" in args)) {
    return null;
  }
  return isInputFixKind(args.kind) ? args.kind : null;
};

test.each(INPUT_FIX_CASES)(
  "in onboarding, a repeated $failure failure after another notice within 30 s keeps its own button and action",
  async ({ button, failure, otherButton, otherDevice, otherFailure }) => {
    let lastNotice: {
      inputDevice: string | null;
      kind: InputFixKind;
    } = {
      inputDevice: null,
      kind: failure,
    };
    const native = nativeSide({
      dictation: { ...DICTATION_ON, failure },
      dictationNotice: (args: unknown) => {
        const kind = requestedNoticeKind(args) ?? lastNotice.kind;
        return {
          fix: INPUT_FIX_BY_KIND[kind],
          inputDevice: lastNotice.kind === kind ? lastNotice.inputDevice : null,
          kind,
          missing: null,
        };
      },
      permissions: MICROPHONE_ALLOWED,
    });
    const view = await renderSetup(native);

    await view.findByRole("button", { name: button });

    // Another notice arrives and updates the rate-limited notice panel.
    native.dictation = { ...DICTATION_ON, failure: otherFailure };
    lastNotice = {
      inputDevice: otherDevice,
      kind: otherFailure,
    };
    await act(async () => {
      await emit("dictation-changed");
    });
    await view.findByRole("button", { name: otherButton });

    // The original failure repeats within 30 s: `lastNotice` stays on
    // `otherFailure`, yet onboarding must show `failure`'s button and run
    // its action.
    native.dictation = { ...DICTATION_ON, failure };
    await act(async () => {
      await emit("dictation-changed");
    });
    const fixButton = await view.findByRole("button", { name: button });
    expect(view.queryByRole("button", { name: otherButton })).toBeNull();
    expect(view.queryByText(new RegExp(otherDevice, "u"))).toBeNull();

    fireEvent.click(fixButton);
    await waitFor(() => {
      expect(native.calls).toContainEqual({
        args: { action: "fix", kind: failure },
        command: "dictation_notice_respond",
      });
    });
    expect(
      native.calls.findLast(
        ({ command }) => command === "dictation_notice_get_state",
      ),
    ).toEqual({
      args: { kind: failure },
      command: "dictation_notice_get_state",
    });
  },
);
