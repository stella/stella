import { panic } from "better-result";
import { and, eq, gt, inArray, isNotNull, lt, or } from "drizzle-orm";

import { lifecycleIs } from "@/api/db/literal-comparison";
import { allOf } from "@/api/db/predicates";
import { desktopEditSessions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { browserEditTypes } from "@/api/lib/desktop-edit-file-types";

type EditDocument = {
  entityId: SafeId<"entity"> | null;
  baseVersionId: SafeId<"entityVersion"> | null;
};

/**
 * The edit with its document, or undefined for a draft that outlived it: only
 * the recovery of drafts may treat such a one as an edit.
 */
export const editOnDocument = <TEdit extends EditDocument>(
  edit: TEdit | undefined,
) => {
  if (!edit?.entityId || !edit.baseVersionId) {
    return undefined;
  }
  const { entityId, baseVersionId } = edit;
  return { ...edit, entityId, baseVersionId };
};

/** Only opted-in browser drafts survive expiry. A renewed session rotates its token. */
export const recoverableDocxDraft = () =>
  and(
    eq(desktopEditSessions.onExpiry, "finalize"),
    inArray(desktopEditSessions.fileType, browserEditTypes),
    isNotNull(desktopEditSessions.checkpointUpdatedAt),
  ) ?? panic("Missing draft conditions");

/** Active locks are open sessions whose liveness TTL has not lapsed. */
export const liveDesktopEditSessionPredicates = (now: Date) => [
  lifecycleIs(desktopEditSessions.status, "open"),
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
  gt(desktopEditSessions.tokenExpiresAt, now),
];

const expiredOpenDesktopEditSessionPredicates = (now: Date) => [
  lifecycleIs(desktopEditSessions.status, "open"),
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
  lt(desktopEditSessions.tokenExpiresAt, now),
];

/**
 * An edit session that may still store a version of its document: a live one,
 * or a lapsed draft that the expiry sweep publishes unless its owner resumes
 * it first. Whatever such a draft holds is not anyone else's to decide.
 */
export const resumableEditSession = (now: Date) => [
  lifecycleIs(desktopEditSessions.status, "open"),
  or(allOf(liveDesktopEditSessionPredicates(now)), recoverableDocxDraft()),
];

export const expiredDocxDraft = (cutoff: Date) =>
  allOf([
    ...expiredOpenDesktopEditSessionPredicates(cutoff),
    recoverableDocxDraft(),
  ]);

type OwnDesktopEditSessionTargetPredicateInput = {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

const ownDesktopEditSessionTargetPredicates = ({
  entityId,
  propertyId,
  userId,
  workspaceId,
}: OwnDesktopEditSessionTargetPredicateInput) => [
  eq(desktopEditSessions.createdBy, userId),
  eq(desktopEditSessions.entityId, entityId),
  eq(desktopEditSessions.propertyId, propertyId),
  eq(desktopEditSessions.workspaceId, workspaceId),
];

/** A person has at most one open session on a document, live or lapsed. */
export const openOwnDesktopEditSessionTargetPredicates = (
  target: OwnDesktopEditSessionTargetPredicateInput,
) => [
  ...ownDesktopEditSessionTargetPredicates(target),
  lifecycleIs(desktopEditSessions.status, "open"),
];

type TimedOwnDesktopEditSessionTargetPredicateInput =
  OwnDesktopEditSessionTargetPredicateInput & {
    now: Date;
  };

export const resumableOwnDesktopEditSessionTargetPredicates = ({
  now,
  ...target
}: TimedOwnDesktopEditSessionTargetPredicateInput) => [
  ...ownDesktopEditSessionTargetPredicates(target),
  ...resumableEditSession(now),
];

export const liveOwnDesktopEditSessionTargetPredicates = ({
  now,
  ...target
}: TimedOwnDesktopEditSessionTargetPredicateInput) => [
  ...ownDesktopEditSessionTargetPredicates(target),
  ...liveDesktopEditSessionPredicates(now),
];

export const expiredOwnDesktopEditSessionTargetPredicates = ({
  now,
  ...target
}: TimedOwnDesktopEditSessionTargetPredicateInput) => [
  ...ownDesktopEditSessionTargetPredicates(target),
  ...expiredOpenDesktopEditSessionPredicates(now),
];
