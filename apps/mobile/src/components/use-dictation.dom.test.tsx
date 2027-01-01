import { plugin } from "bun";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { HeldDictations } from "@/state/kept-dictations";
import { device } from "@/test-support/device-modules";

device.session = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId: "client-1",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

/** A recorder whose recording ends when it is stopped. */
type Status = { isFinished: boolean; hasError: boolean; url: string | null };
const microphone: { ends: (status: Status) => void } = {
  ends: () => undefined,
};
const recorder = {
  prepareToRecordAsync: async () => await Promise.resolve(),
  record: () => undefined,
  stop: async () => {
    microphone.ends({
      isFinished: true,
      hasError: false,
      url: "file:///tmp/new.m4a",
    });
    await Promise.resolve();
  },
};
const player = {
  addListener: () => ({ remove: () => undefined }),
  pause: () => undefined,
  remove: () => undefined,
};
void mock.module("expo-audio", () => ({
  AudioQuality: {},
  IOSOutputFormat: {},
  getRecordingPermissionsAsync: async () =>
    await Promise.resolve({ granted: true }),
  requestRecordingPermissionsAsync: async () =>
    await Promise.resolve({ granted: true }),
  setAudioModeAsync: async () => await Promise.resolve(),
  createAudioPlayer: () => player,
  useAudioPlayer: () => player,
  useAudioPlayerStatus: () => ({ playing: false }),
  useAudioRecorder: (_options: unknown, listen: typeof microphone.ends) => {
    microphone.ends = listen;
    return recorder;
  },
  useAudioRecorderState: () => ({ isRecording: false, durationMillis: 0 }),
}));
/** What an earlier run of the app kept, by its description. */
const earlier: string[] = [];
/** Every file is there and does as it is told. */
class Entry {
  readonly #name: string | undefined;
  readonly #description: string | undefined;
  constructor(parent?: unknown, name?: string, description?: string) {
    this.#name = name;
    this.#description =
      description ??
      (parent instanceof Entry ? parent.#description : undefined);
  }
  get exists() {
    return this.#name !== "forget.json";
  }
  async text() {
    return await Promise.resolve(this.#description ?? "sign-in-1");
  }
  list() {
    return this.#name === "dictation-kept"
      ? earlier.map((description) => new Entry(this, "kept", description))
      : [];
  }
  create() {
    return undefined;
  }
  delete() {
    return undefined;
  }
  copySync() {
    return undefined;
  }
  moveSync() {
    return undefined;
  }
  writeSync() {
    return undefined;
  }
}
void mock.module("expo-file-system", () => ({
  Directory: Entry,
  File: Entry,
  FileMode: {},
  Paths: { cache: "cache", document: "document" },
}));

// The phone's bundler picks the native file behind these names too.
plugin({
  name: "native-stage-parts",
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

/** What the server hears in each recording, once the test lets it answer. */
const answers: PromiseWithResolvers<string>[] = [];
const previousFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
    );
    if (pathname.endsWith("/oauth2/token")) {
      return Response.json({
        access_token: "access-1",
        expires_in: 3600,
        token_type: "Bearer",
      });
    }
    if (pathname === "/v1/dictation/transcribe") {
      const answer = Promise.withResolvers<string>();
      answers.push(answer);
      return Response.json({ text: await answer.promise });
    }
    return new Response(null, { status: 503 });
  },
  { preconnect: () => undefined },
);

const { act, Suspense, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { SessionProvider } = await import("@/connection/session-provider");
const { KeptDictationsProvider, useKeptDictations } =
  await import("@/components/kept-dictations");
const { DictationStage } = await import("@/components/dictation-stage");
const { KeptDictationBar } = await import("@/components/kept-dictation-bar");
const { useDictation } = await import("@/components/use-dictation");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);

afterAll(async () => {
  act(() => {
    root.unmount();
  });
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

const texts: string[] = [];

// Each test starts with no screen, and with nothing an earlier one left.
beforeEach(() => {
  act(() => {
    root.render(null);
  });
  texts.length = 0;
  answers.length = 0;
  earlier.length = 0;
  device.agrees = false;
});

/** The screen, a dictation kept before it opened, and how many are held. */
const Screen = () => {
  const store = useKeptDictations();
  const [held, setHeld] = useState<HeldDictations>();
  return (
    <>
      <DictationStage
        onText={({ text }) => {
          texts.push(text);
        }}
        silent={false}
      />
      <button
        onClick={() => {
          store?.keep({
            owner: "closed",
            setup: {
              field: "document",
              matterId: null,
              modelId: null,
              modelClass: null,
              locale: "en",
              cleanup: false,
              style: "polished",
              translateTo: null,
            },
            pieces: [{ type: "audio", uri: "file:///tmp/kept.m4a" }],
            refused: true,
            refusedFor: null,
          });
        }}
        type="button"
      >
        keep
      </button>
      <button
        onClick={() => {
          void store?.held().then(setHeld);
        }}
        type="button"
      >
        count
      </button>
      <data value={held} />
    </>
  );
};

const settled = async () => {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  });
};
const press = async (label: string) => {
  await act(async () => {
    [...host.querySelectorAll("button")]
      .find(
        (button) =>
          button.textContent === label ||
          button.getAttribute("aria-label") === label,
      )
      ?.click();
  });
  await settled();
};

const counted = async () => {
  await press("count");
  return host.querySelector("data")?.getAttribute("value");
};

const { chat, quickDictation } = messages;

const open = async (run: string, screen = <Screen />) => {
  await act(async () => {
    root.render(
      <IntlProvider key={run} locale="en" messages={messages} timeZone="UTC">
        <Suspense>
          <SessionProvider>
            <KeptDictationsProvider>{screen}</KeptDictationsProvider>
          </SessionProvider>
        </Suspense>
      </IntlProvider>,
    );
  });
  await settled();
};

/** A chat's box, whose draft is written or not. */
const ChatBox = ({ isWritten }: { isWritten: Promise<boolean> }) => {
  const store = useKeptDictations();
  const [held, setHeld] = useState<HeldDictations>();
  const dictation = useDictation(
    ({ text }) => {
      texts.push(text);
    },
    { field: "chat", written: async () => await isWritten },
  );
  return (
    <>
      <KeptDictationBar dictation={dictation} />
      <button
        onClick={() => {
          void store?.held().then(setHeld);
        }}
        type="button"
      >
        count
      </button>
      <data value={held} />
    </>
  );
};

test.each([
  { road: "pasted", isWritten: true },
  { road: "pasted", isWritten: false },
  { road: "tried again", isWritten: true },
  { road: "tried again", isWritten: false },
])(
  "a text $road into a chat is let go only once its draft is written: $isWritten",
  async ({ isWritten, road }) => {
    earlier.push(
      JSON.stringify({
        ...v.parse(v.record(v.string(), v.unknown()), JSON.parse(unbound({}))),
        field: "chat",
        signInId: device.session?.signInId,
        state:
          road === "pasted"
            ? {
                type: "recovered",
                text: "Kept.",
                names: [],
                recoveredAt: 1,
              }
            : {
                type: "waiting",
                refused: true,
                pieces: [{ type: "audio", file: "0.m4a" }],
              },
      }),
    );
    const draft = Promise.withResolvers<boolean>();
    await open(
      `${road} ${String(isWritten)}`,
      <ChatBox isWritten={draft.promise} />,
    );
    if (road === "pasted") {
      await press(chat.dictationPaste);
    } else {
      await press(chat.retry);
      answers.splice(0).at(0)?.resolve("Kept.");
      await settled();
      await settled();
    }
    expect(texts.splice(0)).toEqual(["Kept."]);
    // In the box, not yet on the phone: counted, and offered nowhere.
    expect(await counted()).toBe("1");
    expect(host.textContent).not.toContain(chat.dictationPaste);

    await act(async () => {
      draft.resolve(isWritten);
    });
    await settled();
    expect(await counted()).toBe(isWritten ? "0" : "1");
    expect(host.textContent.includes(chat.dictationPaste)).toBe(!isWritten);
  },
);

/** What an app from before the organization was kept left on the phone. */
const unbound = (state: object) =>
  JSON.stringify({
    id: "old",
    serverUrl: device.session?.serverUrl,
    userId: device.session?.userId,
    field: "document",
    matterId: null,
    modelId: null,
    locale: "en",
    cleanup: false,
    keptAt: 1,
    state,
  });

test("a recording of no known organization is sent only after a yes", async () => {
  earlier.push(
    unbound({
      type: "waiting",
      refused: false,
      pieces: [{ type: "audio", file: "0.m4a" }],
    }),
  );
  await open("recording-from-before");
  expect(answers).toHaveLength(0);
  await press(chat.retry);
  expect(answers).toHaveLength(0);
  expect(await counted()).toBe("1");

  device.agrees = true;
  await press(chat.retry);
  expect(answers).toHaveLength(1);
  answers.splice(0).at(0)?.resolve("From before.");
  await settled();
  await settled();
  expect(texts.splice(0)).toEqual(["From before."]);
});

test("a text of no known organization is shown only after a yes", async () => {
  earlier.push(
    unbound({
      type: "recovered",
      text: "From before.",
      names: [],
      recoveredAt: 1,
    }),
  );
  await open("text-from-before");
  await press(chat.dictationPaste);
  expect(texts).toEqual([]);
  expect(await counted()).toBe("1");

  device.agrees = true;
  await press(chat.dictationPaste);
  expect(texts.splice(0)).toEqual(["From before."]);
});

test("a kept dictation that gets its text waits while another is recorded", async () => {
  await open("recording");
  await press("keep");
  await press(chat.retry);
  expect(answers).toHaveLength(1);

  await press(quickDictation.newRecording);
  expect(host.textContent).toContain(quickDictation.listening.slice(0, 8));
  expect(await counted()).toBe("2");

  answers.at(0)?.resolve("The first.");
  await settled();
  await settled();
  // The microphone stays open, and the first text is offered afterwards.
  expect(texts).toEqual([]);
  expect(host.textContent).toContain(quickDictation.listening.slice(0, 8));

  await press(chat.dictationFinish);
  answers.at(1)?.resolve("The second.");
  await settled();
  await settled();
  expect(texts).toEqual(["The second."]);
  expect(await counted()).toBe("1");
});
