import { and, inArray, isNull, or } from "drizzle-orm";
import type { Column, SQL } from "drizzle-orm";

import {
  NOTIFICATION_ENTITY_TYPES,
  NOTIFICATION_KINDS,
} from "@stll/api-contract/notifications";
import type {
  NotificationEntityType,
  NotificationKind,
} from "@stll/api-contract/notifications";

import type { notifications } from "@/api/db/schema";

type StoredNotification = Pick<
  typeof notifications.$inferSelect,
  "entityType" | "kind"
>;

export type LiveNotification<Row extends StoredNotification> = Omit<
  Row,
  "entityType" | "kind"
> & {
  kind: NotificationKind;
  entityType: NotificationEntityType | null;
};

/**
 * Rows of a kind stella still files. A row of a retired kind stays stored and
 * is never listed, counted, marked read or delivered. The same rule as
 * {@link toLiveNotification}, in SQL.
 */
export const isLiveNotification = ({
  entityType,
  kind,
}: {
  entityType: Column;
  kind: Column;
}): SQL | undefined =>
  and(
    inArray(kind, [...NOTIFICATION_KINDS]),
    or(isNull(entityType), inArray(entityType, [...NOTIFICATION_ENTITY_TYPES])),
  );

/** The kind as a live one, or undefined for a retired kind. */
export const toLiveKind = (
  kind: StoredNotification["kind"],
): NotificationKind | undefined =>
  NOTIFICATION_KINDS.find((live) => live === kind);

/** The row as one of a live kind, or null for one of a retired kind. */
export const toLiveNotification = <Row extends StoredNotification>(
  row: Row,
): LiveNotification<Row> | null => {
  const kind = toLiveKind(row.kind);
  const entityType =
    row.entityType === null
      ? null
      : NOTIFICATION_ENTITY_TYPES.find((live) => live === row.entityType);
  return kind === undefined || entityType === undefined
    ? null
    : { ...row, kind, entityType };
};
