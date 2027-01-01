import type { ComponentProps } from "react";

import { plugin } from "bun";
import { afterAll, afterEach, expect, jest, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { Dictated } from "@/state/dictation";
import type { HeldDictations } from "@/state/kept-dictations";
import { device } from "@/test-support/device-modules";

const copied: string[] = [];
device.copy = async (text) => {
  copied.push(text);
  await Promise.resolve();
};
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

// The phone's bundler picks the native file behind these names too.
plugin({
  name: "native-text-parts",
  setup: (build) => {
    build.onResolve(
      {
        filter: /^@stll\/ui\/(?:button|document-mark|loader|sheet|textarea)$/u,
      },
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
/** What the server answers when asked to clean a text up. */
const cleanups: { answer: () => Promise<Response> } = {
  answer: async () => await Promise.reject(new TypeError("unused")),
};
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
    );
    if (pathname.endsWith("/oauth2/token")) {
      return Response.json({
        access_token: "opaque",
        expires_in: 900,
        token_type: "Bearer",
      });
    }
    return pathname.endsWith("/dictation/cleanup")
      ? await cleanups.answer()
      : new Response(null, { status: 503 });
  },
  { preconnect: () => undefined },
);

const { act, Suspense, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { useMountEffect } = await import("@stll/ui/effects");
const { SessionProvider, useSession } =
  await import("@/connection/session-provider");
const { KeptDictationsProvider, useKeptDictations } =
  await import("@/components/kept-dictations");
const { DictationText } = await import("@/components/dictation-text");
const { default: messages } = await import("@/i18n/langs/en.json");

type EditorProps = ComponentProps<
  NonNullable<ComponentProps<typeof DictationText>["Editor"]>
>;

/**
 * Stands in for the editor in its web view: it asks for the text as it
 * opens and owns it from then on, as the real one does.
 */
const WebView = (props: EditorProps) => {
  const [starts, setStarts] = useState(0);
  return (
    <>
      <Engine key={`${starts}-${props.revision}`} {...props} />
      <button
        onClick={() => {
          setStarts(starts + 1);
        }}
        type="button"
      >
        restart
      </button>
    </>
  );
};
const Engine = ({ onChange, readMarkdown }: EditorProps) => {
  const [text, setText] = useState("");
  useMountEffect(() => {
    void readMarkdown().then(setText);
  });
  return (
    <>
      <output>{text}</output>
      {[
        { label: "type", written: `${text}!` },
        { label: "add an accent", written: text.replace("clean", "cleán") },
        { label: "take it back", written: text.replace("cleán", "clean") },
      ].map(({ label, written }) => (
        <button
          key={label}
          onClick={() => {
            setText(written);
            void onChange(written);
          }}
          type="button"
        >
          {label}
        </button>
      ))}
    </>
  );
};

/** The screen with a text that waited on the phone, and what is offered there. */
const Reopened = () => {
  const { state } = useSession();
  const kept = useKeptDictations();
  const [text, setText] = useState<Dictated>();
  const [offered, setOffered] = useState<number>();
  if (state.status !== "signed-in") {
    return null;
  }
  return (
    <>
      {text === undefined ? null : (
        <DictationText Editor={WebView} initial={text} source={state.source} />
      )}
      <button
        onClick={() => {
          kept?.deliver({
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
            dictated: { text: "It waited.", names: [], partly: false },
          });
          setText(kept?.open(kept.views().at(0)?.id ?? ""));
        }}
        type="button"
      >
        reopen
      </button>
      <button
        onClick={() => {
          setText(undefined);
        }}
        type="button"
      >
        close
      </button>
      <button
        onClick={() => {
          setOffered(kept?.views().length);
        }}
        type="button"
      >
        offered
      </button>
      <data value={offered} />
    </>
  );
};

/** The screen, and how many dictations signing out would say it deletes. */
const Screen = () => {
  const { state } = useSession();
  const kept = useKeptDictations();
  const [held, setHeld] = useState<HeldDictations>();
  return state.status === "signed-in" ? (
    <>
      <DictationText
        Editor={WebView}
        initial={{ raw: "it is clean", text: "It is clean." }}
        source={state.source}
      />
      <button
        onClick={() => {
          void kept?.held().then(setHeld);
        }}
        type="button"
      >
        count
      </button>
      <data value={held} />
    </>
  ) : null;
};

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const host = document.createElement("div");
document.body.append(host);
let root = createRoot(host);

afterEach(() => {
  act(() => {
    root.unmount();
  });
  root = createRoot(host);
  copied.length = 0;
  device.os = "ios";
  device.share = "shared";
  device.agrees = false;
  device.asked.length = 0;
  device.replaced.length = 0;
});
afterAll(async () => {
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

const open = async (screen = <Screen />) => {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Suspense>
          <SessionProvider>
            <KeptDictationsProvider>{screen}</KeptDictationsProvider>
          </SessionProvider>
        </Suspense>
      </IntlProvider>,
    );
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
};
const shown = () => host.querySelector("output")?.textContent;
const counted = async () => {
  await press("count");
  return host.querySelector("data")?.getAttribute("value");
};
const t = messages.quickDictation;

test("corrections stand after a look at the transcript", async () => {
  await open();
  await press("type");
  await press(t.transcript);
  expect(host.querySelector("output")?.closest("[hidden]")).not.toBeNull();
  await press(t.cleaned);
  expect(host.querySelector("output")?.closest("[hidden]")).toBeNull();
  expect(shown()).toBe("It is clean.!");
  await press(t.copy);
  expect(copied).toEqual(["It is clean.!"]);
  await press("type");
  await press(t.copy);
  expect(copied.at(-1)).toBe("It is clean.!!");
});

test("corrections stand after the system restarts the web view", async () => {
  await open();
  await press("type");
  await press("restart");
  expect(shown()).toBe("It is clean.!");
  await press("type");
  await press(t.copy);
  expect(copied).toEqual(["It is clean.!!"]);
});

test("until it is copied, leaving asks and signing out counts it", async () => {
  await open();
  expect(await counted()).toBe("1");
  expect(device.leaves).not.toBeNull();
  await press(t.copy);
  expect(await counted()).toBe("0");
  expect(device.leaves).toBeNull();
  await press("type");
  expect(await counted()).toBe("1");
  expect(device.leaves).not.toBeNull();
});

test.each([
  { os: "ios", share: "shared", left: "0" },
  { os: "ios", share: "dismissed", left: "1" },
  // Android says "shared" either way.
  { os: "android", share: "dismissed", left: "1" },
  { os: "android", share: "shared", left: "1" },
] as const)(
  "on $os a share that was $share leaves $left to lose",
  async ({ os, share, left }) => {
    device.os = os;
    device.share = share;
    await open();
    await press(messages.tabs.more);
    await press(messages.link.share);
    expect(await counted()).toBe(left);
    expect(device.leaves === null).toBe(left === "0");
  },
);

const typeTranscript = async (text: string) => {
  await act(async () => {
    device.types?.(text);
  });
};
const toChat = async () => {
  await press(messages.tabs.more);
  await press(t.sendToChat);
};

test.each([true, false])(
  "a chat takes one version: corrections to the other are asked about, yes is %p",
  async (agrees) => {
    device.agrees = agrees;
    await open();
    await press(t.transcript);
    await typeTranscript("it is clean, and more");
    await press(t.cleaned);
    await toChat();
    expect(device.asked).toEqual([t.otherVersionLost]);
    expect(device.replaced).toHaveLength(agrees ? 1 : 0);
    // Not sent: the screen still holds both.
    expect(device.leaves).not.toBeNull();
  },
);

test("a matter takes one version just as well", async () => {
  await open();
  await press("type");
  await press(t.transcript);
  await press(messages.scan.saveTitle);
  expect(device.asked).toEqual([t.otherVersionLost]);
});

test("nothing is asked when the other version has no corrections, or was copied", async () => {
  await open();
  await toChat();
  expect(device.replaced).toHaveLength(1);
  await press("type");
  await press(t.copy);
  await press(t.transcript);
  await toChat();
  expect(device.replaced).toHaveLength(2);
  expect(device.asked).toEqual([]);
});

/** Lets the pause pass after which a correction is offered. */
const pauseTyping = async () => {
  await act(async () => {
    jest.advanceTimersByTime(1000);
  });
};

test("a correction taken back is no longer offered", async () => {
  await open();
  jest.useFakeTimers();
  try {
    await press("add an accent");
    await pauseTyping();
    expect(host.textContent).toContain(t.remember);
    await press("take it back");
    expect(host.textContent).not.toContain(t.remember);
  } finally {
    jest.useRealTimers();
  }
});

test("one style is written at a time", async () => {
  await open();
  const answers: PromiseWithResolvers<Response>[] = [];
  cleanups.answer = async () => {
    const answer = Promise.withResolvers<Response>();
    answers.push(answer);
    return await answer.promise;
  };
  const { dictationStyleCasual, dictationStyleNotes } = messages.settings;
  const { dictationStyle } = messages.settings;
  await press(dictationStyle);
  await press(dictationStyleNotes);
  await press(dictationStyle);
  await press(dictationStyleCasual);
  expect(answers).toHaveLength(1);
  await act(async () => {
    answers.at(0)?.reject(new TypeError("synthetic"));
  });
});

const leave = async () => {
  await act(async () => {
    device.leaves?.({ repeat: () => undefined });
  });
};
test.each([
  { how: "closing it", step: async () => undefined, offered: "1" },
  {
    how: "a dismissed share",
    step: async () => {
      device.share = "dismissed";
      await press(messages.tabs.more);
      await press(messages.link.share);
    },
    offered: "1",
  },
  {
    how: "a finished share",
    step: async () => {
      await press(messages.tabs.more);
      await press(messages.link.share);
    },
    offered: "0",
  },
  {
    how: "a copy",
    step: async () => {
      await press(t.copy);
    },
    offered: "0",
  },
  {
    how: "sending it to a chat",
    step: async () => {
      await press(messages.tabs.more);
      await press(t.sendToChat);
    },
    offered: "0",
  },
  { how: "discarding it", step: leave, offered: "0" },
])(
  "a text opened again: after $how the phone holds $offered",
  async ({ step, offered }) => {
    await open(<Reopened />);
    await press("reopen");
    await press("offered");
    const count = () => host.querySelector("data")?.getAttribute("value");
    expect(count()).toBe("0");
    await step();
    await press("close");
    await press("offered");
    expect(count()).toBe(offered);
  },
);
