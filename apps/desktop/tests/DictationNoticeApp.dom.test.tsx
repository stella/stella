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
    expect(responses).toEqual([{ action: "chooseMicrophone" }]);
  });
});
