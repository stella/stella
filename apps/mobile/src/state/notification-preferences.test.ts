import { describe, expect, test } from "bun:test";

import { NOTIFICATION_CHANNELS } from "@stll/api-contract/notification-preferences";
import type {
  NotificationChannelSet,
  NotificationPreferenceMatrix,
  NotificationPreferencesResponse,
} from "@stll/api-contract/notification-preferences";
import {
  NOTIFICATION_KIND,
  NOTIFICATION_KIND_ORDER,
} from "@stll/api-contract/notifications";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import {
  readNotificationPreferences,
  writeNotificationPreference,
} from "@/state/notification-preferences";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const ALL_ON: NotificationChannelSet = {
  in_app: true,
  push: true,
  email: true,
};

/** Every kind on every channel, with `changes` applied. */
const matrix = (
  changes: Partial<NotificationPreferenceMatrix> = {},
): NotificationPreferenceMatrix => ({
  [NOTIFICATION_KIND.MENTION]: ALL_ON,
  [NOTIFICATION_KIND.TASK_ASSIGNED]: ALL_ON,
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: ALL_ON,
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: ALL_ON,
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]: ALL_ON,
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: ALL_ON,
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]: ALL_ON,
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: ALL_ON,
  [NOTIFICATION_KIND.ANNOUNCEMENT]: ALL_ON,
  ...changes,
});

/** A signed-in phone whose server answers every request with `answer`. */
const phoneAnswering = (answer: unknown) => {
  const sent: { route: string; body: unknown }[] = [];
  const fetch: Fetch = async (input, init) => {
    sent.push({
      route: `${init?.method ?? "GET"} ${input.replace(SESSION.serverUrl, "")}`,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return Response.json(answer);
  };
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  const source = createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    generation: store.generation(),
    store,
  });
  return { fetch, sent, source };
};

describe("how each notification reaches the person", () => {
  test("reads every kind in the order the web lists them, with whether push can reach the phone", async () => {
    const emailOff = { ...ALL_ON, email: false };
    const answer = {
      preferences: matrix({ [NOTIFICATION_KIND.ANNOUNCEMENT]: emailOff }),
      pushDeviceRegistered: false,
    } satisfies NotificationPreferencesResponse;
    const { fetch, sent, source } = phoneAnswering(answer);

    const read = await readNotificationPreferences({ fetch, source });

    expect(read.isOk() && read.value).toEqual({
      rows: NOTIFICATION_KIND_ORDER.map((kind) => ({
        kind,
        channels: kind === NOTIFICATION_KIND.ANNOUNCEMENT ? emailOff : ALL_ON,
      })),
      pushDeviceRegistered: false,
    });
    expect(sent).toEqual([
      { route: "GET /v1/me/notification-preferences", body: undefined },
    ]);
  });

  test("refuses an answer that leaves out a kind instead of hiding its row", async () => {
    const { [NOTIFICATION_KIND.MENTION]: _dropped, ...rest } = matrix();
    const { fetch, source } = phoneAnswering({
      preferences: rest,
      pushDeviceRegistered: true,
    });

    const read = await readNotificationPreferences({ fetch, source });

    expect(read.isErr()).toBe(true);
  });

  test("reads an answer from a newer server, leaving out the kinds and channels this app does not know", async () => {
    const withNewChannel = { ...ALL_ON, sms: true };
    const { fetch, source } = phoneAnswering({
      preferences: {
        ...matrix({ [NOTIFICATION_KIND.MENTION]: withNewChannel }),
        invoice_overdue: ALL_ON,
      },
      pushDeviceRegistered: true,
    });

    const read = await readNotificationPreferences({ fetch, source });

    expect(read.isOk() && read.value).toEqual({
      rows: NOTIFICATION_KIND_ORDER.map((kind) => ({ kind, channels: ALL_ON })),
      pushDeviceRegistered: true,
    });
  });

  test("saves one cell and answers with what the server stored for it", async () => {
    for (const channel of NOTIFICATION_CHANNELS) {
      const stored = { ...ALL_ON, [channel]: false };
      const { fetch, sent, source } = phoneAnswering({
        preferences: matrix({ [NOTIFICATION_KIND.TASK_ASSIGNED]: stored }),
      });
      const update = {
        kind: NOTIFICATION_KIND.TASK_ASSIGNED,
        channel,
        enabled: false,
      } as const;

      const saved = await writeNotificationPreference({
        fetch,
        source,
        update,
      });

      expect(saved.isOk() && saved.value).toBe(false);
      expect(sent).toEqual([
        { route: "PATCH /v1/me/notification-preferences", body: update },
      ]);
    }
  });

  test("keeps the cell as the server stored it when that differs from the request", async () => {
    // Another device turned it back on before this answer was written.
    const { fetch, source } = phoneAnswering({ preferences: matrix() });

    const saved = await writeNotificationPreference({
      fetch,
      source,
      update: {
        kind: NOTIFICATION_KIND.MENTION,
        channel: "email",
        enabled: false,
      },
    });

    expect(saved.isOk() && saved.value).toBe(true);
  });
});
