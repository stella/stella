import { plugin } from "bun";
import { afterAll, afterEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { device } from "@/test-support/device-modules";

// Signed in on this phone, with dictation as it comes: no model picked.
device.session = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

// The phone's bundler picks the native file behind these names too.
plugin({
  name: "native-sheet-parts",
  setup: (build) => {
    build.onResolve(
      { filter: /^@stll\/ui\/(?:button|document-mark|loader|sheet)$/u },
      ({ path }) => ({
        path: fileURLToPath(
          new URL(
            `../../../../packages/ui/src/components/${path.slice("@stll/ui/".length)}.native.tsx`,
            import.meta.url,
          ),
        ),
      }),
    );
  },
});

registerDomEnvironment({ url: "http://localhost:3000/" });

// Before the app's modules: the restored sign-in keeps the fetch it finds.
const previousFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.resolve(new Response(null, { status: 503 })),
  { preconnect: () => undefined },
);

const { act, Suspense } = await import("react");
const { createRoot } = await import("react-dom/client");

const { IntlProvider } = await import("use-intl");
const { SessionProvider } = await import("@/connection/session-provider");
const { default: messages } = await import("@/i18n/langs/en.json");
const { DictationStageView } = await import("@/components/dictation-stage");

type Dictation = Parameters<typeof DictationStageView>[0]["dictation"];

const nothing = () => undefined;
const IDLE: Dictation = {
  phase: "idle",
  notice: undefined,
  elapsedMs: 0,
  level: 0,
  noSignal: false,
  start: nothing,
  finish: nothing,
  cancel: nothing,
  hold: nothing,
  release: nothing,
  settleForSend: nothing,
  waiting: [],
  shownId: undefined,
  retryWaiting: nothing,
  discardWaiting: nothing,
  offered: undefined,
  discardOffered: nothing,
  pasteOffered: nothing,
};

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const host = document.createElement("div");
document.body.append(host);
let root = createRoot(host);

afterEach(async () => {
  act(() => {
    root.unmount();
  });
  root = createRoot(host);
});
afterAll(async () => {
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

/** The screen's words, and what its buttons say in reading order. */
const shown = async (state: Partial<Dictation>, silent = false) => {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Suspense>
          <SessionProvider>
            <DictationStageView
              dictation={{ ...IDLE, ...state }}
              silent={silent}
            />
          </SessionProvider>
        </Suspense>
      </IntlProvider>,
    );
  });
  return {
    buttons: [...host.querySelectorAll("button")].map(
      (button) => button.textContent || button.getAttribute("aria-label"),
    ),
    words: host.textContent,
  };
};

const { chat, link, quickDictation } = messages;

test("one round button starts and ends a recording, Cancel beside it", async () => {
  const { buttons } = await shown({});
  expect(buttons).toEqual([quickDictation.record]);
  const recording = await shown({ phase: "recording", elapsedMs: 3000 });
  expect(recording.buttons).toEqual([link.cancel, chat.dictationFinish]);
  expect(recording.words).toContain("0:03");
});

test("how long the person spoke stays while it is transcribed", async () => {
  const { buttons, words } = await shown({
    phase: "transcribing",
    elapsedMs: 3000,
  });
  expect(words).toContain("0:03");
  expect(words).toContain(chat.dictationTranscribing);
  expect(buttons).toEqual([]);
});

const kept = (
  over: Partial<Dictation["waiting"][number]>,
): Dictation["waiting"][number] => ({
  id: "kept-1",
  field: "document",
  owner: null,
  status: "unanswered",
  keptAt: 1,
  recordings: ["a.m4a"],
  triedModel: { modelId: null, modelClass: null },
  refused: true,
  refusedAgain: false,
  unbound: false,
  uris: ["a.m4a"],
  ...over,
});

const starts = (labels: readonly (string | null)[]) =>
  labels.map((label) => label?.split(" · ")[0]);

test("a model that did not answer: why, one way on, and a new recording apart", async () => {
  const { buttons, words } = await shown({
    waiting: [kept({})],
    shownId: "kept-1",
  });
  expect(words).toContain(chat.dictationFailedTitle);
  expect(words).toContain(chat.dictationKeptUnanswered);
  expect(starts(buttons).filter((label) => !label?.startsWith("Jan"))).toEqual([
    quickDictation.play,
    chat.dictationMoreOptions,
    chat.retry,
    quickDictation.newRecording,
  ]);
});

test("unanswered twice, another model stands beside trying again, which stays last", async () => {
  const { buttons } = await shown({
    waiting: [kept({ refusedAgain: true })],
    shownId: "kept-1",
  });
  expect(buttons.slice(-3)).toEqual([
    chat.dictationChooseModel,
    chat.retry,
    quickDictation.newRecording,
  ]);
});

test("a model no longer offered leaves one way on: another model", async () => {
  const { buttons } = await shown({
    waiting: [kept({ status: "needs-model" })],
    shownId: "kept-1",
  });
  expect(buttons).toContain(chat.dictationChooseModel);
  expect(buttons).not.toContain(chat.retry);
});

test("once the person has picked another model, trying again leads on", async () => {
  const { buttons } = await shown({
    waiting: [
      kept({
        status: "needs-model",
        triedModel: { modelId: "withdrawn", modelClass: null },
      }),
    ],
    shownId: "kept-1",
  });
  expect(buttons).toContain(chat.retry);
  expect(buttons).not.toContain(chat.dictationChooseModel);
});

test("one that goes on by itself is not called failed", async () => {
  const { words } = await shown({
    waiting: [kept({ status: "waiting", refused: false })],
    shownId: "kept-1",
  });
  expect(words).toContain(chat.dictationPendingTitle);
  expect(words).not.toContain(chat.dictationFailedTitle);
  expect(words).toContain(chat.dictationKeptRetrying);
});

test("the title stays while a failed one is tried again", async () => {
  const { words } = await shown({
    waiting: [kept({ status: "retrying" })],
    shownId: "kept-1",
  });
  expect(words).toContain(chat.dictationFailedTitle);
  expect(words).toContain(chat.dictationTranscribing);
});

test("of several, trying again and discarding are about the open one", async () => {
  const retried: string[] = [];
  const discarded: string[] = [];
  const state: Partial<Dictation> = {
    waiting: [kept({ id: "new", keptAt: 2 }), kept({ id: "old" })],
    shownId: "new",
    discardWaiting: (id) => {
      discarded.push(id);
    },
    retryWaiting: (id) => {
      retried.push(id);
    },
  };
  const { words } = await shown(state);
  expect(words).toContain(`${chat.dictationFailedTitle} (2)`);
  const press = (match: (label: string) => boolean) => {
    const found = [...host.querySelectorAll("button")].find((button) =>
      match(button.textContent),
    );
    act(() => {
      found?.click();
    });
  };
  const closed = [...host.querySelectorAll('[aria-expanded="false"]')];
  expect(closed).toHaveLength(1);
  act(() => {
    closed.at(0)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  press((label) => label === chat.retry);
  expect(retried).toEqual(["old"]);
  act(() => {
    host
      .querySelector<HTMLElement>(
        `[aria-label^="${chat.dictationMoreOptions}"]`,
      )
      ?.click();
  });
  expect(discarded).toEqual(["old"]);
});

test("without the microphone the one way on is Settings", async () => {
  const { buttons } = await shown({ notice: "denied" });
  expect(buttons).toEqual([chat.dictationOpenSettings]);
});

test("a recording without speech says so, and the next one can start", async () => {
  const { buttons, words } = await shown({}, true);
  expect(words).toContain(chat.dictationSilent);
  expect(buttons).toEqual([quickDictation.record]);
});
