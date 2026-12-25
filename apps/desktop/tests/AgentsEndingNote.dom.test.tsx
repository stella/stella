import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { AgentsPhase } from "../src/mainview/agents-phase";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { emit } = await import("@tauri-apps/api/event");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { AgentsEndingNote } = await import("../src/mainview/AgentsEndingNote");
const { RUNNER_STATE_EVENT } = await import("../src/mainview/agents-phase");

/** One macrotask, for the mocked IPC promises and React's scheduler. */
const nextMacrotask = async () =>
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

afterEach(async () => {
  await act(nextMacrotask);
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await nextMacrotask();
  await GlobalRegistrator.unregister();
});

const messages = defaultMessages.agentsEnding;

const SAID = {
  off: "",
  serving: "",
  ending: messages.ending,
  notEnded: `${messages.stillWorking}${messages.notEndedBody}`,
} as const satisfies Record<AgentsPhase, string>;

const PHASES = ["off", "serving", "ending", "notEnded"] as const;

test("the region a screen reader follows stays while its text comes and goes", async () => {
  let phase: AgentsPhase = "serving";
  let reads = 0;
  mockIPC(
    (command) => {
      if (command !== "desktop_agents_get_phase") {
        return panic(`unexpected command ${command}`);
      }
      reads += 1;
      return phase;
    },
    { shouldMockEvents: true },
  );
  const { getByRole } = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <AgentsEndingNote />
    </DesktopIntlProvider>,
  );
  const region = getByRole("status");
  expect(region.textContent).toBe("");
  await waitFor(() => {
    expect(reads).toBe(1);
  });

  for (const from of PHASES) {
    for (const to of PHASES) {
      for (const next of [from, to]) {
        phase = next;
        await act(async () => {
          await emit(RUNNER_STATE_EVENT);
          await nextMacrotask();
        });
        expect(region.textContent).toBe(SAID[next]);
        expect(getByRole("status")).toBe(region);
      }
    }
  }
});
