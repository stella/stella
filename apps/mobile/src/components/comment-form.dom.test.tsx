import { Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { SignedOutError } from "@/connection/errors";
import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import type { AccessTokenSource, StoredSession } from "@/connection/session";
import { ApiRequestError } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import type { CommentPerson } from "@/state/comments";
import { device } from "@/test-support/device-modules";
import { press } from "@/test-support/press";

registerDomEnvironment({ url: "http://localhost:3000/" });

const SESSION: StoredSession = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.test",
  issuer: "https://stella.example.test",
  tokenEndpoint: "https://stella.example.test/oauth2/token",
  clientId: "client-1",
  resource: "https://stella.example.test/v1",
  refreshToken: "refresh-1",
  userId: "user-1",
};
device.session = SESSION;

/** A source of a test's own. The app's session is one per process, so once a
 *  test ends it, every later one finds it ended. */
const ownSource = () => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch: async () => new Response(null, { status: 500 }),
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
};

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider, useSession } =
  await import("@/connection/session-provider");
const { CommentForm } = await import("@/components/comment-form");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const EVA: CommentPerson = {
  userId: "user-2",
  name: "Eva Nova",
  email: "eva@example.test",
  image: null,
};
const SIGNED_OUT = "Signed out";
const DRAFT = "Please check this, @Ev";

type Read = Result<CommentPerson[], ApiError>;

/** The box with a mention being typed, over reads that answer in turn. */
const Form = ({
  own,
  reads,
}: {
  /** Leave out to read with the app's session. */
  own?: AccessTokenSource | undefined;
  reads: Promise<Read>[];
}) => {
  const { state } = useSession();
  const [asked, setAsked] = useState(0);
  const load = reads[asked];
  if (load === undefined) {
    throw new TypeError("The people were read once too often");
  }
  const appSource = state.status === "signed-in" ? state.source : undefined;
  const source = own ?? appSource;
  if (source === undefined) {
    return SIGNED_OUT;
  }
  return (
    <CommentForm
      initial={{ body: DRAFT, mentions: [] }}
      label="Comment"
      onSaved={() => undefined}
      people={{
        load,
        reload: () => {
          setAsked((current) => current + 1);
        },
      }}
      save={async () => Result.ok(undefined)}
      source={source}
      submitLabel="Send"
    />
  );
};

let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const show = async (reads: Promise<Read>[], own?: AccessTokenSource) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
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
          <Form own={own} reads={reads} />
        </SessionProvider>
      </IntlProvider>,
    );
  });
  return container;
};

test("people who did not load are read again in place, and the draft stays", async () => {
  const second = Promise.withResolvers<Read>();
  const container = await show(
    [
      Promise.resolve(Result.err(new ApiRequestError({ message: "offline" }))),
      second.promise,
    ],
    ownSource(),
  );
  const box = container.querySelector("textarea");
  expect(container.textContent).toContain(messages.tasks.comments.peopleFailed);

  const retry = [...container.querySelectorAll("button")].find(
    ({ textContent }) => textContent === messages.tasks.retry,
  );
  await act(async () => {
    press(retry);
  });
  // Still the same box while the people are on their way.
  expect(container.querySelector("textarea")).toBe(box);
  expect(box?.value).toBe(DRAFT);

  await act(async () => {
    second.resolve(Result.ok([EVA]));
  });
  expect(container.textContent).toContain("Eva Nova");
  expect(container.textContent).not.toContain(
    messages.tasks.comments.peopleFailed,
  );
  expect(container.querySelector("textarea")).toBe(box);
  expect(box?.value).toBe(DRAFT);
});

test("a session refused while the people are read ends, with nothing to try again", async () => {
  const container = await show([
    Promise.resolve(Result.err(new SignedOutError({ message: "ended" }))),
  ]);
  expect(container.textContent).toBe(SIGNED_OUT);
});
