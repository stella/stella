import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { NOTIFICATION_CHANNELS } from "@stll/api-contract/notification-preferences";
import type { NotificationChannel } from "@stll/api-contract/notification-preferences";
import {
  NOTIFICATION_KINDS,
  RETIRED_NOTIFICATION_KINDS,
} from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";
import { assertProperty } from "@stll/property-testing";

import {
  answerNotificationPreferences,
  NOTIFICATION_CHANNEL_DEFAULTS,
  notificationChannelEnabled,
  parseNotificationOverrides,
  resolveNotificationPreferences,
  serializeNotificationOverrides,
  withEveryEmailOff,
  withNotificationChannel,
} from "@/api/lib/notifications/notification-preferences";
import type { NotificationOverrides } from "@/api/lib/notifications/notification-preferences";

const kind = fc.constantFrom(...NOTIFICATION_KINDS);
const channel = fc.constantFrom(...NOTIFICATION_CHANNELS);

/** A person's history of changes, applied in order from the defaults. */
const changes = fc.array(fc.tuple(kind, channel, fc.boolean()), {
  maxLength: 40,
});

const apply = (
  history: readonly (readonly [
    NotificationKind,
    NotificationChannel,
    boolean,
  ])[],
): NotificationOverrides => {
  let overrides: NotificationOverrides = {};
  for (const [changedKind, changedChannel, enabled] of history) {
    overrides = withNotificationChannel(
      overrides,
      changedKind,
      changedChannel,
      enabled,
    );
  }
  return overrides;
};

/** What the person chose last for each cell, or the default. */
const lastChoice = (
  history: readonly (readonly [
    NotificationKind,
    NotificationChannel,
    boolean,
  ])[],
  cellKind: NotificationKind,
  cellChannel: NotificationChannel,
): boolean =>
  history.findLast(
    ([changedKind, changedChannel]) =>
      changedKind === cellKind && changedChannel === cellChannel,
  )?.[2] ?? NOTIFICATION_CHANNEL_DEFAULTS[cellKind][cellChannel];

describe("notification preferences", () => {
  test("with nothing changed, every kind shows in the app and only what asks something of the person goes further", () => {
    const resolved = resolveNotificationPreferences({});
    for (const each of NOTIFICATION_KINDS) {
      expect(resolved[each].in_app, each).toBe(true);
    }
    expect(resolved.mention).toEqual({ in_app: true, push: true, email: true });
    expect(resolved.task_assigned).toEqual({
      in_app: true,
      push: true,
      email: true,
    });
    // A chat the person asked to hear about reaches their phone too.
    expect(resolved.local_run_limit_reset).toEqual({
      in_app: true,
      push: true,
      email: false,
    });
    // An export the person started mails them its outcome.
    for (const exported of [
      "report_export_succeeded",
      "report_export_failed",
    ] as const) {
      expect(resolved[exported], exported).toEqual({
        in_app: true,
        push: false,
        email: true,
      });
    }
    expect(resolved.announcement).toEqual({
      in_app: true,
      push: false,
      email: false,
    });
    expect(serializeNotificationOverrides({})).toBeNull();
  });

  test("an answer names every retired kind, off, and drops what was stored for it", () => {
    const stored = parseNotificationOverrides(
      JSON.stringify({
        flow_run_completed: { push: true },
        mention: { push: false },
      }),
    );
    expect(stored).toEqual({ mention: { push: false } });
    const answer = answerNotificationPreferences(stored);
    expect(answer.mention.push).toBe(false);
    for (const retired of RETIRED_NOTIFICATION_KINDS) {
      expect(answer[retired], retired).toEqual({
        in_app: false,
        push: false,
        email: false,
      });
    }
  });

  test("every cell resolves to the person's last choice for it, or its default", async () => {
    await assertProperty(
      "every cell resolves to the person's last choice for it, or its default",
      fc.property(changes, (history) => {
        const overrides = apply(history);
        const resolved = resolveNotificationPreferences(overrides);
        for (const cellKind of NOTIFICATION_KINDS) {
          for (const cellChannel of NOTIFICATION_CHANNELS) {
            const expected = lastChoice(history, cellKind, cellChannel);
            expect(resolved[cellKind][cellChannel]).toBe(expected);
            expect(
              notificationChannelEnabled(overrides, cellKind, cellChannel),
            ).toBe(expected);
          }
        }
      }),
    );
  });

  test("only cells that differ from the defaults are stored, and the stored form reads back the same", async () => {
    await assertProperty(
      "only cells that differ from the defaults are stored, and the stored form reads back the same",
      fc.property(changes, (history) => {
        const overrides = apply(history);
        for (const [storedKind, cells] of Object.entries(overrides)) {
          const known = NOTIFICATION_KINDS.find((each) => each === storedKind);
          expect(known).toBeDefined();
          if (known === undefined) {
            return;
          }
          expect(Object.keys(cells).length).toBeGreaterThan(0);
          for (const [storedChannel, enabled] of Object.entries(cells)) {
            const knownChannel = NOTIFICATION_CHANNELS.find(
              (each) => each === storedChannel,
            );
            expect(knownChannel).toBeDefined();
            if (knownChannel !== undefined) {
              expect(enabled).toBe(
                !NOTIFICATION_CHANNEL_DEFAULTS[known][knownChannel],
              );
            }
          }
        }
        const stored = serializeNotificationOverrides(overrides);
        expect(stored === null).toBe(Object.keys(overrides).length === 0);
        expect(parseNotificationOverrides(stored)).toEqual(overrides);
      }),
    );
  });

  test("turning every email off leaves the app and push as they were", async () => {
    await assertProperty(
      "turning every email off leaves the app and push as they were",
      fc.property(changes, (history) => {
        const before = resolveNotificationPreferences(apply(history));
        const after = resolveNotificationPreferences(
          withEveryEmailOff(apply(history)),
        );
        for (const cellKind of NOTIFICATION_KINDS) {
          expect(after[cellKind]).toEqual({
            ...before[cellKind],
            email: false,
          });
        }
      }),
    );
  });

  test("a stored value that is not the stored shape reads as the defaults, and unknown cells are dropped", () => {
    for (const stored of ["", "not json", "[]", "null", '"mention"', "42"]) {
      expect(parseNotificationOverrides(stored), stored).toEqual({});
    }
    expect(
      parseNotificationOverrides(
        JSON.stringify({
          mention: { email: false, fax: true, push: "no" },
          retired_kind: { email: true },
          announcement: { email: true, in_app: true },
        }),
      ),
    ).toEqual({ mention: { email: false }, announcement: { email: true } });
  });
});
