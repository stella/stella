/**
 * Who will be able to read a SharePoint file once it is a document in a
 * matter. SharePoint decides who can open the file there; the matter decides
 * who can read the document here. Under the organization's `warn` policy,
 * importing files, or starting to keep a document up to date with its file,
 * needs the member's confirmation whenever anyone else can open the matter.
 */
import { panic } from "better-result";
import { and, asc, count, eq, isNull, ne } from "drizzle-orm";
import * as v from "valibot";

import type { MatterVisibility } from "@stll/api-contract/matter-visibility";
import {
  DEFAULT_SHAREPOINT_ACCESS_POLICY,
  SHAREPOINT_ACCESS_POLICY,
  SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
  type SharepointAccessPolicy,
} from "@stll/api-contract/sharepoint-access";

import { member, user } from "@/api/db/auth-schema";
import { organizationSettings, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuditEvent } from "@/api/lib/db/audit-recording";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";
import { effectiveMatterVisibilitySql } from "@/api/lib/workspaces/matter-visibility";

const readSharepointAccessPolicy = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<SharepointAccessPolicy> => {
  const rows = await tx
    .select({ policy: organizationSettings.sharepointAccessPolicy })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, organizationId))
    .limit(1);
  return rows.at(0)?.policy ?? DEFAULT_SHAREPOINT_ACCESS_POLICY;
};

type MatterReadersScope = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  /** The member asking, who is left out. */
  callerId: SafeId<"user">;
};

/**
 * Members besides the caller who can open the matter now, as the database
 * rule decides: assigned members, and owners, admins or every internal
 * member as the matter's visibility allows.
 */
const otherReadersWhere = ({
  organizationId,
  workspaceId,
  callerId,
}: MatterReadersScope) =>
  and(
    eq(member.organizationId, organizationId),
    ne(member.userId, callerId),
    isNull(user.deletedAt),
    memberReachesMatterSql(
      { organizationId, userId: member.userId },
      workspaceId,
    ),
  );

const countOtherReaders = async (
  tx: Transaction,
  scope: MatterReadersScope,
): Promise<number> => {
  const rows = await tx
    .select({ readers: count() })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(otherReadersWhere(scope));
  return rows.at(0)?.readers ?? 0;
};

const readMatterVisibility = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
): Promise<MatterVisibility> => {
  const rows = await tx
    .select({ visibility: effectiveMatterVisibilitySql() })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  const row = rows.at(0);
  if (row === undefined) {
    // The request reached the matter, so its row is readable.
    return panic("The matter's row is not readable", { workspaceId });
  }
  return row.visibility;
};

type MatterReader = {
  userId: string;
  name: string;
  email: string;
  image: string | null;
};

export type MatterReaders = {
  policy: SharepointAccessPolicy;
  visibility: MatterVisibility;
  /** Everyone besides the caller who can open the matter, by name. */
  readers: MatterReader[];
};

/** Who besides the caller can open the matter, and the rule that lets them. */
export const readMatterReaders = async (
  tx: Transaction,
  scope: MatterReadersScope,
): Promise<MatterReaders> => {
  const policy = await readSharepointAccessPolicy(tx, scope.organizationId);
  const visibility = await readMatterVisibility(tx, scope.workspaceId);
  // The organization's membership limit bounds the list.
  const read = await readBounded(
    tx
      .select({
        userId: member.userId,
        name: user.name,
        email: user.email,
        image: user.image,
      })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(otherReadersWhere(scope))
      .orderBy(asc(user.name), asc(member.userId)),
    LIMITS.organizationMembersCount,
  );
  if (read.type === "overflow") {
    return panic("Matter readers exceed the membership limit");
  }
  return { policy, visibility, readers: read.rows };
};

/** The request field that carries the member's confirmation. */
export const confirmAccessWarningSchema = v.optional(
  v.pipe(
    v.literal(true),
    v.description(
      "Required when the organization asks for it and anyone else can open " +
        "the matter: they will read these files here whatever SharePoint " +
        "allows them. Confirm with the user first.",
    ),
  ),
);

/** What the files are, for the audit entry of a confirmation. */
type SharepointAccessSubject =
  | {
      type: "import";
      files: readonly { driveId: string; itemId: string }[];
    }
  | { type: "keep_up_to_date"; entityId: SafeId<"entity"> };

type AccessWarningOptions = MatterReadersScope & {
  /** The request carried `confirmAccessWarning: true`. */
  confirmed: boolean;
  subject: SharepointAccessSubject;
};

export type AccessWarningOutcome =
  | { type: "clear" }
  | { type: "unconfirmed"; refusal: HandlerError<409> }
  | { type: "confirmed"; audit: AuditEvent };

/**
 * What the organization's policy asks of this request: nothing (`clear`), a
 * confirmation it did not carry (`unconfirmed`: nothing may be written), or
 * the audit entry of the confirmation it carried (`confirmed`). Nothing is
 * asked when nobody else can open the matter.
 */
export const sharepointAccessWarning = async (
  tx: Transaction,
  { confirmed, subject, ...scope }: AccessWarningOptions,
): Promise<AccessWarningOutcome> => {
  const policy = await readSharepointAccessPolicy(tx, scope.organizationId);
  switch (policy) {
    case SHAREPOINT_ACCESS_POLICY.off:
      return { type: "clear" };
    case SHAREPOINT_ACCESS_POLICY.warn:
      break;
    default:
      policy satisfies never;
      return panic("Unhandled SharePoint access policy", { policy });
  }
  const otherReaders = await countOtherReaders(tx, scope);
  if (otherReaders === 0) {
    return { type: "clear" };
  }
  if (!confirmed) {
    return { type: "unconfirmed", refusal: accessWarningUnconfirmed() };
  }
  const visibility = await readMatterVisibility(tx, scope.workspaceId);
  return {
    type: "confirmed",
    audit: accessWarningAuditEvent({
      workspaceId: scope.workspaceId,
      subject,
      policy,
      visibility,
      otherReaders,
    }),
  };
};

const accessWarningUnconfirmed = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
    message:
      "Everyone who can open this matter will be able to read these files here, whatever SharePoint allows them.",
    hint: "List who can open the matter with sharepoint.readers.list and tell the user; send this again with confirmAccessWarning: true only once they agree.",
  });

type AccessWarningAuditOptions = {
  workspaceId: SafeId<"workspace">;
  subject: SharepointAccessSubject;
  policy: SharepointAccessPolicy;
  visibility: MatterVisibility;
  otherReaders: number;
};

const accessWarningAuditEvent = ({
  workspaceId,
  subject,
  policy,
  visibility,
  otherReaders,
}: AccessWarningAuditOptions): AuditEvent => {
  const confirmation = {
    operation: "sharepoint_access_warning_confirmed",
    policy,
    matterVisibility: visibility,
    otherReaders,
  };
  switch (subject.type) {
    case "import":
      return {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
        resourceId: workspaceId,
        workspaceId,
        metadata: {
          ...confirmation,
          files: subject.files.map(({ driveId, itemId }) => ({
            driveId,
            itemId,
          })),
        },
      };
    case "keep_up_to_date":
      return {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: subject.entityId,
        workspaceId,
        metadata: confirmation,
      };
    default:
      subject satisfies never;
      return panic("Unhandled SharePoint access subject", { subject });
  }
};
