import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { member, user as userTable } from "@/api/db/auth-schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { roleForDisplay } from "@/api/lib/permission-authorization";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type UserProfileRow = Pick<
  typeof userTable.$inferSelect,
  "email" | "image" | "name"
>;

const toUserProfile = (row: {
  readonly email: UserProfileRow["email"];
  readonly image: UserProfileRow["image"] | null;
  readonly name: UserProfileRow["name"] | null;
}) => ({
  email: row.email,
  image: row.image ?? null,
  name: row.name ?? null,
});

type UserProfileProjection = ReturnType<typeof toUserProfile>;
type MissingUserProfileColumn = UnprojectedColumns<
  UserProfileRow,
  UserProfileProjection
>;
type UnexpectedUserProfileColumn = UnbackedProjectionKeys<
  UserProfileRow,
  UserProfileProjection
>;
true satisfies MissingUserProfileColumn extends never ? true : never;
true satisfies UnexpectedUserProfileColumn extends never ? true : never;

const config = {
  effect: "unverified",
  contract: "patch",
  // Every member may read their own role; it decides only what an app
  // offers, and every request is still decided here.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "auth_plumbing" },
  access: "read",
} satisfies HandlerConfig;

/**
 * `GET /v1/me/role`: the caller's role in their active organization, the
 * session fact a browser reads from its auth session. A native app reads it
 * here to leave out the actions the role cannot take
 * (`@stll/permissions/role-grants`).
 */
const readMemberRole = createSafeRootHandler(
  config,
  async function* ({ memberRole, safeDb, session, user }) {
    const [profile] = yield* Result.await(
      safeDb(async (tx) =>
        tx
          .select({ image: userTable.image, name: userTable.name })
          .from(userTable)
          .innerJoin(member, eq(member.userId, userTable.id))
          .where(
            and(
              eq(userTable.id, user.id),
              eq(member.organizationId, session.activeOrganizationId),
            ),
          )
          .limit(1),
      ),
    );
    return Result.ok({
      role: roleForDisplay(memberRole),
      user: toUserProfile({
        email: user.email,
        image: profile?.image ?? null,
        name: profile?.name ?? null,
      }),
    });
  },
);

export default readMemberRole;
