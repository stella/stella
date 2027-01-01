import { afterAll, beforeEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

// Before the app's modules: what only a phone has.
import "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const previousFetch = globalThis.fetch;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider, useSession } =
  await import("@/connection/session-provider");
const { signInForTest } = await import("@/test-support/sign-in");

type Session = ReturnType<typeof useSession>;

beforeEach(signInForTest);
afterAll(async () => {
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

test("a sign-out asked for one sign-in leaves the next one alone", async () => {
  const drawn: Session[] = [];
  const Holder = ({ hold }: { hold: (session: Session) => void }) => {
    hold(useSession());
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <SessionProvider>
        <Holder
          hold={(session) => {
            drawn.push(session);
          }}
        />
      </SessionProvider>,
    );
    await Promise.resolve();
  });
  // Asked in Settings, and not answered yet.
  const asked = drawn.at(-1);
  expect(asked?.state.status).toBe("signed-in");
  const ended: string[] = [];
  asked?.registerBeforeSessionEnd(async (reason) => {
    ended.push(reason);
    await Promise.resolve();
  });

  // Meanwhile the lock screen's sign-out goes through, and someone signs in.
  await act(async () => {
    await drawn.at(-1)?.signOut("agreed");
  });
  expect(drawn.at(-1)?.state.status).toBe("signed-out");
  await signInForTest();
  expect(drawn.at(-1)?.state.status).toBe("signed-in");

  await act(async () => {
    await asked?.signOut("agreed");
  });
  expect(drawn.at(-1)?.state.status).toBe("signed-in");
  // What the phone keeps was forgotten once, for the one who left.
  expect(ended).toEqual(["signed-out"]);
  act(() => {
    root.unmount();
  });
});
