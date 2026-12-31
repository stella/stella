import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  NOTIFICATION_CHANNEL,
  type NotificationChannel,
  type NotificationChannelSet,
  type NotificationPreferenceUpdate,
} from "@stll/api-contract/notification-preferences";
import {
  listedNotificationKinds,
  NOTIFICATION_KIND,
  type NotificationKind,
} from "@stll/api-contract/notifications";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

/** How each kind of notification reaches the person, on every device. */
const NOTIFICATION_PREFERENCES_PATH = "/v1/me/notification-preferences";

/** One kind with the channels it reaches the person on. */
export type NotificationPreferenceRow = {
  readonly kind: NotificationKind;
  readonly channels: NotificationChannelSet;
};

export type NotificationPreferences = {
  /** Every kind the server has, in the order every client lists them. */
  readonly rows: readonly NotificationPreferenceRow[];
  /** Whether any phone of theirs is registered in this organization. */
  readonly pushDeviceRegistered: boolean;
};

// An older app meets a newer server: channels and kinds it does not know yet
// are left out rather than failing the whole answer, since it could not
// label them anyway. A newer app also meets an older self-hosted server, which
// has no comment, chat-sharing or Inbox kinds to answer with: those rows are
// left out.
// Every other kind must be there.
const channelSetSchema = v.object({
  [NOTIFICATION_CHANNEL.IN_APP]: v.boolean(),
  [NOTIFICATION_CHANNEL.PUSH]: v.boolean(),
  [NOTIFICATION_CHANNEL.EMAIL]: v.boolean(),
}) satisfies v.GenericSchema<unknown, NotificationChannelSet>;

const kindEntries = {
  [NOTIFICATION_KIND.MENTION]: channelSetSchema,
  [NOTIFICATION_KIND.COMMENT]: v.optional(channelSetSchema),
  [NOTIFICATION_KIND.CHAT_COMMENT]: v.optional(channelSetSchema),
  [NOTIFICATION_KIND.CHAT_SHARED]: v.optional(channelSetSchema),
  [NOTIFICATION_KIND.TASK_ASSIGNED]: channelSetSchema,
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: v.optional(channelSetSchema),
  [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: v.optional(channelSetSchema),
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: v.optional(channelSetSchema),
  [NOTIFICATION_KIND.REQUEST_DECLINED]: v.optional(channelSetSchema),
  [NOTIFICATION_KIND.REQUEST_REOPENED]: v.optional(channelSetSchema),
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: channelSetSchema,
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: channelSetSchema,
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: channelSetSchema,
  [NOTIFICATION_KIND.DRAFT_KEPT]: v.optional(channelSetSchema),
  [NOTIFICATION_KIND.ANNOUNCEMENT]: channelSetSchema,
} as const satisfies Record<
  NotificationKind,
  v.GenericSchema<unknown, NotificationChannelSet | undefined>
>;

const matrixSchema = v.pipe(
  v.object(kindEntries),
  v.transform((matrix): readonly NotificationPreferenceRow[] =>
    // The phone has no Inbox.
    listedNotificationKinds({ inbox: false }).flatMap((kind) => {
      const channels = matrix[kind];
      return channels === undefined ? [] : [{ kind, channels }];
    }),
  ),
);

const readSchema = v.pipe(
  v.object({
    preferences: matrixSchema,
    pushDeviceRegistered: v.boolean(),
  }),
  v.transform(
    ({ preferences, pushDeviceRegistered }): NotificationPreferences => ({
      rows: preferences,
      pushDeviceRegistered,
    }),
  ),
);

const updateSchema = v.object({ preferences: matrixSchema });

export const readNotificationPreferences = async ({
  fetch,
  source,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
}): Promise<Result<NotificationPreferences, ApiError>> =>
  await requestApi({
    fetch,
    path: NOTIFICATION_PREFERENCES_PATH,
    schema: readSchema,
    source,
  });

/**
 * Turns one kind on or off on one channel. Answers with whether that cell is
 * now on, as the server stored it: cells save one at a time, so the rest of
 * the answer may predate a change still on its way.
 */
export const writeNotificationPreference = async ({
  fetch,
  source,
  update,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly update: NotificationPreferenceUpdate;
}): Promise<Result<boolean, ApiError>> =>
  await Result.gen(async function* () {
    const answer = yield* Result.await(
      requestApi({
        body: update,
        fetch,
        method: "PATCH",
        path: NOTIFICATION_PREFERENCES_PATH,
        schema: updateSchema,
        source,
      }),
    );
    return Result.ok(cellOf(answer.preferences, update.kind, update.channel));
  });

/** One switch of the matrix: a kind on a channel. */
export type NotificationCell = `${NotificationKind}:${NotificationChannel}`;

export const notificationCell = (
  kind: NotificationKind,
  channel: NotificationChannel,
): NotificationCell => `${kind}:${channel}`;

/** What the settings say below the switches. */
export type NotificationNotice =
  /** The server refused the last change; its switch went back. */
  | {
      readonly kind: "refused";
      readonly cell: NotificationCell;
      readonly error: ApiError;
    }
  /** Some switch is unconfirmed; reloading settles it. */
  | { readonly kind: "unconfirmed" };

export type NotificationPreferencesView =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly error: ApiError }
  | {
      readonly status: "ready";
      readonly rows: readonly NotificationPreferenceRow[];
      readonly pushDeviceRegistered: boolean;
      /** Switches with a save on its way. */
      readonly saving: ReadonlySet<NotificationCell>;
      /**
       * Switches whose last save got no answer and could not be shown to
       * have landed or failed: what they show may not be what is stored.
       */
      readonly unconfirmed: ReadonlySet<NotificationCell>;
      readonly notices: readonly NotificationNotice[];
    };

/** Answers a proxy gives for a server that may still be working. */
const GATEWAY_STATUSES: readonly number[] = [502, 504];

/**
 * What a failed save says about the stored value.
 *
 * - `not-stored`: the server refused it (4xx), or it was never sent.
 * - `finished`: the server failed and said so. It may have stored the change
 *   first, but it is done, so reading the preferences back is conclusive.
 * - `open`: no answer that could be read arrived. The server may still be
 *   working on it, so reading back the old value does not mean it failed.
 */
type FailedSave = "not-stored" | "finished" | "open";

const failedSave = (error: ApiError): FailedSave => {
  if (error._tag !== "ApiRequestError") {
    return "not-stored";
  }
  if (error.status === undefined || GATEWAY_STATUSES.includes(error.status)) {
    return "open";
  }
  return error.status >= 500 ? "finished" : "not-stored";
};

const withCell = (
  rows: readonly NotificationPreferenceRow[],
  kind: NotificationKind,
  channel: NotificationChannel,
  enabled: boolean,
): readonly NotificationPreferenceRow[] =>
  rows.map((row) =>
    row.kind === kind
      ? { ...row, channels: { ...row.channels, [channel]: enabled } }
      : row,
  );

const cellOf = (
  rows: readonly NotificationPreferenceRow[],
  kind: NotificationKind,
  channel: NotificationChannel,
): boolean =>
  (
    rows.find((row) => row.kind === kind) ??
    panic(`Notification preferences hold no row for ${kind}`)
  ).channels[channel];

const noticesOf = (
  refusal: { readonly error: ApiError; readonly cell: NotificationCell } | null,
  unconfirmed: ReadonlySet<NotificationCell>,
): readonly NotificationNotice[] => [
  ...(refusal === null
    ? []
    : [{ kind: "refused", cell: refusal.cell, error: refusal.error } as const]),
  ...(unconfirmed.size === 0 ? [] : [{ kind: "unconfirmed" } as const]),
];

/**
 * The person's notification preferences for one sign-in, kept apart from the
 * screen that shows them: a save keeps going, and keeps its switch locked,
 * while the sheet is closed, and reopening it shows the value on its way.
 *
 * A change shows at once and is saved on its own. A refused save puts the
 * switch back. A save with no answer is checked by reading the preferences
 * back; unless that shows the change stored, the switch is marked unconfirmed
 * rather than guessed, and stays so until a later read or save settles it. A
 * read never overwrites a switch changed after the read was sent.
 */
export const createNotificationPreferencesStore = ({
  fetch,
  source,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
}) => {
  let view: NotificationPreferencesView = { status: "loading" };
  const listeners = new Set<() => void>();
  /** Switches with a save on its way. */
  const saving = new Set<NotificationCell>();
  const unconfirmed = new Set<NotificationCell>();
  /** The last refusal, and when it came, against `clock`. */
  let refused: {
    readonly cell: NotificationCell;
    readonly error: ApiError;
    readonly at: number;
  } | null = null;
  /** When each switch last changed, against `clock`. */
  const changedAt = new Map<
    NotificationCell,
    {
      readonly kind: NotificationKind;
      readonly channel: NotificationChannel;
      readonly at: number;
    }
  >();
  let clock = 0;
  let reading: Promise<void> | undefined;

  const publish = (next: NotificationPreferencesView) => {
    view = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const ready = (
    rows: readonly NotificationPreferenceRow[],
    pushDeviceRegistered: boolean,
  ): NotificationPreferencesView => ({
    status: "ready",
    rows,
    pushDeviceRegistered,
    saving: new Set(saving),
    unconfirmed: new Set(unconfirmed),
    notices: noticesOf(refused, unconfirmed),
  });

  const read = async () => {
    const sentAt = clock;
    const answer = await readNotificationPreferences({ fetch, source });
    if (answer.isErr()) {
      if (view.status !== "ready") {
        publish({ status: "failed", error: answer.error });
      }
      return;
    }
    // A switch changed since this read was sent keeps what it shows now.
    let rows = answer.value.rows;
    if (view.status === "ready") {
      for (const [cell, { kind, channel, at }] of changedAt) {
        if (at > sentAt || saving.has(cell)) {
          const shown = cellOf(view.rows, kind, channel);
          rows = withCell(rows, kind, channel, shown);
        }
      }
    }
    for (const cell of unconfirmed) {
      if (!saving.has(cell) && (changedAt.get(cell)?.at ?? 0) <= sentAt) {
        unconfirmed.delete(cell);
      }
    }
    if (refused !== null && refused.at <= sentAt) {
      refused = null;
    }
    publish(ready(rows, answer.value.pushDeviceRegistered));
  };

  /** Reads the preferences again; one read at a time. */
  const refresh = async (): Promise<void> => {
    reading ??= read().finally(() => {
      reading = undefined;
    });
    await reading;
  };

  /** Ends the switch's save, showing `enabled` for it. */
  const settle = (
    { kind, channel }: Omit<NotificationPreferenceUpdate, "enabled">,
    outcome: {
      readonly enabled: boolean;
      /** Whether `enabled` is known to be what the server holds. */
      readonly certainty: "confirmed" | "unconfirmed";
      readonly refusal: ApiError | null;
    },
  ) => {
    const cell = notificationCell(kind, channel);
    const at = ++clock;
    saving.delete(cell);
    changedAt.set(cell, { kind, channel, at });
    if (outcome.certainty === "unconfirmed") {
      unconfirmed.add(cell);
    } else {
      unconfirmed.delete(cell);
    }
    if (outcome.refusal !== null) {
      refused = { cell, error: outcome.refusal, at };
    }
    if (view.status !== "ready") {
      return;
    }
    publish(
      ready(
        withCell(view.rows, kind, channel, outcome.enabled),
        view.pushDeviceRegistered,
      ),
    );
  };

  const toggle = async (
    kind: NotificationKind,
    channel: NotificationChannel,
    enabled: boolean,
  ): Promise<void> => {
    const cell = notificationCell(kind, channel);
    if (view.status !== "ready" || saving.has(cell)) {
      return;
    }
    const before = cellOf(view.rows, kind, channel);
    if (before === enabled) {
      return;
    }
    // An unconfirmed switch stays so while it saves again: only this save's
    // outcome says what is stored.
    const beforeUnconfirmed = unconfirmed.has(cell);
    saving.add(cell);
    changedAt.set(cell, { kind, channel, at: ++clock });
    refused = null;
    publish(
      ready(
        withCell(view.rows, kind, channel, enabled),
        view.pushDeviceRegistered,
      ),
    );
    const update = { kind, channel, enabled };
    const saved = await writeNotificationPreference({ fetch, source, update });
    if (saved.isOk()) {
      settle(update, {
        enabled: saved.value,
        certainty: "confirmed",
        refusal: null,
      });
      return;
    }
    const { error } = saved;
    const failure = failedSave(error);
    if (failure === "not-stored" && !beforeUnconfirmed) {
      settle(update, {
        enabled: before,
        certainty: "confirmed",
        refusal: error,
      });
      return;
    }
    const stored = await readNotificationPreferences({ fetch, source });
    if (stored.isErr()) {
      settle(update, {
        enabled: failure === "not-stored" ? before : enabled,
        certainty: "unconfirmed",
        refusal: failure === "not-stored" ? error : null,
      });
      return;
    }
    const now = cellOf(stored.value.rows, kind, channel);
    if (failure === "not-stored") {
      settle(update, { enabled: now, certainty: "confirmed", refusal: error });
      return;
    }
    if (now === enabled) {
      settle(update, { enabled: now, certainty: "confirmed", refusal: null });
      return;
    }
    settle(
      update,
      failure === "finished"
        ? { enabled: now, certainty: "confirmed", refusal: error }
        : { enabled: now, certainty: "unconfirmed", refusal: null },
    );
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: (): NotificationPreferencesView => view,
    refresh,
    /** After a failed first read: shows loading again and reads. */
    retry: async () => {
      if (view.status === "failed") {
        publish({ status: "loading" });
      }
      await refresh();
    },
    toggle,
  };
};

export type NotificationPreferencesStore = ReturnType<
  typeof createNotificationPreferencesStore
>;

// One store per sign-in, alive while the sign-in is: a save started in a
// sheet keeps its state after the sheet closes. Signing out drops the source
// and with it the store.
const stores = new WeakMap<AccessTokenSource, NotificationPreferencesStore>();

/** The store of the person signed in through `source`. */
export const notificationPreferencesFor = (
  source: AccessTokenSource,
): NotificationPreferencesStore => {
  const existing = stores.get(source);
  if (existing !== undefined) {
    return existing;
  }
  const created = createNotificationPreferencesStore({ fetch, source });
  stores.set(source, created);
  return created;
};
