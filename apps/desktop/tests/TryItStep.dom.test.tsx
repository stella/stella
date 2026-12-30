import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { OnboardingSnapshot } from "../src/onboarding/onboarding-types";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { emit } = await import("@tauri-apps/api/event");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { TryItStep } = await import("../src/onboarding/TryItStep");
const { ONBOARDING_CLIPBOARD_SHORTCUT_EVENT } =
  await import("../src/onboarding/onboarding-types");
const { SetupStageProvider } = await import("../src/onboarding/SetupStage");
const { CLIPBOARD_SHORTCUT_CHANGED_EVENT } =
  await import("../src/shared/shortcut-keys");

afterEach(() => {
  document.documentElement.dir = "";
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const messages = defaultMessages.onboarding;

const TRY_IT_STEP = {
  activityAvailable: false,
  clipboardAvailable: true,
  activityPermissions: [],
  dictationAvailable: false,
  dictationPermissions: [],
  linked: true,
  mode: { type: "tour" },
  step: "tryIt",
  steps: ["welcome", "connect", "tryIt", "done"],
  trayLocation: null,
  trayMenu: [],
  menuBarIcons: {
    battery: null,
    controlCenter: null,
    search: null,
    wifi: null,
  },
  taskbarDate: null,
} satisfies OnboardingSnapshot;

const settle = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

test("a new shortcut starts the try without the previous key's hint", async () => {
  const native = {
    keys: { code: "KeyV", modifiers: ["control", "shift"] },
  };
  mockIPC(
    (command) =>
      command === "shortcut_get_snapshot"
        ? {
            defaultKeys: { code: "KeyV", modifiers: ["control", "shift"] },
            keys: native.keys,
            registration: "active",
          }
        : null,
    { shouldMockEvents: true },
  );
  const { findByText, queryByText } = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <TryItStep
        onBack={() => undefined}
        onContinue={() => undefined}
        snapshot={TRY_IT_STEP}
      />
    </DesktopIntlProvider>,
  );
  await settle();
  fireEvent.focus(window);
  await findByText(messages.tryWaiting);

  // A key that is not the shortcut's names itself.
  fireEvent.keyDown(window, { code: "KeyQ", key: "q" });
  expect(queryByText(messages.tryWaiting)).toBeNull();

  native.keys = { code: "KeyB", modifiers: ["control", "alt"] };
  await act(async () => {
    await emit(CLIPBOARD_SHORTCUT_CHANGED_EVENT);
  });
  await settle();
  fireEvent.focus(window);

  await findByText(messages.tryWaiting);
});

const mockActiveShortcut = () =>
  mockIPC(
    (command) =>
      command === "shortcut_get_snapshot"
        ? {
            defaultKeys: { code: "KeyV", modifiers: ["control", "shift"] },
            keys: { code: "KeyV", modifiers: ["control", "shift"] },
            registration: "active",
          }
        : null,
    { shouldMockEvents: true },
  );

const renderWithStage = (onContinue: () => void = () => undefined) => {
  const stage = document.createElement("div");
  document.body.append(stage);
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <SetupStageProvider value={stage}>
        <TryItStep
          onBack={() => undefined}
          onContinue={onContinue}
          snapshot={TRY_IT_STEP}
        />
      </SetupStageProvider>
    </DesktopIntlProvider>,
  );
  return { stage, view };
};

test("the shortcut opens the sample clipboard, arrows and clicks pick a clip, Enter pastes, and Escape closes without advancing", async () => {
  mockActiveShortcut();
  let continued = 0;
  const { stage, view } = renderWithStage(() => {
    continued += 1;
  });
  try {
    await settle();
    fireEvent.focus(window);
    expect(stage.querySelector("[data-sample-clipboard=open]")).toBeNull();

    // Native shortcut opens the sample clipboard and stays on the step.
    await act(async () => {
      await emit(ONBOARDING_CLIPBOARD_SHORTCUT_EVENT);
    });
    await view.findByText(messages.tryPickClip);
    const clips = [
      ...stage.querySelectorAll<HTMLElement>("[data-sample-clip-selected]"),
    ];
    expect(clips).toHaveLength(3);
    expect(clips[0]?.dataset["sampleClipSelected"]).toBe("true");
    expect(continued).toBe(0);

    // ArrowRight moves forward in LTR without showing a wrong-key hint.
    fireEvent.keyDown(window, { code: "ArrowRight", key: "ArrowRight" });
    expect(clips[1]?.dataset["sampleClipSelected"]).toBe("true");
    expect(view.getByText(messages.tryPickClip)).toBeTruthy();
    expect(
      view.getByText(
        messages.tryClipSelected
          .replace("{index}", () => "2")
          .replace("{total}", () => "3")
          .replace("{clip}", () => messages.scenes.clip),
      ),
    ).toBeTruthy();

    // Clicking a clip selects it too.
    fireEvent.click(clips[2]!);
    expect(clips[2]?.dataset["sampleClipSelected"]).toBe("true");

    // Escape closes the sample clipboard without pasting or showing an error.
    fireEvent.keyDown(window, { code: "Escape", key: "Escape" });
    expect(stage.querySelector("[data-sample-clipboard=open]")).toBeNull();
    expect(
      view.container.querySelector<HTMLElement>("[data-try-done]")?.dataset[
        "tryDone"
      ],
    ).toBe("false");

    // Reopen, pick the second clip, and press Enter to paste into the sample doc.
    await act(async () => {
      await emit(ONBOARDING_CLIPBOARD_SHORTCUT_EVENT);
    });
    fireEvent.keyDown(window, { code: "ArrowRight", key: "ArrowRight" });
    fireEvent.keyDown(window, { code: "Enter", key: "Enter" });
    expect(stage.querySelector("[data-sample-clipboard=open]")).toBeNull();
    expect(
      view.container.querySelector<HTMLElement>("[data-try-done]")?.dataset[
        "tryDone"
      ],
    ).toBe("true");
    await view.findByText(messages.tryPasted);
    expect(continued).toBe(0);

    // Continue is the explicit way on.
    fireEvent.click(view.getByRole("button", { name: messages.continue }));
    expect(continued).toBe(1);
  } finally {
    stage.remove();
  }
});

test("in RTL, ArrowLeft advances and ArrowRight goes back in the sample clipboard", async () => {
  document.documentElement.dir = "rtl";
  mockActiveShortcut();
  const { stage } = renderWithStage();
  try {
    await settle();
    fireEvent.focus(window);

    await act(async () => {
      await emit(ONBOARDING_CLIPBOARD_SHORTCUT_EVENT);
    });
    const clips = [
      ...stage.querySelectorAll<HTMLElement>("[data-sample-clip-selected]"),
    ];
    expect(clips[0]?.dataset["sampleClipSelected"]).toBe("true");

    fireEvent.keyDown(window, { code: "ArrowLeft", key: "ArrowLeft" });
    expect(clips[1]?.dataset["sampleClipSelected"]).toBe("true");

    fireEvent.keyDown(window, { code: "ArrowRight", key: "ArrowRight" });
    expect(clips[0]?.dataset["sampleClipSelected"]).toBe("true");
  } finally {
    stage.remove();
  }
});

test("keys during IME composition are left alone, and ready state is reported on mount and unmount", async () => {
  const readyCalls: boolean[] = [];
  mockIPC(
    (command, args) => {
      if (command === "shortcut_get_snapshot") {
        return {
          defaultKeys: { code: "KeyV", modifiers: ["control", "shift"] },
          keys: { code: "KeyV", modifiers: ["control", "shift"] },
          registration: "active",
        };
      }
      if (
        command === "onboarding_set_try_it_ready" &&
        args !== undefined &&
        "ready" in args &&
        typeof args["ready"] === "boolean"
      ) {
        readyCalls.push(args["ready"]);
      }
      return null;
    },
    { shouldMockEvents: true },
  );
  const { stage, view } = renderWithStage();
  try {
    await settle();
    fireEvent.focus(window);
    expect(readyCalls).toEqual([true]);

    await act(async () => {
      await emit(ONBOARDING_CLIPBOARD_SHORTCUT_EVENT);
    });
    const clips = [
      ...stage.querySelectorAll<HTMLElement>("[data-sample-clip-selected]"),
    ];
    expect(clips[0]?.dataset["sampleClipSelected"]).toBe("true");

    // IME composing Enter and ArrowRight do not move or paste.
    fireEvent.keyDown(window, {
      code: "ArrowRight",
      isComposing: true,
      key: "ArrowRight",
    });
    fireEvent.keyDown(window, {
      code: "Enter",
      isComposing: true,
      key: "Enter",
    });
    expect(stage.querySelector("[data-sample-clipboard=open]")).not.toBeNull();
    expect(clips[0]?.dataset["sampleClipSelected"]).toBe("true");

    view.unmount();
    expect(readyCalls).toEqual([true, false]);
  } finally {
    stage.remove();
  }
});

test("a refused ready call reports onboarding failure, while unmount refusal stays quiet", async () => {
  const reported: unknown[] = [];
  mockIPC(
    async (command, args) => {
      if (command === "shortcut_get_snapshot") {
        return {
          defaultKeys: { code: "KeyV", modifiers: ["control", "shift"] },
          keys: { code: "KeyV", modifiers: ["control", "shift"] },
          registration: "active",
        };
      }
      if (command === "onboarding_set_try_it_ready") {
        throw new TypeError("onboarding_set_try_it_ready not allowed");
      }
      if (command === "desktop_report_error") {
        reported.push(args);
        return null;
      }
      return null;
    },
    { shouldMockEvents: true },
  );
  const { stage, view } = renderWithStage();
  try {
    await settle();
    await settle();
    expect(reported).toHaveLength(1);

    // Unmount refusal for ready: false must not report a false failure.
    view.unmount();
    await settle();
    await settle();
    expect(reported).toHaveLength(1);
  } finally {
    stage.remove();
  }
});
