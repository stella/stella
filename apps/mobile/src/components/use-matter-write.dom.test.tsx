import { panic, Result } from "better-result";
import { afterAll, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { ApiError } from "@/state/api-request";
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

const { act, Component } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider, useSession } =
  await import("@/connection/session-provider");
const { ChangesProvider } = await import("@/components/changes");
const { useMatterWrite } = await import("@/components/use-matter-write");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

afterAll(async () => {
  await unregisterDomEnvironment();
});

type Write = ReturnType<typeof useMatterWrite>["write"];

const Writer = ({ hold }: { hold: (write: Write) => void }) => {
  const { state } = useSession();
  return state.status === "signed-out" ? null : (
    <SignedInWriter hold={hold} source={state.source} />
  );
};

const SignedInWriter = ({
  hold,
  source,
}: {
  hold: (write: Write) => void;
  source: Parameters<typeof useMatterWrite>[0];
}) => {
  hold(useMatterWrite(source).write);
  return null;
};

/** Stands in for the app's error screen. */
class ErrorScreen extends Component<
  React.PropsWithChildren,
  { failed: boolean }
> {
  constructor(props: React.PropsWithChildren) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render(): React.ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

const mount = async () => {
  const caught: unknown[] = [];
  const root = createRoot(document.createElement("div"), {
    onCaughtError: (thrown) => {
      caught.push(thrown);
    },
  });
  const writes: Write[] = [];
  await act(async () => {
    root.render(
      <SessionProvider>
        <ChangesProvider>
          <ErrorScreen>
            <Writer
              hold={(write) => {
                writes.push(write);
              }}
            />
          </ErrorScreen>
        </ChangesProvider>
      </SessionProvider>,
    );
  });
  return { caught, root, writes };
};

test("a change that fails unexpectedly does not block the next one", async () => {
  const { caught, root, writes } = await mount();
  const write = writes.at(-1) ?? panic("Nobody is signed in");
  const failure = new TypeError("The answer could not be read");
  await act(async () => {
    write(
      async () => await Promise.reject<Result<string, ApiError>>(failure),
      () => undefined,
    );
  });
  expect(caught).toEqual([failure]);

  const saved: string[] = [];
  await act(async () => {
    write(
      async () => await Promise.resolve(Result.ok("saved")),
      (value) => {
        saved.push(value);
      },
    );
  });
  expect(saved).toEqual(["saved"]);
  await act(async () => {
    root.unmount();
  });
});

test("a second tap before the first is drawn sends nothing", async () => {
  const { root, writes } = await mount();
  const answers: (() => void)[] = [];
  const saved: string[] = [];
  const tap = () => {
    const write = writes.at(-1) ?? panic("Nobody is signed in");
    write(
      async () => {
        const { promise, resolve } = Promise.withResolvers<undefined>();
        answers.push(() => resolve(undefined));
        await promise;
        return Result.ok("saved");
      },
      (value) => {
        saved.push(value);
      },
    );
  };

  await act(async () => {
    tap();
    tap();
  });
  expect(answers).toHaveLength(1);
  await act(async () => {
    answers.at(0)?.();
  });
  expect(saved).toEqual(["saved"]);

  // Once it is saved, the next change goes out.
  await act(async () => {
    tap();
  });
  expect(answers).toHaveLength(2);
  await act(async () => {
    answers.at(1)?.();
    root.unmount();
  });
});
