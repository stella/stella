import type { GenericEndpointContext } from "@better-auth/core";
import {
  queueAfterTransactionHook,
  tryGetCurrentAuthEndpointContext,
} from "@better-auth/core/context";
import { APIError } from "@better-auth/core/error";
import type {
  SCIMIdentityResolution,
  SCIMIdentityResolutionContext,
  SCIMIdentityResolutionInput,
  SCIMProjectedUserState,
  SCIMScope,
  SCIMTransactionContext,
} from "@better-auth/scim";
import { scim } from "@better-auth/scim";
import { panic } from "better-result";
import { and, eq, ne } from "drizzle-orm";

import { member, scimUser, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { requireAuthAdapterTransaction } from "@/api/lib/auth/auth-adapter-transaction";
import type { DatabaseHookContext } from "@/api/lib/auth/database-hook-context";
import { keepAddressInReplacement } from "@/api/lib/auth/scim-removal-address";
import type { SafeId } from "@/api/lib/branded-types";
import { lockAccountRow } from "@/api/lib/db/account-row";
import { lockMemberAccessRow } from "@/api/lib/db/aggregate-lock";
import { lockAdmission } from "@/api/lib/db/member-admission/admit-member";
import type { AdmissionOutcome } from "@/api/lib/db/member-admission/admit-member";
import { admitFromDirectory } from "@/api/lib/db/member-admission/join-request";
import { isOrganizationVerifiedDomain } from "@/api/lib/db/sso-management";
import { endRunsWithoutAccessSoon } from "@/api/lib/desktop-runner/access-ended";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import type { NormalizedEmail } from "@/api/lib/email/normalized-email";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { revokeUserSseAccess } from "@/api/lib/sse";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import { isRecord } from "@/api/lib/type-guards";

export const SCIM_ALL_SCOPES: readonly SCIMScope[] = [
  "scim.users.read",
  "scim.users.write",
  "scim.groups.read",
  "scim.groups.write",
];

const SCIM_USERS_PATH = "/scim/v2/Users";
const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

/** RFC 7644 `scimType` values this policy refuses with. */
type ScimRefusalType = "invalidValue" | "mutability";

/**
 * A SCIM error response (RFC 7644 section 3.12). Thrown inside the plugin's
 * transaction, it rolls back every write of the request.
 */
const scimRefusal = (scimType: ScimRefusalType, detail: string): APIError => {
  const error = new APIError("BAD_REQUEST", {
    schemas: [SCIM_ERROR_SCHEMA],
    status: "400",
    scimType,
    detail,
  });
  error.message = detail;
  return error;
};

const emailDomain = (email: NormalizedEmail): string =>
  email.slice(email.lastIndexOf("@") + 1);

/** Refuses an address outside the organization's DNS-verified domains. */
const requireVerifiedDomain = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  email: NormalizedEmail,
): Promise<void> => {
  const domain = emailDomain(email);
  if (!(await isOrganizationVerifiedDomain(tx, { organizationId, domain }))) {
    throw scimRefusal(
      "invalidValue",
      `The email domain ${domain} is not a verified domain of this organization.`,
    );
  }
};

type ExistingUserRecord = {
  id: string;
  emailVerified?: boolean;
};

type ExistingMemberRecord = {
  id: string;
  role?: string;
};

type ScimRequestConnection = {
  connectionId: string;
  organizationId: SafeId<"organization">;
};

/** The connection that authenticated the SCIM request an endpoint context runs. */
const authenticatedScimConnection = (
  context: object,
): ScimRequestConnection => {
  const connection =
    "scimConnection" in context ? context.scimConnection : undefined;
  if (
    !isRecord(connection) ||
    typeof connection["id"] !== "string" ||
    typeof connection["provisioningDomainId"] !== "string"
  ) {
    return panic("A SCIM write ran without its authenticated connection");
  }
  return {
    connectionId: connection["id"],
    organizationId: brandPersistedOrganizationId(
      connection["provisioningDomainId"],
    ),
  };
};

/** The authenticated connection of a SCIM User request, or null for any other request. */
const scimUserRequestOf = (
  ctx: GenericEndpointContext,
): ScimRequestConnection | null => {
  if (!ctx.path.startsWith(SCIM_USERS_PATH)) {
    return null;
  }
  return authenticatedScimConnection(ctx.context);
};

/**
 * What the directory reads when it cannot add a person. That an administrator
 * removed them is no failure of its sync, and is not told it.
 */
const DIRECTORY_REFUSAL_MESSAGE = {
  account_deleted: "This person's account is being deleted.",
  seat_limit_reached: "Organization seat limit reached.",
  plan_limit_reached:
    "The organization's plan has no room for another member. Remove a member or add seats.",
  member_limit_reached:
    "The organization has as many members as it can have. Remove a member first.",
} as const satisfies Record<
  Exclude<
    Extract<AdmissionOutcome, { status: "refused" }>["reason"],
    "removed_by_administrator"
  >,
  string
>;

/**
 * The directory connection adding or removing a member. Reconciliation runs
 * inside the SCIM request that authenticated it; the server-only replay
 * endpoints carry no connection and are not used here.
 */
const reconcilingScimConnection = (
  organizationId: SafeId<"organization">,
): string => {
  const endpoint =
    tryGetCurrentAuthEndpointContext() ??
    panic("A SCIM reconciliation ran outside a SCIM request");
  const connection = authenticatedScimConnection(endpoint.context);
  if (connection.organizationId !== organizationId) {
    return panic("A SCIM reconciliation ran for another organization");
  }
  return connection.connectionId;
};

/** The SCIM User row a request names, by resource id or by `externalId`. */
const scimRequestResource = (ctx: GenericEndpointContext) => {
  const resourceId: unknown = ctx.params?.["userId"];
  if (typeof resourceId === "string") {
    return eq(scimUser.id, resourceId);
  }
  const externalId = isRecord(ctx.body) ? ctx.body["externalId"] : undefined;
  if (typeof externalId === "string") {
    return eq(scimUser.externalId, externalId);
  }
  return panic("A SCIM User write named no resource");
};

type ScimRequestSubject = {
  userId: SafeId<"user">;
  email: string;
  emailVerified: boolean;
  /** Their role in the directory's organization, null without a membership. */
  role: string | null;
};

/**
 * The user behind the SCIM User a request writes (the addressed resource on
 * PUT and PATCH, the retained resource with the same `externalId` when a POST
 * reprovisions one), read in one statement with their membership here.
 */
const readScimRequestSubject = async (
  tx: Transaction,
  ctx: GenericEndpointContext,
  request: ScimRequestConnection,
): Promise<ScimRequestSubject> => {
  const [subject] = await tx
    .select({
      userId: scimUser.userId,
      email: user.email,
      emailVerified: user.emailVerified,
      role: member.role,
    })
    .from(scimUser)
    .innerJoin(user, eq(user.id, scimUser.userId))
    .leftJoin(
      member,
      and(
        eq(member.userId, scimUser.userId),
        eq(member.organizationId, request.organizationId),
      ),
    )
    .where(
      and(
        eq(scimUser.connectionId, request.connectionId),
        scimRequestResource(ctx),
      ),
    )
    .limit(1);
  if (subject === undefined) {
    return panic("A SCIM User write found no SCIM User");
  }
  return {
    userId: brandPersistedUserId(subject.userId),
    email: subject.email,
    emailVerified: subject.emailVerified,
    role: subject.role,
  };
};

/**
 * Better Auth `user.create.before` policy for SCIM writes: a directory creates
 * accounts only inside the organization's verified domains. Runs in the
 * plugin's transaction, so a refusal leaves no user and no SCIM User behind.
 */
export const refuseScimUserOutsideVerifiedDomains = async (
  created: { email: string },
  ctx: DatabaseHookContext,
): Promise<void> => {
  if (!ctx) {
    return;
  }
  const request = scimUserRequestOf(ctx);
  if (request === null) {
    return;
  }
  await requireVerifiedDomain(
    requireAuthAdapterTransaction(),
    request.organizationId,
    normalizeEmail(created.email),
  );
};

/**
 * Better Auth `user.update.before` policy for SCIM writes. A directory may
 * correct a user's email until the person confirms it, only into one of the
 * organization's verified domains, and only while the user belongs to no other
 * organization. The email of an owner of this organization never changes here.
 */
export const refuseScimEmailChangeOutsideOrganization = async (
  update: { email?: string | undefined },
  ctx: DatabaseHookContext,
): Promise<void> => {
  if (!ctx || update.email === undefined) {
    return;
  }
  const request = scimUserRequestOf(ctx);
  if (request === null) {
    return;
  }
  const { connectionId, organizationId } = request;
  const tx = requireAuthAdapterTransaction();
  const { userId, email: storedEmail } = await readScimRequestSubject(
    tx,
    ctx,
    request,
  );
  const email = normalizeEmail(update.email);
  if (storedEmail === email) {
    return;
  }
  // A confirmation or a promotion at the same time decides first or waits, so
  // the rule reads both under their locks: the account, then the membership.
  await lockAccountRow(tx, userId);
  await lockMemberAccessRow({
    tx,
    organizationId,
    userId,
    purpose: "target",
    mode: "share",
  });
  const current = await readScimRequestSubject(tx, ctx, request);
  if (current.emailVerified) {
    throw scimRefusal(
      "mutability",
      "This person has confirmed their email address, so stella keeps it. A directory can change an email address only until the person confirms it.",
    );
  }
  if (current.role === "owner") {
    throw scimRefusal(
      "mutability",
      "This person is an owner of the organization, so stella keeps their email address. A directory cannot change the email address of an owner.",
    );
  }
  await requireVerifiedDomain(tx, organizationId, email);
  const [elsewhere] = await tx
    .select({ id: member.id })
    .from(member)
    .where(
      and(eq(member.userId, userId), ne(member.organizationId, organizationId)),
    )
    .limit(1);
  if (elsewhere !== undefined) {
    throw scimRefusal(
      "mutability",
      "This user belongs to another organization; their email cannot be changed by this directory.",
    );
  }
  await createBackgroundAuditRecorder({
    organizationId,
    workspaceId: null,
    userId: TENANT_SYSTEM_ACTOR.scimDirectory,
    execution: {
      performer: { type: "service", id: connectionId, name: null },
      trigger: { type: "system", source: "directory_provisioning" },
    },
  })(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    changes: { email: { old: current.email, new: email } },
    metadata: { change: "member-email-changed", userId },
  });
};

export type CreateScimProvisioningPluginOptions = {
  credentialHashSecret: string;
};

/** Named so declaration emit never has to spell the package's plugin type. */
export type ScimProvisioningPlugin = ReturnType<typeof scim>;

/** The package's type leaves these out; its runtime adds them for managed connections. */
const MANAGED_SCIM_TABLES = [
  "scimManagedConnection",
  "scimManagedCredential",
  "scimManagedConnectionEvent",
] as const;

/**
 * Inbound SCIM 2.0 service provider backed by `@better-auth/scim`.
 */
export const createScimProvisioningPlugin = ({
  credentialHashSecret,
}: CreateScimProvisioningPluginOptions): ScimProvisioningPlugin => {
  const resolveUser = async (
    input: SCIMIdentityResolutionInput,
    context: SCIMIdentityResolutionContext,
  ): Promise<SCIMIdentityResolution> => {
    const email = normalizeEmail(input.resource.primaryEmail);
    const existingUser = await context.database.findOne<ExistingUserRecord>({
      model: "user",
      where: [{ field: "email", value: email }],
    });
    if (!existingUser || existingUser.emailVerified !== true) {
      return { action: "create" };
    }
    // Only link an existing user when they are already a verified member of
    // this organization; never link across organizations on email alone.
    const existingMember = await context.database.findOne<ExistingMemberRecord>(
      {
        model: "member",
        where: [
          { field: "organizationId", value: input.provisioningDomainId },
          { field: "userId", value: existingUser.id },
        ],
      },
    );
    if (!existingMember) {
      return { action: "create" };
    }
    return {
      action: "link",
      userId: existingUser.id,
      profile: "preserve",
    };
  };

  const reconcileProjectedUser = async (
    input: SCIMProjectedUserState,
    context: SCIMTransactionContext,
  ): Promise<void> => {
    const organizationId = brandPersistedOrganizationId(
      input.provisioningDomainId,
    );
    const userId = brandPersistedUserId(input.userId);
    const existingMember = await context.database.findOne<ExistingMemberRecord>(
      {
        model: "member",
        where: [
          { field: "organizationId", value: organizationId },
          { field: "userId", value: userId },
        ],
      },
    );

    if (input.active) {
      if (existingMember) {
        return;
      }
      const tx = requireAuthAdapterTransaction();
      const admission = await lockAdmission(tx, {
        organizationId,
        userId,
        heldBy: {
          type: "directory_subject",
          // Acquire a row-level lock on the organization inside the SCIM
          // transaction so concurrent provisioning requests cannot
          // oversubscribe the member limits.
          holdOrganization: async () =>
            await context.database.update({
              model: "organization",
              where: [{ field: "id", value: organizationId }],
              update: { id: organizationId },
            }),
        },
      });
      const outcome = await admitFromDirectory(tx, {
        admission,
        connectionId: reconcilingScimConnection(organizationId),
        now: new Date(),
      });
      if (
        outcome.status === "refused" &&
        outcome.reason !== "removed_by_administrator"
      ) {
        throw new APIError("FORBIDDEN", {
          message: DIRECTORY_REFUSAL_MESSAGE[outcome.reason],
        });
      }
      return;
    }

    if (!existingMember) {
      return;
    }
    if (existingMember.role === "owner") {
      throw scimRefusal(
        "mutability",
        "Organization owners cannot be deprovisioned by the directory; transfer ownership in stella first.",
      );
    }
    // The same removal an administrator performs, in the plugin's
    // transaction: a refused step rolls the SCIM change back with it.
    const tx = requireAuthAdapterTransaction();
    await removeOrganizationMemberInTransaction(tx, {
      organizationId,
      memberId: existingMember.id,
      userId,
      actor: {
        type: "directory",
        connectionId: reconcilingScimConnection(organizationId),
      },
    });
    // Streams are authorized at connect time; close them once the removal
    // has committed, as the organization plugin's `afterRemoveMember` does.
    await queueAfterTransactionHook(async () => {
      await revokeUserSseAccess(userId, organizationId);
      endRunsWithoutAccessSoon({ organizationId, userId });
    });
  };

  const plugin = scim({
    connections: [],
    managedConnections: {
      credentialHashSecret,
      maxActiveCredentials: 5,
      lastUsedWriteIntervalSeconds: 300,
    },
    compatibility: {
      microsoftEntra: {
        acceptLegacyGroupSchema: true,
      },
    },
    identity: {
      resolveUser,
    },
    projection: {
      reconcileUser: reconcileProjectedUser,
    },
  });

  if (!MANAGED_SCIM_TABLES.every((table) => table in plugin.schema)) {
    return panic(
      "Managed SCIM schema missing when managedConnections is configured",
    );
  }
  return {
    ...plugin,
    endpoints: {
      ...plugin.endpoints,
      replaceSCIMUser: keepAddressInReplacement(
        plugin.endpoints.replaceSCIMUser,
      ),
    },
  };
};
