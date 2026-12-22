import { Result } from "better-result";
import * as v from "valibot";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

/** The person's own devices that the server sends notifications to. */
const PUSH_DEVICES_PATH = "/v1/me/push-devices";

/** Which APNs gateway serves a build: Xcode-signed development builds get sandbox tokens. */
type ApsEnvironment = "sandbox" | "production";

type PushDevice = {
  /** The APNs device token, as hex. */
  readonly token: string;
  readonly environment: ApsEnvironment;
  readonly bundleId: string;
  readonly appVersion: string;
  /** The language the alerts are written in. */
  readonly locale: string;
};

/** This phone as an alert address, whatever language the app is in. */
export type PushAddress = Omit<PushDevice, "locale">;

/**
 * Tells the server this phone takes the person's notifications, or that it
 * still does: registering again refreshes the device rather than adding one.
 */
const registerPushDevice = async ({
  device,
  fetch,
  source,
}: {
  readonly device: PushDevice;
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        body: { ...device, platform: "ios" },
        fetch,
        method: "PUT",
        path: PUSH_DEVICES_PATH,
        schema: v.unknown(),
        source,
      }),
    );
    return Result.ok(undefined);
  });

/** Stops the server sending to this phone, as the person signs out. */
const unregisterPushDevice = async ({
  fetch,
  source,
  token,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly token: string;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        fetch,
        method: "DELETE",
        path: `${PUSH_DEVICES_PATH}/${encodeURIComponent(token)}`,
        schema: v.unknown(),
        source,
      }),
    );
    return Result.ok(undefined);
  });

/**
 * The one owner of whether the server alerts this phone for a sign-in: it
 * alone sends the registration and its removal, one at a time.
 *
 * Started, it registers the phone in the app's language, asking the person's
 * leave, and tries again each time the app comes back to the front until
 * that worked. A return during an attempt that then fails counts, and so
 * does a language changed meanwhile. Ended, it starts no registration, waits
 * for one already sent, and only then removes the phone, so a signed-out
 * phone is not registered again.
 */
export const createPushRegistration = ({
  currentDevice,
  fetch,
  source,
}: {
  /** This phone, or null without the person's leave or a device token. */
  readonly currentDevice: (options: {
    readonly ask: boolean;
  }) => Promise<PushAddress | null>;
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
}) => {
  let phase: "active" | "ended" = "active";
  /** The app's language, or null while nothing asks for a registration. */
  let locale: string | null = null;
  /** The language the server last confirmed. */
  let registeredLocale: string | null = null;
  /** The token last sent, which removing the phone must name. */
  let sentToken: string | undefined;
  let writing: Promise<Result<void, ApiError>> | undefined;
  let attempts: "idle" | "running" | "again" = "idle";

  /** The language to register in, or null when there is nothing to do. */
  const wanted = (): string | null =>
    phase === "active" && locale !== registeredLocale ? locale : null;

  const findDevice = async (ask: boolean): Promise<PushAddress | null> =>
    (
      await Result.tryPromise(async () => await currentDevice({ ask }))
    ).unwrapOr(null);

  const attempt = async (ask: boolean) => {
    const device = await findDevice(ask);
    // Read after the lookup: it can outlast the sign-in or the language.
    const target = wanted();
    if (device === null || target === null) {
      return;
    }
    sentToken = device.token;
    // Unknown until answered: a lost answer can hide a stored registration.
    registeredLocale = null;
    writing = registerPushDevice({
      device: { ...device, locale: target },
      fetch,
      source,
    });
    const written = await writing;
    if (written.isOk()) {
      registeredLocale = target;
    }
  };

  const run = async (ask: boolean): Promise<void> => {
    if (attempts !== "idle") {
      attempts = "again";
      return;
    }
    if (wanted() === null) {
      return;
    }
    attempts = "running";
    await attempt(ask);
    const again = isAgain(attempts);
    attempts = "idle";
    if (again) {
      await run(false);
    }
  };

  return {
    /** Keeps the phone registered in `locale`; returns how to stop. */
    start: ({
      locale: next,
      onForeground,
    }: {
      readonly locale: string;
      /** Calls back when the app comes to the front; returns how to stop. */
      readonly onForeground: (listener: () => void) => () => void;
    }): (() => void) => {
      locale = next;
      void run(true);
      const stopListening = onForeground(() => {
        void run(false);
      });
      return () => {
        stopListening();
        locale = null;
      };
    },
    /** The sign-in is ending: removes the phone, best effort. */
    end: async (): Promise<void> => {
      phase = "ended";
      await writing;
      const token = sentToken ?? (await findDevice(false))?.token;
      if (token !== undefined) {
        (await unregisterPushDevice({ fetch, source, token })).unwrapOr(
          undefined,
        );
      }
      registeredLocale = null;
    },
    /** The sign-out did not go through, so the phone registers again. */
    resume: (): void => {
      phase = "active";
      void run(false);
    },
  };
};

export type PushRegistration = ReturnType<typeof createPushRegistration>;

/** Read through a parameter, since attempts change it across an await. */
const isAgain = (attempts: "idle" | "running" | "again"): boolean =>
  attempts === "again";
