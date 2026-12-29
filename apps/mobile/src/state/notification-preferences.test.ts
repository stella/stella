import { describe, expect, test } from "bun:test";

import { NOTIFICATION_CHANNELS } from "@stll/api-contract/notification-preferences";
import type {
  NotificationChannelSet,
  NotificationPreferenceMatrix,
  NotificationPreferencesResponse,
} from "@stll/api-contract/notification-preferences";
import {
  listedNotificationKinds,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import {
  createNotificationPreferencesStore,
  readNotificationPreferences,
  writeNotificationPreference,
} from "@/state/notification-preferences";
import type { NotificationPreferencesView } from "@/state/notification-preferences";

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

/** Without the kinds of the Inbox, which the phone does not have. */
const PHONE_KINDS = listedNotificationKinds({ inbox: false });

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
  [NOTIFICATION_KIND.COMMENT]: ALL_ON,
  [NOTIFICATION_KIND.CHAT_COMMENT]: ALL_ON,
  [NOTIFICATION_KIND.CHAT_SHARED]: ALL_ON,
  [NOTIFICATION_KIND.TASK_ASSIGNED]: ALL_ON,
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: ALL_ON,
  [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: ALL_ON,
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: ALL_ON,
  [NOTIFICATION_KIND.REQUEST_DECLINED]: ALL_ON,
  [NOTIFICATION_KIND.REQUEST_REOPENED]: ALL_ON,
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: ALL_ON,
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: ALL_ON,
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: ALL_ON,
  [NOTIFICATION_KIND.DRAFT_KEPT]: ALL_ON,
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
    const off = { in_app: false, push: false, email: false };
    const answer = {
      preferences: {
        ...matrix({ [NOTIFICATION_KIND.ANNOUNCEMENT]: emailOff }),
        // The server answers retired kinds too; no row shows them.
        flow_run_completed: off,
        flow_run_failed: off,
        flow_run_awaiting_approval: off,
      },
      pushDeviceRegistered: false,
    } satisfies NotificationPreferencesResponse;
    const { fetch, sent, source } = phoneAnswering(answer);

    const read = await readNotificationPreferences({ fetch, source });

    expect(read.isOk() && read.value).toEqual({
      rows: PHONE_KINDS.map((kind) => ({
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

  test("reads an answer from a server that predates comments, the Inbox and kept drafts, leaving out their rows", async () => {
    const {
      [NOTIFICATION_KIND.COMMENT]: _comment,
      [NOTIFICATION_KIND.CHAT_COMMENT]: _chatComment,
      [NOTIFICATION_KIND.CHAT_SHARED]: _chatShared,
      [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: _passedOn,
      [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: _refused,
      [NOTIFICATION_KIND.REQUEST_ACCEPTED]: _accepted,
      [NOTIFICATION_KIND.REQUEST_DECLINED]: _declined,
      [NOTIFICATION_KIND.REQUEST_REOPENED]: _reopened,
      [NOTIFICATION_KIND.DRAFT_KEPT]: _draftKept,
      ...older
    } = matrix();
    const { fetch, source } = phoneAnswering({
      preferences: older,
      pushDeviceRegistered: true,
    });

    const read = await readNotificationPreferences({ fetch, source });

    expect(read.isOk() && read.value.rows.map(({ kind }) => kind)).toEqual(
      PHONE_KINDS.filter((kind) => Object.hasOwn(older, kind)),
    );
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
      rows: PHONE_KINDS.map((kind) => ({ kind, channels: ALL_ON })),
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

type Sent = { readonly route: string; readonly body: unknown };

/**
 * A signed-in phone whose server answers each request with the next reply
 * the test scripts, so a test decides when, and whether, an answer arrives.
 */
const scriptedPhone = () => {
  const sent: Sent[] = [];
  const replies: ((request: Sent) => Promise<Response>)[] = [];
  const fetch: Fetch = async (input, init) => {
    const request = {
      route: `${init?.method ?? "GET"} ${input.replace(SESSION.serverUrl, "")}`,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    sent.push(request);
    const reply = replies.shift();
    if (reply === undefined) {
      throw new Error(`No reply scripted for ${request.route}`);
    }
    return await reply(request);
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
  return {
    sent,
    /** Answers the next request with `body`. */
    answer: (body: unknown, status = 200) => {
      replies.push(async () => Response.json(body, { status }));
    },
    /** Answers the next request when the returned function is called. */
    hold: (body: unknown) => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      replies.push(async () => {
        await promise;
        return Response.json(body);
      });
      return () => {
        resolve(undefined);
      };
    },
    /** The next request gets no answer: the connection drops. */
    drop: () => {
      replies.push(async () => {
        throw new TypeError("Network request failed");
      });
    },
    preferences: createNotificationPreferencesStore({ fetch, source }),
  };
};

const PATCH = "PATCH /v1/me/notification-preferences";
const GET = "GET /v1/me/notification-preferences";

const refusalOf = (view: NotificationPreferencesView) =>
  view.status === "ready"
    ? view.notices.find((notice) => notice.kind === "refused")?.error
    : undefined;

/** What the settings show besides the switches themselves. */
const notices = (view: NotificationPreferencesView) => {
  if (view.status !== "ready") {
    return undefined;
  }
  const error = refusalOf(view);
  return {
    refused:
      error?._tag === "ApiRequestError"
        ? (error.status ?? "no answer")
        : (error?._tag ?? null),
    reload: view.notices.some(({ kind }) => kind === "unconfirmed"),
    saving: [...view.saving],
    unconfirmed: [...view.unconfirmed],
  };
};

const mentionEmail = (view: NotificationPreferencesView) =>
  view.status === "ready"
    ? view.rows.find(({ kind }) => kind === NOTIFICATION_KIND.MENTION)?.channels
        .email
    : undefined;

const stored = (changes: Partial<NotificationPreferenceMatrix> = {}) => ({
  preferences: matrix(changes),
  pushDeviceRegistered: true,
});

const EMAIL_OFF = { ...ALL_ON, email: false };

/** Turns mention emails off with no answer and nothing to read back. */
const leaveMentionEmailUnconfirmed = async (
  phone: ReturnType<typeof scriptedPhone>,
) => {
  phone.answer(stored());
  await phone.preferences.refresh();
  phone.drop();
  phone.drop();
  await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", false);
};

describe("the phone's notification switches", () => {
  test("a refused save puts the switch back and says why", async () => {
    const phone = scriptedPhone();
    phone.answer(stored());
    await phone.preferences.refresh();
    phone.answer({ message: "Not allowed" }, 403);

    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", false);

    const view = phone.preferences.read();
    expect(mentionEmail(view)).toBe(true);
    expect(notices(view)).toEqual({
      refused: 403,
      reload: false,
      saving: [],
      unconfirmed: [],
    });
    expect(phone.sent.map(({ route }) => route)).toEqual([GET, PATCH]);
  });

  test("a save refused for missing two-factor setup puts the switch back and says so", async () => {
    const phone = scriptedPhone();
    phone.answer(stored());
    await phone.preferences.refresh();
    phone.answer(
      { message: "Set up two-factor", code: TWO_FACTOR_SETUP_REQUIRED_CODE },
      403,
    );

    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", false);

    const view = phone.preferences.read();
    expect(mentionEmail(view)).toBe(true);
    const refusal = refusalOf(view);
    expect(refusal?._tag === "ApiRequestError" && refusal.code).toBe(
      TWO_FACTOR_SETUP_REQUIRED_CODE,
    );
  });

  test("a save whose answer is lost shows what the server stored, read back", async () => {
    const phone = scriptedPhone();
    phone.answer(stored());
    await phone.preferences.refresh();
    // The server stored the change, but its answer never arrived.
    phone.drop();
    phone.answer(stored({ [NOTIFICATION_KIND.MENTION]: EMAIL_OFF }));

    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", false);

    const view = phone.preferences.read();
    expect(mentionEmail(view)).toBe(false);
    expect(notices(view)).toEqual({
      refused: null,
      reload: false,
      saving: [],
      unconfirmed: [],
    });
    expect(phone.sent.map(({ route }) => route)).toEqual([GET, PATCH, GET]);
  });

  test.each([
    { answer: "none", status: undefined },
    { answer: "a proxy's 502", status: 502 },
    { answer: "a proxy's 504", status: 504 },
  ])(
    "a lost save not stored yet stays unconfirmed, since it may still land ($answer)",
    async ({ status }) => {
      const phone = scriptedPhone();
      phone.answer(stored());
      await phone.preferences.refresh();
      if (status === undefined) {
        phone.drop();
      } else {
        phone.answer({}, status);
      }
      // Read back while the server is still saving: the old value.
      phone.answer(stored());

      await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", false);

      const view = phone.preferences.read();
      expect(mentionEmail(view)).toBe(true);
      expect(notices(view)).toEqual({
        refused: null,
        reload: true,
        saving: [],
        unconfirmed: ["mention:email"],
      });

      // The save lands afterwards, and reloading shows it.
      phone.answer(stored({ [NOTIFICATION_KIND.MENTION]: EMAIL_OFF }));
      await phone.preferences.refresh();
      const reloaded = phone.preferences.read();
      expect(mentionEmail(reloaded)).toBe(false);
      expect(notices(reloaded)?.unconfirmed).toEqual([]);
    },
  );

  test("a save the server failed goes back once a read shows it was not stored", async () => {
    const phone = scriptedPhone();
    phone.answer(stored());
    await phone.preferences.refresh();
    phone.answer({ message: "Could not be saved" }, 503);
    phone.answer(stored());

    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", false);

    const view = phone.preferences.read();
    expect(mentionEmail(view)).toBe(true);
    expect(notices(view)).toEqual({
      refused: 503,
      reload: false,
      saving: [],
      unconfirmed: [],
    });
  });

  test.each([
    { outcome: "stored", status: 200, refused: null },
    { outcome: "refused", status: 403, refused: 403 },
  ])(
    "another switch's $outcome save leaves an unconfirmed switch unconfirmed",
    async ({ refused, status }) => {
      const phone = scriptedPhone();
      await leaveMentionEmailUnconfirmed(phone);
      phone.answer(
        stored({ [NOTIFICATION_KIND.TASK_ASSIGNED]: EMAIL_OFF }),
        status,
      );

      const saving = phone.preferences.toggle(
        NOTIFICATION_KIND.TASK_ASSIGNED,
        "email",
        false,
      );
      expect(notices(phone.preferences.read())).toEqual({
        refused: null,
        reload: true,
        saving: ["task_assigned:email"],
        unconfirmed: ["mention:email"],
      });
      await saving;

      expect(notices(phone.preferences.read())).toEqual({
        refused,
        reload: true,
        saving: [],
        unconfirmed: ["mention:email"],
      });
    },
  );

  test("a refused change to an unconfirmed switch shows what the server holds, not the unchecked value", async () => {
    const phone = scriptedPhone();
    await leaveMentionEmailUnconfirmed(phone);
    expect(mentionEmail(phone.preferences.read())).toBe(false);
    // The first save was never stored; turning the switch back on is refused.
    phone.answer({ message: "Not allowed" }, 403);
    phone.answer(stored());

    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", true);

    const view = phone.preferences.read();
    expect(
      view.status === "ready"
        ? view.notices.find((notice) => notice.kind === "refused")?.cell
        : undefined,
    ).toBe("mention:email");
    expect(mentionEmail(view)).toBe(true);
    expect(notices(view)).toEqual({
      refused: 403,
      reload: false,
      saving: [],
      unconfirmed: [],
    });
  });

  test("a refused change to an unconfirmed switch stays unconfirmed when it cannot be read back", async () => {
    const phone = scriptedPhone();
    await leaveMentionEmailUnconfirmed(phone);
    phone.answer({ message: "Not allowed" }, 403);
    phone.drop();

    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", true);

    const view = phone.preferences.read();
    expect(mentionEmail(view)).toBe(false);
    expect(notices(view)).toEqual({
      refused: 403,
      reload: true,
      saving: [],
      unconfirmed: ["mention:email"],
    });
  });

  test("a read sent before a refusal does not take its explanation away", async () => {
    const phone = scriptedPhone();
    phone.answer(stored());
    await phone.preferences.refresh();
    const answerRead = phone.hold(stored());
    const reading = phone.preferences.refresh();
    phone.answer({ message: "Not allowed" }, 403);
    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", false);

    answerRead();
    await reading;
    expect(notices(phone.preferences.read())?.refused).toBe(403);

    // The next reading starts afresh.
    phone.answer(stored());
    await phone.preferences.refresh();
    expect(notices(phone.preferences.read())?.refused).toBeNull();
  });

  test("a lost save that cannot be read back is marked unconfirmed, not guessed", async () => {
    const phone = scriptedPhone();
    phone.answer(stored());
    await phone.preferences.refresh();
    phone.drop();
    phone.drop();

    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", false);

    const view = phone.preferences.read();
    expect(mentionEmail(view)).toBe(false);
    expect(notices(view)).toEqual({
      refused: null,
      reload: true,
      saving: [],
      unconfirmed: ["mention:email"],
    });

    // Reading again settles it with what the server holds.
    phone.answer(stored({ [NOTIFICATION_KIND.MENTION]: EMAIL_OFF }));
    await phone.preferences.refresh();
    const settled = phone.preferences.read();
    expect(mentionEmail(settled)).toBe(false);
    expect(notices(settled)).toEqual({
      refused: null,
      reload: false,
      saving: [],
      unconfirmed: [],
    });
  });

  test("closing and reopening the sheet during a save keeps the save, its lock and its value", async () => {
    const phone = scriptedPhone();
    phone.answer(stored());
    await phone.preferences.refresh();
    const answerSave = phone.hold(
      stored({ [NOTIFICATION_KIND.MENTION]: EMAIL_OFF }),
    );
    const saving = phone.preferences.toggle(
      NOTIFICATION_KIND.MENTION,
      "email",
      false,
    );

    // Reopened: the read answers before the save is stored.
    phone.answer(stored());
    await phone.preferences.refresh();
    const reopened = phone.preferences.read();
    expect(mentionEmail(reopened)).toBe(false);
    expect(reopened.status === "ready" && [...reopened.saving]).toEqual([
      "mention:email",
    ]);

    // A second tap on the same switch while it saves sends nothing.
    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", true);
    expect(phone.sent.filter(({ route }) => route === PATCH)).toHaveLength(1);

    answerSave();
    await saving;
    const saved = phone.preferences.read();
    expect(mentionEmail(saved)).toBe(false);
    expect(saved.status === "ready" && saved.saving.size).toBe(0);
  });

  test("a read sent before a save finished does not undo it", async () => {
    const phone = scriptedPhone();
    phone.answer(stored());
    await phone.preferences.refresh();
    const answerRead = phone.hold(stored());
    const reading = phone.preferences.refresh();
    phone.answer(stored({ [NOTIFICATION_KIND.MENTION]: EMAIL_OFF }));

    await phone.preferences.toggle(NOTIFICATION_KIND.MENTION, "email", false);
    answerRead();
    await reading;

    expect(mentionEmail(phone.preferences.read())).toBe(false);
  });
});
