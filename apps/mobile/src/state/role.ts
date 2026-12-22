import { Result } from "better-result";
import * as v from "valibot";

import { roleAllows } from "@stll/permissions/role-grants";
import type { PermissionInput } from "@stll/permissions/role-grants";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

const userProfileSchema = v.object({
  email: v.nullish(v.string()),
  image: v.nullish(v.string()),
  name: v.nullish(v.string()),
});

const roleSchema = v.object({
  role: v.pipe(v.string(), v.minLength(1)),
  user: v.optional(userProfileSchema),
});

export type CurrentUserProfile = {
  readonly email: string | null;
  readonly image: string | null;
  readonly name: string | null;
};

export type MemberIdentity = {
  readonly role: string;
  readonly user: CurrentUserProfile | null;
};

/** The person's role and profile in their organization, read from `/v1/me/role`. */
export const readMyRole = async ({
  fetch,
  source,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
}): Promise<Result<MemberIdentity, ApiError>> =>
  await Result.gen(async function* () {
    const response = yield* Result.await(
      requestApi({ fetch, path: "/v1/me/role", schema: roleSchema, source }),
    );
    return Result.ok({
      role: response.role,
      user:
        response.user === undefined
          ? null
          : {
              email: response.user.email ?? null,
              image: response.user.image ?? null,
              name: response.user.name ?? null,
            },
    });
  });

/**
 * Whether the person may do what `permissions` asks, by the grants the
 * server enforces and the web decides with. A role not known yet, or not
 * read, allows nothing: an action the server would refuse is not offered.
 */
export const roleCan = (
  role: string | null,
  permissions: PermissionInput,
): boolean => role !== null && roleAllows(role, permissions);
