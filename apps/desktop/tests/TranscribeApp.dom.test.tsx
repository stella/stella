import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { clearMocks, mockIPC, mockWindows } =
  await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { default: TranscribeApp } =
  await import("../src/transcribe/TranscribeApp");

afterEach(async () => {
  await act(drainReactScheduler);
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const SNAPSHOT = {
  available: true,
  autoStartLive: false,
  cloudAccess: "unavailable",
  destination: "local",
  file: null,
  localReady: true,
  running: null,
};

const renderTranscribe = async (
  onCommand: (command: string, payload: unknown) => unknown = () => undefined,
) => {
  mockWindows("transcribe");
  mockIPC(async (command, payload) => {
    const answered = await onCommand(command, payload);
    if (answered !== undefined) {
      return answered;
    }
    if (command === "transcribe_get_snapshot") {
      return SNAPSHOT;
    }
    if (command === "transcribe_history_list") {
      return [];
    }
    if (command === "account_get_display_identity") {
      return { status: "connected", name: "Eva Novak", avatar: null };
    }
    return null;
  });
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <TranscribeApp />
    </DesktopIntlProvider>,
  );
  await view.findByRole("button", {
    name: defaultMessages.transcribe.drop.record,
  });
  return view;
};

const rejectNativeString = async (reason: unknown): Promise<never> => {
  const deferred = Promise.withResolvers<never>();
  deferred.reject(reason);
  return await deferred.promise;
};

test("a closed lid shows the choose-microphone button and opens Settings on Microphone", async () => {
  const settingsCalls: unknown[] = [];
  const view = await renderTranscribe(async (command, payload) => {
    if (command === "transcribe_start_live") {
      return await rejectNativeString("lidClosed");
    }
    if (command === "transcribe_open_settings") {
      settingsCalls.push(payload);
      return null;
    }
    return undefined;
  });

  const chooseLabel = defaultMessages.dictation.notice.chooseMicrophone;
  expect(view.queryByRole("button", { name: chooseLabel })).toBeNull();

  fireEvent.click(
    view.getByRole("button", {
      name: defaultMessages.transcribe.drop.record,
    }),
  );

  expect((await view.findByRole("alert")).textContent).toBe(
    defaultMessages.dictation.notice.lidClosedBody,
  );
  const chooseButton = view.getByRole("button", { name: chooseLabel });
  fireEvent.click(chooseButton);

  await waitFor(() => {
    expect(settingsCalls).toEqual([{ target: "microphone" }]);
  });
});

test("a generic live-start failure does not show the choose-microphone button", async () => {
  const view = await renderTranscribe((command) => {
    if (command === "transcribe_start_live") {
      throw new Error("the microphone could not be opened");
    }
    return undefined;
  });

  fireEvent.click(
    view.getByRole("button", {
      name: defaultMessages.transcribe.drop.record,
    }),
  );

  expect((await view.findByRole("alert")).textContent).toBe(
    defaultMessages.transcribe.live.failed,
  );
  expect(
    view.queryByRole("button", {
      name: defaultMessages.dictation.notice.chooseMicrophone,
    }),
  ).toBeNull();
});
