import { describe, expect, expectTypeOf, test } from "bun:test";

import {
  listedNotificationKinds,
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_ENTITY_TYPES,
  NOTIFICATION_KIND,
  NOTIFICATION_KIND_ORDER,
  NOTIFICATION_KINDS,
  RETIRED_NOTIFICATION_ENTITY_TYPE,
  RETIRED_NOTIFICATION_KINDS,
  STORED_NOTIFICATION_ENTITY_TYPES,
  STORED_NOTIFICATION_KINDS,
} from "./notifications";
import type {
  NotificationContent,
  NotificationEntityType,
  NotificationKind,
  NotificationMetadataByKind,
} from "./notifications";

/**
 * Compile-time coherence: `NotificationContent` must offer exactly one branch
 * per kind, carrying exactly that kind's metadata. A kind added to
 * `NOTIFICATION_KIND` without a metadata shape already fails the constraint
 * inside `notifications.ts`; these aliases additionally pin that the union the
 * producers accept is derived from that map rather than restated beside it.
 */
type BranchFor<K extends NotificationKind> = Extract<
  NotificationContent,
  { kind: K }
>;

describe("notification kinds", () => {
  test("the kind list and the kind map name the same values", () => {
    expect([...NOTIFICATION_KINDS].toSorted()).toEqual(
      Object.values(NOTIFICATION_KIND).toSorted(),
    );
    expect(new Set(NOTIFICATION_KINDS).size).toBe(NOTIFICATION_KINDS.length);
  });

  test("preference order keeps the declaration order intact", () => {
    expect([...NOTIFICATION_KINDS]).toEqual(Object.values(NOTIFICATION_KIND));
    expect(NOTIFICATION_KIND_ORDER.toSorted()).toEqual(
      [...NOTIFICATION_KINDS].toSorted(),
    );
    expect(
      NOTIFICATION_KIND_ORDER.indexOf(NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET),
    ).toBeLessThan(
      NOTIFICATION_KIND_ORDER.indexOf(
        NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED,
      ),
    );
  });

  test("without an Inbox, exactly its kinds are left out", () => {
    expect(listedNotificationKinds({ inbox: true })).toEqual(
      NOTIFICATION_KIND_ORDER,
    );
    const listed = listedNotificationKinds({ inbox: false });
    expect(
      NOTIFICATION_KIND_ORDER.filter((kind) => !listed.includes(kind)),
    ).toEqual([
      NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON,
      NOTIFICATION_KIND.REQUEST_ACCEPTED,
      NOTIFICATION_KIND.REQUEST_DECLINED,
      NOTIFICATION_KIND.REQUEST_REOPENED,
    ]);
  });

  test("the entity-type list and map name the same values", () => {
    expect([...NOTIFICATION_ENTITY_TYPES].toSorted()).toEqual(
      Object.values(NOTIFICATION_ENTITY_TYPE).toSorted(),
    );
  });

  test("stored rows may be of a live or a retired kind, and no kind is both", () => {
    expect([...STORED_NOTIFICATION_KINDS].toSorted()).toEqual(
      [...NOTIFICATION_KINDS, ...RETIRED_NOTIFICATION_KINDS].toSorted(),
    );
    expect(new Set<string>(STORED_NOTIFICATION_KINDS).size).toBe(
      STORED_NOTIFICATION_KINDS.length,
    );
    expect(new Set<string>(STORED_NOTIFICATION_ENTITY_TYPES)).toEqual(
      new Set<string>([
        ...NOTIFICATION_ENTITY_TYPES,
        RETIRED_NOTIFICATION_ENTITY_TYPE,
      ]),
    );
  });

  test("kinds are stored values, never i18n keys", () => {
    // A kind reaches the database verbatim, so it must stay a stable
    // snake_case token. A dotted value would mean somebody stored a message
    // key, which is the drift this contract exists to prevent.
    for (const kind of NOTIFICATION_KINDS) {
      expect(kind).toMatch(/^[a-z][a-z_]*$/u);
    }
  });

  test("every entity type is a stable token too", () => {
    for (const entityType of NOTIFICATION_ENTITY_TYPES) {
      expect(entityType).toMatch(/^[a-z][a-z_]*$/u);
      // Keeps the array's element type honest against the union.
      const typed: NotificationEntityType = entityType;
      expect(typed).toBe(entityType);
    }
  });

  test("the compile-time coherence assertions hold", () => {
    expectTypeOf<BranchFor<"mention">["metadata"]>().toEqualTypeOf<
      NotificationMetadataByKind["mention"]
    >();
    expectTypeOf<BranchFor<"task_assigned">["metadata"]>().toEqualTypeOf<
      NotificationMetadataByKind["task_assigned"]
    >();
    expectTypeOf<BranchFor<"announcement">["metadata"]>().toEqualTypeOf<
      NotificationMetadataByKind["announcement"]
    >();
    expectTypeOf<
      NotificationContent["kind"]
    >().toEqualTypeOf<NotificationKind>();
  });
});
