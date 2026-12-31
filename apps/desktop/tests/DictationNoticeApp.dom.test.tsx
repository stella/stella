import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { default: DictationNoticeApp } =
  await import("../src/mainview/DictationNoticeApp");

afterEach(async () => {
  await act(drainReactScheduler);
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a silent input notice names the microphone and offers only its chooser", async () => {
  const responses: unknown[] = [];
  mockIPC(
    (command, args) => {
      if (command === "dictation_notice_get_state") {
        return {
          fix: "chooseMicrophone",
          inputDevice: "AirPods Pro 3",
          kind: "microphoneSilent",
          missing: null,
        };
      }
      if (command === "dictation_notice_respond") {
        responses.push(args);
      }
      return null;
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationNoticeApp />
    </DesktopIntlProvider>,
  );
  await view.findByText("No sound from AirPods Pro 3.");
  await view.findByText("Choose another microphone, then try again.");
  expect(
    view.getAllByRole("button").map((button) => button.textContent),
  ).toEqual(["Choose microphone…", ""]);
  fireEvent.click(view.getByRole("button", { name: "Choose microphone…" }));
  await waitFor(() => {
    expect(responses).toEqual([
      { action: "chooseMicrophone", kind: "microphoneSilent" },
    ]);
  });
});

test("a slow first state read does not overwrite a newer state read", async () => {
  const { emit } = await import("@tauri-apps/api/event");
  let resolveFirst!: (value: unknown) => void;
  let calls = 0;
  mockIPC(
    async (command) => {
      if (command === "dictation_notice_get_state") {
        calls += 1;
        if (calls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return {
          fix: null,
          inputDevice: null,
          kind: "pasteReplaced",
          missing: null,
        };
      }
      return null;
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationNoticeApp />
    </DesktopIntlProvider>,
  );
  await waitFor(() => {
    expect(calls).toBe(1);
  });
  await act(async () => {
    await emit("dictation-notice-changed");
  });
  await view.findByText("Check your dictation");
  await act(async () => {
    resolveFirst({
      fix: "chooseMicrophone",
      inputDevice: "Old Mic",
      kind: "microphoneSilent",
      missing: null,
    });
    await Promise.resolve();
  });
  expect(view.queryByText("No sound from Old Mic.")).toBeNull();
  expect(view.getByText("Check your dictation")).toBeTruthy();
});

test("reads initial notice state even when event registration fails", async () => {
  let stateReads = 0;
  mockIPC((command) => {
    if (command === "plugin:event|listen") {
      throw new Error("listen unavailable");
    }
    if (command === "dictation_notice_get_state") {
      stateReads += 1;
      return {
        fix: "retype",
        inputDevice: null,
        kind: "pasteReplaced",
        missing: null,
        retypeGeneration: 7,
      };
    }
    return null;
  });
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationNoticeApp />
    </DesktopIntlProvider>,
  );
  await view.findByText("Check your dictation");
  expect(stateReads).toBe(1);
});
