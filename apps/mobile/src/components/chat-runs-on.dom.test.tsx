import { act } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import type { ChatCloudStart } from "@stll/api-contract/chat-local-run-state";
import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { ChatRunsOn } from "@/components/chat-runs-on";
import messages from "@/i18n/langs/en.json";
import type { ChatPlace, ReadChatPlace } from "@/state/chat-place";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// React DOM reads the page once, when it loads: the page comes first.
const { createRoot } = await import("react-dom/client");

const CODEX: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};
const on = (
  runTarget: ChatRunTarget,
  passedOver?: ChatCloudStart | null,
): ReadChatPlace => ({
  type: "read",
  runTarget,
  source: "available",
  ...(passedOver === undefined
    ? {}
    : { passedOver: Promise.resolve(passedOver) }),
});

let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const captionOf = async (
  place: ChatPlace,
  seat: "cowork" | "owner" = "owner",
) => {
  await unmount();
  const container = document.createElement("div");
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatRunsOn place={place} seat={seat} />
      </IntlProvider>,
    );
  });
  return container.textContent;
};

test("a chat names the place it runs in, the cloud too", async () => {
  expect(await captionOf(on(CHAT_CLOUD_RUN_TARGET))).toBe("Runs on: Cloud");
  expect(await captionOf(on(CODEX))).toBe("Runs on: Your computer, Codex");
});

test("a co-worker is told that their turns run in the cloud, and of no computer: it is the owner's", async () => {
  const inCloud = on(CHAT_CLOUD_RUN_TARGET);
  const reading: ChatPlace = {
    type: "reading",
    start: Promise.resolve(inCloud),
  };
  expect(await captionOf(inCloud, "cowork")).toBe("Runs on: Cloud");
  expect(await captionOf(reading, "cowork")).toBe("Runs on: Cloud");
  expect(await captionOf(on(CODEX), "cowork")).toBe("");
});

test("a place being read, or not read, never reads as the cloud", async () => {
  const unnamed: ChatPlace[] = [
    {
      type: "reading",
      start: Promise.withResolvers<ReadChatPlace | null>().promise,
    },
    { type: "reading", start: Promise.resolve(null) },
    { type: "unread" },
  ];
  for (const place of unnamed) {
    const caption = await captionOf(place);
    expect(caption).not.toBe("");
    expect(caption).not.toContain("Cloud");
  }
});

const PASSED_OVER: { why: ChatCloudStart["why"]; says: string }[] = [
  {
    why: {
      type: "unavailable",
      state: {
        type: "harness",
        option: { harness: "codex", state: "offline" },
      },
    },
    says: "This new chat started in the cloud because Codex on your computer is unavailable (Computer offline)",
  },
  {
    why: { type: "check_failed" },
    says: "This new chat started in the cloud because your computer could not be checked",
  },
];
test.each(PASSED_OVER)(
  "a new chat that passed over the computer last chosen says why: $why.type",
  async ({ says, why }) => {
    const start = on(CHAT_CLOUD_RUN_TARGET, { harness: "codex", why });
    expect(
      await captionOf({ type: "reading", start: Promise.resolve(start) }),
    ).toBe(`Runs on: Cloud${says}`);
  },
);

test("a computer that reports nothing amiss gives no reason", async () => {
  expect(await captionOf(on(CHAT_CLOUD_RUN_TARGET, null))).toBe(
    "Runs on: Cloud",
  );
});
