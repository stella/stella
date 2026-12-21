import { Result } from "better-result";
import * as v from "valibot";

import {
  NOTIFICATION_CHANNEL,
  type NotificationChannel,
  type NotificationChannelSet,
  type NotificationPreferenceUpdate,
} from "@stll/api-contract/notification-preferences";
import {
  NOTIFICATION_KIND,
  NOTIFICATION_KIND_ORDER,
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
  /** Every kind, in the order every client lists them. */
  readonly rows: readonly NotificationPreferenceRow[];
  /** Whether a phone is registered for alerts in this organization. */
  readonly pushDeviceRegistered: boolean;
};

// An older app meets a newer server: channels and kinds it does not know yet
// are left out rather than failing the whole answer, since it could not
// label them anyway. Every kind it does know must be there.
const channelSetSchema = v.object({
  [NOTIFICATION_CHANNEL.IN_APP]: v.boolean(),
  [NOTIFICATION_CHANNEL.PUSH]: v.boolean(),
  [NOTIFICATION_CHANNEL.EMAIL]: v.boolean(),
}) satisfies v.GenericSchema<unknown, NotificationChannelSet>;

const kindEntries = {
  [NOTIFICATION_KIND.MENTION]: channelSetSchema,
  [NOTIFICATION_KIND.TASK_ASSIGNED]: channelSetSchema,
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: channelSetSchema,
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: channelSetSchema,
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]: channelSetSchema,
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: channelSetSchema,
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]: channelSetSchema,
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: channelSetSchema,
  [NOTIFICATION_KIND.ANNOUNCEMENT]: channelSetSchema,
} as const satisfies Record<NotificationKind, typeof channelSetSchema>;

const matrixSchema = v.pipe(
  v.object(kindEntries),
  v.transform((matrix): readonly NotificationPreferenceRow[] =>
    NOTIFICATION_KIND_ORDER.map((kind) => ({ kind, channels: matrix[kind] })),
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
    const row = answer.preferences.find(({ kind }) => kind === update.kind);
    return Result.ok(row?.channels[update.channel] ?? update.enabled);
  });

/** One switch of the matrix: a kind on a channel. */
export type NotificationCell = `${NotificationKind}:${NotificationChannel}`;

export const notificationCell = (
  kind: NotificationKind,
  channel: NotificationChannel,
): NotificationCell => `${kind}:${channel}`;

/** Why the last change shows what it shows, when it is not what was asked. */
export type NotificationSaveProblem =
  /** The server refused it; the switch is back where it was. */
  | { readonly kind: "refused"; readonly error: ApiError }
  /**
   * No answer came, and reading the preferences back failed too: the
   * switch shows what was asked, which may or may not be stored.
   */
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
      /** Switches whose save got no answer that could be checked. */
      readonly unconfirmed: ReadonlySet<NotificationCell>;
      readonly problem: NotificationSaveProblem | null;
    };

/**
 * Whether a failed save may still have been stored: no answer arrived (a lost
 * connection, a timeout), the answer could not be read, or the server failed
 * partway. A refusal (4xx) or a request never sent stored nothing.
 */
const mayHaveLanded = (error: ApiError): boolean =>
  error._tag === "ApiRequestError" &&
  (error.status === undefined || error.status >= 500);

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
): boolean | undefined =>
  rows.find((row) => row.kind === kind)?.channels[channel];

/**
 * The person's notification preferences for one sign-in, kept apart from the
 * screen that shows them: a save keeps going, and keeps its switch locked,
 * while the sheet is closed, and reopening it shows the value on its way.
 *
 * A change shows at once and is saved on its own. A refused save puts the
 * switch back. A save with no answer is checked by reading the preferences
 * back; if that fails too, the switch is marked unconfirmed rather than
 * guessed. A read never overwrites a switch changed after the read was sent.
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
    problem: NotificationSaveProblem | null,
  ): NotificationPreferencesView => ({
    status: "ready",
    rows,
    pushDeviceRegistered,
    saving: new Set(saving),
    unconfirmed: new Set(unconfirmed),
    problem,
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
    const current = view.status === "ready" ? view.rows : [];
    let rows = answer.value.rows;
    for (const [cell, { kind, channel, at }] of changedAt) {
      if (at <= sentAt && !saving.has(cell)) {
        continue;
      }
      const shown = cellOf(current, kind, channel);
      if (shown !== undefined) {
        rows = withCell(rows, kind, channel, shown);
      }
    }
    for (const cell of unconfirmed) {
      if ((changedAt.get(cell)?.at ?? 0) <= sentAt) {
        unconfirmed.delete(cell);
      }
    }
    const problem =
      view.status === "ready" && unconfirmed.size > 0 ? view.problem : null;
    publish(ready(rows, answer.value.pushDeviceRegistered, problem));
  };

  /** Reads the preferences again; one read at a time. */
  const refresh = async (): Promise<void> => {
    reading ??= read().finally(() => {
      reading = undefined;
    });
    await reading;
  };

  /** Shows `enabled` for the switch, settling its save. */
  const settle = (
    kind: NotificationKind,
    channel: NotificationChannel,
    enabled: boolean,
    problem: NotificationSaveProblem | null,
  ) => {
    const cell = notificationCell(kind, channel);
    saving.delete(cell);
    changedAt.set(cell, { kind, channel, at: ++clock });
    if (problem?.kind === "unconfirmed") {
      unconfirmed.add(cell);
    } else {
      unconfirmed.delete(cell);
    }
    if (view.status !== "ready") {
      return;
    }
    publish(
      ready(
        withCell(view.rows, kind, channel, enabled),
        view.pushDeviceRegistered,
        problem ?? (unconfirmed.size > 0 ? view.problem : null),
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
    if (before === undefined || before === enabled) {
      return;
    }
    saving.add(cell);
    changedAt.set(cell, { kind, channel, at: ++clock });
    unconfirmed.delete(cell);
    publish(
      ready(
        withCell(view.rows, kind, channel, enabled),
        view.pushDeviceRegistered,
        null,
      ),
    );
    const saved = await writeNotificationPreference({
      fetch,
      source,
      update: { kind, channel, enabled },
    });
    if (saved.isOk()) {
      settle(kind, channel, saved.value, null);
      return;
    }
    if (!mayHaveLanded(saved.error)) {
      settle(kind, channel, before, { kind: "refused", error: saved.error });
      return;
    }
    const stored = await readNotificationPreferences({ fetch, source });
    if (stored.isErr()) {
      settle(kind, channel, enabled, { kind: "unconfirmed" });
      return;
    }
    const now = cellOf(stored.value.rows, kind, channel) ?? before;
    settle(
      kind,
      channel,
      now,
      now === enabled ? null : { kind: "refused", error: saved.error },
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
