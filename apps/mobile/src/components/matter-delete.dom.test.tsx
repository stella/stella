import { Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { SignedOutError } from "@/connection/errors";
import { ApiRequestError } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import type { MatterEndingText } from "@/state/matter-detail";
import { device } from "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });

device.session = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.test",
  issuer: "https://stella.example.test",
  tokenEndpoint: "https://stella.example.test/oauth2/token",
  clientId: "client-1",
  resource: "https://stella.example.test/v1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider, useSession } =
  await import("@/connection/session-provider");
const { MatterDelete } = await import("@/components/matter-delete");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const words = messages.matterInfo;
const SIGNED_OUT = "Signed out";
const CHANGES = {
  confirmation: "first",
  documents: 1,
  lost: { own: false, names: ["Eva Nova"], others: 0 },
} satisfies MatterEndingText;

type Read = Promise<Result<MatterEndingText | null, ApiError>>;
type Confirmed = { confirmation: string | undefined; askAgain: () => void };

const Sheet = ({
  confirmed,
  reads,
}: {
  confirmed: Confirmed[];
  reads: Read[];
}) => {
  const { state } = useSession();
  if (state.status === "signed-out") {
    return SIGNED_OUT;
  }
  return (
    <MatterDelete
      matterName="Harbor lease"
      onCancel={() => undefined}
      onConfirm={(confirmation, askAgain) => {
        confirmed.push({ confirmation, askAgain });
      }}
      readEndingText={async () => {
        const read = reads.shift();
        if (read === undefined) {
          throw new TypeError("The question was asked once too often");
        }
        return await read;
      }}
      saving={false}
      source={state.source}
    />
  );
};

/** The web controls drawn here know no native handlers; React holds them. */
const handlersOf = (element: Element | null | undefined): unknown =>
  Object.entries(element ?? {}).find(([key]) =>
    key.startsWith("__reactProps$"),
  )?.[1];

let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const show = async (reads: Read[]) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const confirmed: Confirmed[] = [];
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  };
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <SessionProvider>
          <Sheet confirmed={confirmed} reads={reads} />
        </SessionProvider>
      </IntlProvider>,
    );
  });
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      ({ textContent }) => textContent === label,
    );
  return {
    confirmed,
    container,
    isOff: () =>
      v.parse(
        v.object({ disabled: v.optional(v.boolean(), false) }),
        handlersOf(button(words.delete)),
      ).disabled,
    press: async (label: string) => {
      await act(async () => {
        v.parse(
          v.object({ onPress: v.function() }),
          handlersOf(button(label)),
        ).onPress();
      });
    },
    type: async (text: string) => {
      await act(async () => {
        v.parse(
          v.object({ onChangeText: v.function() }),
          handlersOf(container.querySelector("input")),
        ).onChangeText(text);
      });
    },
  };
};

const answered = async (value: MatterEndingText | null): Read =>
  await Promise.resolve(Result.ok(value));
const failed = async (failure: ApiError): Read =>
  await Promise.resolve(Result.err(failure));

test("waits for the answer, names whose changes go and passes the yes on", async () => {
  const answer = Promise.withResolvers<Awaited<Read>>();
  const sheet = await show([answer.promise]);
  await sheet.type("Harbor lease");
  expect(sheet.isOff()).toBe(true);

  await act(async () => {
    answer.resolve(Result.ok(CHANGES));
  });
  expect(sheet.container.textContent).toContain("Eva Nova");
  expect(sheet.container.textContent).toContain(words.deleteMessage);
  expect(sheet.isOff()).toBe(false);

  await sheet.press(words.delete);
  expect(sheet.confirmed.map(({ confirmation }) => confirmation)).toEqual([
    "first",
  ]);
});

test("without changes only the general sentence stands there", async () => {
  const sheet = await show([answered(null)]);
  expect(sheet.container.textContent).toContain(words.deleteMessage);
  expect(sheet.container.textContent).not.toContain("Unpublished changes in");
  expect(sheet.isOff()).toBe(true);

  await sheet.type("Harbor lease");
  await sheet.press(words.delete);
  expect(sheet.confirmed.map(({ confirmation }) => confirmation)).toEqual([
    undefined,
  ]);
});

test("lists at most three people and counts the rest", async () => {
  const sheet = await show([
    answered({
      confirmation: "many",
      documents: 3,
      lost: {
        own: true,
        names: ["Eva Nova", "Jan Novak", "Petr Dlouhy"],
        others: 3,
      },
    }),
  ]);
  const text = sheet.container.textContent;
  expect(text).toContain(words.you);
  expect(text).toContain("Jan Novak");
  expect(text).not.toContain("Petr Dlouhy");
  expect(text).toContain("4 others");
  expect(text).toContain("3 documents");
});

test("a failed check keeps the deletion off, says why, and asks anew", async () => {
  const sheet = await show([
    failed(new ApiRequestError({ message: "offline" })),
    answered(CHANGES),
  ]);
  await sheet.type("Harbor lease");
  expect(sheet.container.textContent).toContain(words.deleteCheckFailed);
  expect(sheet.isOff()).toBe(true);

  await sheet.press(words.retry);
  expect(sheet.container.textContent).not.toContain(words.deleteCheckFailed);
  expect(sheet.container.textContent).toContain("Eva Nova");
  // The name typed before is still there.
  expect(sheet.isOff()).toBe(false);
});

test("changes saved meanwhile are asked about again", async () => {
  const sheet = await show([
    answered(null),
    answered({ ...CHANGES, confirmation: "second" }),
  ]);
  await sheet.type("Harbor lease");
  await sheet.press(words.delete);
  await act(async () => {
    sheet.confirmed.at(0)?.askAgain();
  });
  expect(sheet.container.textContent).toContain(words.deleteQuestionChanged);
  expect(sheet.container.textContent).toContain("Eva Nova");

  await sheet.press(words.delete);
  expect(sheet.confirmed.map(({ confirmation }) => confirmation)).toEqual([
    undefined,
    "second",
  ]);
});

test("a session refused by the check ends", async () => {
  const sheet = await show([failed(new SignedOutError({ message: "ended" }))]);
  expect(sheet.container.textContent).toBe(SIGNED_OUT);
});
