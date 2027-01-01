import { createContext, use, useState, useSyncExternalStore } from "react";

import { panic, Result } from "better-result";
import { AppState } from "react-native";

import { apiOAuthResourceUrl } from "@stll/api-contract/api-oauth-resource";
import { mobileRedirectUri } from "@stll/api-contract/mobile-client";
import type { SignInOption } from "@stll/api-contract/sign-in-options";
import { useExternalSyncEffect } from "@stll/ui/effects";

import { epochMilliseconds } from "@/connection/clock";
import type { TokenError } from "@/connection/errors";
import {
  deviceCrypto,
  deviceSessionStore,
  openDeviceAuthSession,
} from "@/connection/platform";
import {
  createDeviceSessionEnd,
  deviceSessionState,
  revokeSession,
  sourceFor,
} from "@/connection/restored-session";
import { isCurrentSessionSource } from "@/connection/session";
import type {
  AccessTokenSource,
  SessionGeneration,
} from "@/connection/session";
import { keepSignIn, signOutSession } from "@/connection/session-actions";
import { createSessionEndings } from "@/connection/session-end";
import type { BeforeSessionEnd } from "@/connection/session-end";
import type { SessionState } from "@/connection/session-state";
import { signIn as signInToServer } from "@/connection/sign-in";
import type { SignInError } from "@/connection/sign-in";
import { APP_VARIANT } from "@/env";
import { pushRegistrationFor } from "@/native/push-device";
import { stopTimerActivityUpdates } from "@/native/timer-activity-device";
import type { KeptDictationsAtSignOut } from "@/state/sign-out";

type SessionContextValue = {
  readonly state: SessionState;
  readonly signIn: (
    serverUrlInput: string,
    provider?: SignInOption,
  ) => Promise<Result<void, SignInError>>;
  /**
   * Deletes what the phone keeps for the account, dictations included, so
   * the caller says that there are none or that the person agreed
   * (`components/use-sign-out`).
   */
  readonly signOut: (
    keptDictations: KeptDictationsAtSignOut,
  ) => Promise<Result<void, TokenError>>;
  /**
   * The server refused `source`'s session; the person has to sign in again.
   * A source left over from an earlier sign-in ends nothing.
   */
  readonly end: (source: AccessTokenSource) => void;
  /**
   * Runs `handler` before any sign-out or server-ended session forgets the
   * session, at most a couple of seconds per handler; returns its removal.
   */
  readonly registerBeforeSessionEnd: (handler: BeforeSessionEnd) => () => void;
};

const SessionContext = createContext<SessionContextValue | null>(null);

export const SessionProvider = ({ children }: React.PropsWithChildren) => {
  const { read, setState, subscribe } = use(deviceSessionState);
  // The web build draws every page once without a device, so it reads too.
  const state = useSyncExternalStore(subscribe, read, read);
  const [boundary] = useState(createDeviceSessionEnd);
  const signedInSource =
    state.status === "signed-in" ? state.source : undefined;
  // The server may be another version each time the app comes back to it.
  useExternalSyncEffect(() => {
    if (signedInSource === undefined) {
      return undefined;
    }
    const { requestFields } = signedInSource;
    void requestFields.read();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        void requestFields.read();
      }
    });
    return () => {
      subscription.remove();
    };
  }, [signedInSource]);
  // Several requests can find the same session refused at once, and the
  // person can sign out meanwhile; the session ends once for all of them.
  const [endings] = useState(createSessionEndings);
  const [endFailure, setEndFailure] = useState<{
    generation: SessionGeneration;
    error: unknown;
  }>();
  if (
    endFailure !== undefined &&
    deviceSessionStore.isCurrent(endFailure.generation)
  ) {
    panic(
      "Session cleanup rejected outside its handled outcomes",
      endFailure.error,
    );
  }

  const value: SessionContextValue = {
    state,
    signIn: async (serverUrlInput, provider) => {
      const transition = deviceSessionStore.begin();
      const signedIn = await signInToServer({
        crypto: deviceCrypto,
        fetch,
        now: epochMilliseconds,
        openAuthSession: openDeviceAuthSession,
        ...(provider === undefined ? {} : { provider }),
        redirectUri: mobileRedirectUri(APP_VARIANT),
        resourceFor: apiOAuthResourceUrl,
        serverUrlInput,
        // Plain http to a simulator host is for development builds only.
        transport: { allowPlainHttp: __DEV__ },
      });
      if (Result.isError(signedIn)) {
        return Result.err(signedIn.error);
      }
      const { session, access } = signedIn.value;
      return await keepSignIn({
        store: deviceSessionStore,
        transition,
        session,
        revoke: revokeSession,
        publish: (generation) => {
          const next = {
            status: "signed-in",
            source: sourceFor({ session, initialAccess: access, generation }),
          } as const satisfies SessionState;
          setState(
            (current) =>
              deviceSessionStore.commit(generation, () => next) ?? current,
          );
        },
      });
    },
    signOut: async () => {
      const source = state.status === "signed-in" ? state.source : undefined;
      const signOut = async () =>
        await signOutSession({
          store: deviceSessionStore,
          session: source?.session(),
          beforeEnd: async (session) => {
            if (source !== undefined) {
              await stopTimerActivityUpdates(source);
              await boundary.run("signed-out", session);
              await pushRegistrationFor(source)?.end();
            }
          },
          revoke: revokeSession,
          publish: (generation) =>
            setState(
              (current) =>
                deviceSessionStore.commit(
                  generation,
                  () => ({ status: "signed-out", ended: false }) as const,
                ) ?? current,
            ),
          // The session outlived the sign-out, so a server refusal ends it.
          kept: () => {
            if (source !== undefined) {
              endings.kept(source);
              pushRegistrationFor(source)?.resume();
            }
          },
        });
      return await (source === undefined
        ? signOut()
        : endings.run(source, signOut));
    },
    end: (source) => {
      if (
        state.status !== "signed-in" ||
        !isCurrentSessionSource(state.source, source) ||
        endings.has(source)
      ) {
        return;
      }
      const session = source.session();
      if (session === undefined) {
        return;
      }
      const generation = deviceSessionStore.generation();
      const signOutAfterHandlers = async () => {
        await stopTimerActivityUpdates(source);
        await boundary.run("ended", session);
        await pushRegistrationFor(source)?.end();
        setState(
          (current) =>
            deviceSessionStore.commit(generation, () =>
              current.status === "signed-in" &&
              isCurrentSessionSource(current.source, source)
                ? ({ status: "signed-out", ended: true } as const)
                : current,
            ) ?? current,
        );
        return Result.ok(undefined);
      };
      const fail = (error: unknown) => {
        deviceSessionStore.commit(generation, () =>
          setEndFailure({ generation, error }),
        );
      };
      endings
        .run(source, signOutAfterHandlers)
        .then((outcome) => outcome.match({ err: fail, ok: () => undefined }))
        .catch(fail);
    },
    registerBeforeSessionEnd: boundary.register,
  };

  return <SessionContext value={value}>{children}</SessionContext>;
};

export const useSession = (): SessionContextValue => {
  const value = use(SessionContext);
  return value ?? panic("useSession needs a SessionProvider above it");
};
