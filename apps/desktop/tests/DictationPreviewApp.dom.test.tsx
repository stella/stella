import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { emit } = await import("@tauri-apps/api/event");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { default: DictationPreviewApp } =
  await import("../src/dictation/DictationPreviewApp");

/** One macrotask, for the mocked IPC promises and React's scheduler. */
const nextMacrotask = async () =>
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

afterEach(async () => {
  await act(drainReactScheduler);
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const CLEANING_UP = defaultMessages.transcribe.cleaned.running;
const SKIP_HINT = "Esc Skip";

const CHANGED_EVENT = "dictation-preview-changed";

type Snapshot = {
  stage: string;
  text: string;
  floating?: boolean;
  id?: number | null;
  cancel?: "hidden" | "pressAgain";
  cloudWaiting?: boolean;
  skipKey?: string;
  noSoundDevice?: string;
  awaitingSound?: boolean;
  switchFailure?: "lidClosed" | "microphone" | null;
  finishKey?: string;
};

/** The panel with the snapshot the native side answers, and a way to change
 *  what it answers. */
const openPanel = (first: Snapshot) => {
  let snapshot = first;
  mockIPC(
    (command) =>
      command === "dictation_preview_get_snapshot"
        ? {
            anchor: "top",
            cancel: "hidden",
            cloudWaiting: false,
            finishKey: null,
            floating: false,
            paused: false,
            menuOpen: false,
            switchFailure: null,
            activeChoice: null,
            icon: null,
            id: null,
            noSoundDevice: null,
            awaitingSound: false,
            skipKey: "notTaken",
            ...snapshot,
          }
        : null,
    { shouldMockEvents: true },
  );
  const { container } = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationPreviewApp />
    </DesktopIntlProvider>,
  );
  return {
    container,
    change: async (next: Snapshot) => {
      snapshot = next;
      await act(async () => {
        await emit(CHANGED_EVENT);
      });
    },
  };
};

test.each(["", "The hearing is on Thursday."])(
  "cleanup shows with how to skip it, after a preview of %p",
  async (text) => {
    const { container } = openPanel({
      stage: "cleaningUp",
      text,
      skipKey: "taken",
    });
    await waitFor(() => {
      expect(container.textContent).toContain(CLEANING_UP);
    });
    expect(container.textContent).toContain(SKIP_HINT);
    expect(container.textContent).toContain(text);
  },
);

test("the skip is offered only while Escape is taken for it", async () => {
  const { container, change } = openPanel({
    stage: "cleaningUp",
    text: "",
    skipKey: "notTaken",
  });
  await waitFor(() => {
    expect(container.textContent).toContain(CLEANING_UP);
  });
  expect(container.textContent).not.toContain(SKIP_HINT);

  await change({ stage: "cleaningUp", text: "", skipKey: "taken" });
  await waitFor(() => {
    expect(container.textContent).toContain(SKIP_HINT);
  });

  await change({ stage: "cleaningUp", text: "", skipKey: "notTaken" });
  await waitFor(() => {
    expect(container.textContent).not.toContain(SKIP_HINT);
  });
  expect(container.textContent).toContain(CLEANING_UP);
});

test("the first stage shown changes a live region that was there before", async () => {
  const { container, change } = openPanel({ stage: "hidden", text: "" });
  await act(nextMacrotask);
  const region = container.querySelector("[aria-live=polite]");
  expect(region?.textContent).toBe("");

  await change({ stage: "cleaningUp", text: "" });
  await waitFor(() => {
    expect(region?.textContent).toContain(CLEANING_UP);
  });
  expect(container.querySelector("[aria-live=polite]")).toBe(region);
});

test.each(["listening", "hidden"])(
  "the microphone warning appears and clears without a transcript in the %s stage",
  async (stage) => {
    const { container, change } = openPanel({ stage, text: "" });
    await act(nextMacrotask);
    const region = container.querySelector("[aria-live=polite]");
    expect(region?.textContent).toBe("");

    await change({
      stage,
      text: "",
      noSoundDevice: "Built-in Microphone",
    });
    await waitFor(() => {
      expect(region?.textContent.replaceAll(/[\u2068\u2069]/gu, "")).toContain(
        "No sound from Built-in Microphone.",
      );
    });

    await change({ stage, text: "" });
    await waitFor(() => {
      expect(region?.textContent).toBe("");
    });
  },
);

test.each(["Right ⌘", "Right ⌥", "Ctrl+Alt+Space"])(
  "a tap announces both ways to dictate with %s and yields to recording",
  async (finishKey) => {
    const { container, change } = openPanel({ stage: "hidden", text: "" });
    await act(nextMacrotask);
    const region = container.querySelector("[aria-live=polite]");
    await change({ stage: "tapHint", text: "", finishKey });
    await waitFor(() => {
      expect(
        Array.from(region?.querySelectorAll("p") ?? [], (p) => p.textContent),
      ).toEqual([
        `Press ${finishKey} twice to dictate hands-free`,
        `Hold ${finishKey} to dictate`,
      ]);
    });
    expect(container.querySelector(".dictation-preview-text")).toBeNull();
    expect(container.querySelector("canvas")).toBeNull();
    await change({ stage: "listening", text: "" });
    await waitFor(() => {
      expect(region?.textContent).toBe("");
    });
    await change({ stage: "locked", text: "", finishKey });
    await waitFor(() => {
      expect(region?.textContent).toContain(
        defaultMessages.dictation.preview.locked,
      );
    });
    expect(region?.textContent).toContain(`${finishKey} Finish`);
    expect(region?.textContent).toContain("Esc Cancel");
    expect(
      Array.from(
        container.querySelectorAll('[data-slot="dictation-footer"] kbd'),
        (kbd) => kbd.textContent,
      ),
    ).toEqual([finishKey, "Esc"]);
    expect(region?.textContent).not.toContain("twice");
  },
);

test("a locked card without a working key still says how to cancel", async () => {
  const { container, change } = openPanel({ stage: "listening", text: "" });
  await act(nextMacrotask);
  await change({ stage: "locked", text: "" });
  await waitFor(() => {
    expect(
      Array.from(
        container.querySelectorAll('[data-slot="dictation-footer"] kbd'),
        (kbd) => kbd.textContent,
      ),
    ).toEqual(["Esc"]);
  });
  const region = container.querySelector("[aria-live=polite]");
  expect(region?.textContent).toContain("Esc Cancel");
  expect(region?.textContent).not.toContain("Finish");
});

test("the fixed card footer shows the right keycaps for each stage and cancel state", async () => {
  const { container, change } = openPanel({
    stage: "listening",
    text: "Drafting.",
  });
  await waitFor(() => {
    expect(container.textContent).toContain("Drafting.");
  });
  expect(container.querySelector('[data-slot="dictation-footer"]')).toBeNull();

  await change({
    stage: "locked",
    text: "Drafting.",
    finishKey: "Ctrl+Win",
  });
  await waitFor(() => {
    expect(
      container.querySelector('[data-slot="dictation-footer"]'),
    ).not.toBeNull();
  });
  const footer = () =>
    container.querySelector('[data-slot="dictation-footer"]');
  expect(
    Array.from(footer()?.querySelectorAll("kbd") ?? [], (k) => k.textContent),
  ).toEqual(["Ctrl+Win", "Esc"]);
  expect(footer()?.textContent).toContain("Ctrl+Win Finish");
  expect(footer()?.textContent).toContain("Esc Cancel");

  await change({
    stage: "locked",
    text: "Drafting.",
    finishKey: "Ctrl+Win",
    cancel: "pressAgain",
  });
  await waitFor(() => {
    expect(footer()?.textContent).toContain(
      "Press Esc again to discard this dictation.",
    );
  });
  expect(
    Array.from(footer()?.querySelectorAll("kbd") ?? [], (k) => k.textContent),
  ).toEqual(["Esc"]);
  expect(footer()?.textContent).not.toContain("Ctrl+Win");

  await change({
    stage: "cleaningUp",
    text: "Drafting.",
    skipKey: "taken",
  });
  await waitFor(() => {
    expect(footer()?.textContent).toContain(SKIP_HINT);
  });
  expect(
    Array.from(footer()?.querySelectorAll("kbd") ?? [], (k) => k.textContent),
  ).toEqual(["Esc"]);

  await change({
    stage: "finishing",
    text: "Drafting.",
  });
  await waitFor(() => {
    expect(footer()).toBeNull();
  });
});

test("the floating bar renders Esc and the finish key as keycaps inside its sentences", async () => {
  const { container, change } = openPanel({
    floating: true,
    id: 9,
    stage: "cleaningUp",
    text: "",
    skipKey: "taken",
  });
  await waitFor(() => {
    expect(container.textContent).toContain(SKIP_HINT);
  });
  expect(
    Array.from(
      container.querySelectorAll('[data-slot="dictation-speech"] kbd'),
      (k) => k.textContent,
    ),
  ).toEqual(["Esc"]);

  await change({
    floating: true,
    id: 9,
    stage: "listening",
    text: "",
    cancel: "pressAgain",
  });
  await waitFor(() => {
    expect(container.textContent).toContain(
      "Press Esc again to discard this dictation.",
    );
  });
  expect(
    Array.from(
      container.querySelectorAll('[data-slot="dictation-speech"] kbd'),
      (k) => k.textContent,
    ),
  ).toEqual(["Esc"]);

  await change({
    floating: true,
    id: 9,
    stage: "tapHint",
    text: "",
    finishKey: "fn",
  });
  await waitFor(() => {
    expect(container.textContent).toContain(
      "Press fn twice to dictate hands-free",
    );
  });
  expect(
    Array.from(
      container.querySelectorAll('[data-slot="dictation-speech"] kbd'),
      (k) => k.textContent,
    ),
  ).toEqual(["fn", "fn"]);
});

test("refusing the built-in microphone while the lid is closed shows the lid-closed sentence", async () => {
  const { container, change } = openPanel({
    floating: true,
    id: 7,
    noSoundDevice: "AirPods Pro 3",
    stage: "listening",
    switchFailure: "lidClosed",
    text: "",
  });
  await waitFor(() => {
    expect(container.textContent).toContain(
      defaultMessages.dictation.notice.lidClosedBody,
    );
  });
  expect(container.textContent).not.toContain("Couldn’t switch");
  expect(container.querySelector("[data-microphone-trigger]")).not.toBeNull();

  await change({
    floating: true,
    id: 7,
    noSoundDevice: "AirPods Pro 3",
    stage: "listening",
    switchFailure: "microphone",
    text: "",
  });
  await waitFor(() => {
    expect(container.textContent).toContain("Couldn’t switch");
  });
  expect(container.textContent).not.toContain(
    defaultMessages.dictation.notice.lidClosedBody,
  );
});
