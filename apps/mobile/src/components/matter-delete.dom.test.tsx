import { Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { stripDirectionalControls } from "@stll/ui/bidi-text";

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

device.copy = async () => await Promise.resolve();

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider, useSession } =
  await import("@/connection/session-provider");
const { MatterDelete } = await import("@/components/matter-delete");
const { Sheet: SheetRoot } = await import("@stll/ui/sheet");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const words = messages.matterDelete;
const { delete: DELETE, retry: RETRY } = messages.matterInfo;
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
  name,
  reads,
}: {
  confirmed: Confirmed[];
  name: string;
  reads: Read[];
}) => {
  const { state } = useSession();
  if (state.status === "signed-out") {
    return SIGNED_OUT;
  }
  return (
    <SheetRoot open>
      <MatterDelete
        matterName={name}
        onBack={undefined}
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
    </SheetRoot>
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

const show = async (reads: Read[], name = "Harbor lease") => {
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
  const draw = async (shown: string) => {
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <SessionProvider>
            <Sheet confirmed={confirmed} name={shown} reads={reads} />
          </SessionProvider>
        </IntlProvider>,
      );
    });
  };
  await draw(name);
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (element) =>
        element.textContent === label ||
        v.is(
          v.object({ accessibilityLabel: v.literal(label) }),
          handlersOf(element),
        ),
    );
  return {
    confirmed,
    container,
    has: (label: string) => button(label) !== undefined,
    rename: draw,
    isOff: () =>
      v.parse(
        v.object({ disabled: v.optional(v.boolean(), false) }),
        handlersOf(button(DELETE)),
      ).disabled,
    shown: () => stripDirectionalControls(container.textContent),
    /** Presses the line that leaves names out. */
    unfold: async () => {
      const line = [...container.querySelectorAll("*")].find((element) =>
        v.is(
          v.object({ accessibilityState: v.object({ expanded: v.boolean() }) }),
          handlersOf(element),
        ),
      );
      await act(async () => {
        v.parse(
          v.object({ onPress: v.function() }),
          handlersOf(line),
        ).onPress();
      });
    },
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

test("the name is copied and pasted, and copying alone deletes nothing", async () => {
  let clipboard = "";
  device.copy = async (text) => {
    clipboard = text;
    await Promise.resolve();
  };
  const sheet = await show([answered(null)]);
  const field = sheet.container.querySelector("input");
  expect(document.activeElement === field).toBe(true);
  // A tap elsewhere takes the focus away.
  field?.blur();
  expect(document.activeElement === field).toBe(false);
  device.announced.length = 0;
  await sheet.press(words.copyName);

  expect(clipboard).toBe("Harbor lease");
  expect(document.activeElement === field).toBe(true);
  expect(device.announced).toEqual([messages.quickDictation.copied]);
  expect(sheet.isOff()).toBe(true);
  expect(sheet.confirmed).toEqual([]);

  // Only the beginning of the name is not the name.
  await sheet.type("Harbor");
  expect(sheet.isOff()).toBe(true);
  await sheet.type(clipboard);
  expect(sheet.isOff()).toBe(false);
});

test.each(["Harbor  lease", " Harbor lease ", "Harbor\r\nlease"])(
  "a pasted copy of %j confirms it",
  async (name) => {
    let clipboard = "";
    device.copy = async (text) => {
      clipboard = text;
      await Promise.resolve();
    };
    const sheet = await show([answered(null)], name);
    await sheet.press(words.copyName);
    // A one-line field keeps no line break, whatever is pasted.
    expect(clipboard).not.toMatch(/[\r\n]/u);
    await sheet.type(clipboard);
    expect(sheet.isOff()).toBe(false);
  },
);

test.each([
  ["Harbor lease", "\u2068Harbor lease\u2069"],
  ["\u2067Harbor lease\u2069", "Harbor lease"],
])(
  "the name %j is confirmed by %j, which reads the same",
  async (name, typed) => {
    const sheet = await show([answered(null)], name);
    await sheet.type(typed);
    expect(sheet.isOff()).toBe(false);
  },
);

test("a matter renamed meanwhile is not shown as copied", async () => {
  const { copied } = messages.quickDictation;
  const { copyName: copy } = words;
  device.copy = async () => await Promise.resolve();
  const sheet = await show([answered(null)]);
  await sheet.press(copy);
  expect(sheet.has(copied)).toBe(true);

  await sheet.rename("Quay lease");
  expect(sheet.has(copied)).toBe(false);
  expect(sheet.has(copy)).toBe(true);
});

test("a copy the phone refuses is said, and the name can be typed", async () => {
  device.copy = async () =>
    await Promise.reject(new TypeError("The clipboard is locked"));
  const sheet = await show([answered(null)]);
  await sheet.press(words.copyName);

  expect(sheet.container.textContent).toContain(
    messages.quickDictation.copyFailed,
  );
  await sheet.type("Harbor lease");
  expect(sheet.isOff()).toBe(false);
});

test("waits for the answer, names whose changes go and passes the yes on", async () => {
  const answer = Promise.withResolvers<Awaited<Read>>();
  const sheet = await show([answer.promise]);
  await sheet.type("Harbor lease");
  expect(sheet.shown()).toContain(words.checking);
  expect(sheet.isOff()).toBe(true);

  await act(async () => {
    answer.resolve(Result.ok(CHANGES));
  });
  expect(sheet.shown()).not.toContain(words.checking);
  expect(sheet.shown()).toContain(
    "Unpublished changes will be deleted too: Eva Nova",
  );
  expect(sheet.isOff()).toBe(false);

  await sheet.press(DELETE);
  expect(sheet.confirmed.map(({ confirmation }) => confirmation)).toEqual([
    "first",
  ]);
});

test("without changes only the general sentence stands there", async () => {
  const sheet = await show([answered(null)]);
  expect(sheet.shown()).toBe(
    [
      "Delete matter “Harbor lease”?",
      messages.common.cannotBeUndone,
      words.typeName,
      messages.matterInfo.cancel,
      DELETE,
    ].join(""),
  );
  expect(sheet.isOff()).toBe(true);

  await sheet.type("Harbor lease");
  await sheet.press(DELETE);
  expect(sheet.confirmed.map(({ confirmation }) => confirmation)).toEqual([
    undefined,
  ]);
});

test.each([
  [
    { own: true, names: [], others: 0 },
    "Your unpublished changes will be deleted too.",
  ],
  [
    { own: false, names: [], others: 1 },
    "Unpublished changes by 1 other person will be deleted too.",
  ],
  [
    { own: false, names: ["Eva Nova", "Jan Novak", "Petr Dlouhy"], others: 0 },
    "Unpublished changes will be deleted too: Eva Nova, Jan Novak, Petr Dlouhy",
  ],
])("%j is one line", async (lost, line) => {
  const sheet = await show([answered({ ...CHANGES, lost })]);
  expect(sheet.shown()).toContain(
    `${messages.common.cannotBeUndone}${line}${words.typeName}`,
  );
});

test("two are named, and a press names the rest in the same place", async () => {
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
  expect(sheet.shown()).toContain(
    "Unpublished changes will be deleted too: yours, Eva Nova and 5 more",
  );
  await sheet.unfold();
  expect(sheet.shown()).toContain(
    "deleted too: yours, Eva Nova, Jan Novak, Petr Dlouhy and 3 more",
  );
});

test("a failed check keeps the deletion off, says why, and asks anew", async () => {
  const sheet = await show([
    failed(new ApiRequestError({ message: "offline" })),
    answered(CHANGES),
  ]);
  await sheet.type("Harbor lease");
  expect(sheet.shown()).toContain(words.checkFailed);
  expect(sheet.isOff()).toBe(true);

  await sheet.press(RETRY);
  expect(sheet.shown()).not.toContain(words.checkFailed);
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
  await sheet.press(DELETE);
  expect(sheet.shown()).not.toContain(words.changed);
  device.announced.length = 0;
  await act(async () => {
    sheet.confirmed.at(0)?.askAgain();
  });
  // Right before the buttons, and said aloud.
  expect(sheet.shown()).toContain(
    `${words.typeName}${words.changed}${messages.matterInfo.cancel}`,
  );
  expect(device.announced).toEqual([words.changed]);
  expect(sheet.shown()).toContain("Eva Nova");

  await sheet.press(DELETE);
  expect(sheet.confirmed.map(({ confirmation }) => confirmation)).toEqual([
    undefined,
    "second",
  ]);
});

test("when nobody has changes left it does not speak of a list", async () => {
  const sheet = await show([answered(CHANGES), answered(null)]);
  await sheet.type("Harbor lease");
  await sheet.press(DELETE);
  device.announced.length = 0;
  await act(async () => {
    sheet.confirmed.at(0)?.askAgain();
  });
  expect(sheet.shown()).toContain(words.changedToNobody);
  expect(device.announced).toEqual([words.changedToNobody]);
});

test("after a refusal a check that fails first still tells of the change", async () => {
  const sheet = await show([
    answered(CHANGES),
    failed(new ApiRequestError({ message: "offline" })),
    answered(null),
  ]);
  await sheet.type("Harbor lease");
  await sheet.press(DELETE);
  device.announced.length = 0;
  await act(async () => {
    sheet.confirmed.at(0)?.askAgain();
  });
  expect(sheet.shown()).toContain(words.checkFailed);
  expect(device.announced).toEqual([]);

  await sheet.press(RETRY);
  expect(sheet.shown()).toContain(words.changedToNobody);
  expect(device.announced).toEqual([words.changedToNobody]);
});

test("a question closed before the answer says nothing any more", async () => {
  const late = Promise.withResolvers<Awaited<Read>>();
  const sheet = await show([answered(CHANGES), late.promise]);
  await sheet.type("Harbor lease");
  await sheet.press(DELETE);
  await act(async () => {
    sheet.confirmed.at(0)?.askAgain();
  });
  device.announced.length = 0;
  await unmount();
  unmount = async () => undefined;
  await act(async () => {
    late.resolve(Result.ok(null));
    await late.promise;
  });
  expect(device.announced).toEqual([]);
});

test("the field takes the focus once the answer stands there, if all of it fits", async () => {
  const first = Promise.withResolvers<Awaited<Read>>();
  const sheet = await show([first.promise]);
  const field = sheet.container.querySelector("input");
  // Measured now, the question would still be without its people.
  expect(document.activeElement === field).toBe(false);
  await act(async () => {
    first.resolve(Result.ok(CHANGES));
    await first.promise;
  });
  expect(document.activeElement === field).toBe(true);
});

test.each([
  ["taller than the room above the keyboard", 700],
  ["that could not be measured", 0],
])("a question %s stays at its title", async (_why, tall) => {
  const usual = device.viewHeight;
  device.viewHeight = tall;
  const sheet = await show([answered(CHANGES)]);
  device.viewHeight = usual;
  expect(sheet.shown()).toContain("Eva Nova");
  expect(
    document.activeElement === sheet.container.querySelector("input"),
  ).toBe(false);
});

test("a session refused by the check ends", async () => {
  const sheet = await show([failed(new SignedOutError({ message: "ended" }))]);
  expect(sheet.container.textContent).toBe(SIGNED_OUT);
});
