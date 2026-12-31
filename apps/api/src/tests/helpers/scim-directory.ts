import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import {
  organizationSsoDomain,
  scimManagedConnection,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { createOrganizationScimToken } from "@/api/lib/auth/scim-management";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  createOrganization,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";

const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
export const SCIM_PATCH_SCHEMA =
  "urn:ietf:params:scim:api:messages:2.0:PatchOp";

const clock = createTestClock();

export type Directory = {
  owner: HumanBrowser;
  organizationId: SafeId<"organization">;
  domain: string;
  token: string;
  connectionId: string;
};

/** An organization with one DNS-verified domain and a SCIM token. */
export const createDirectory = async (
  label: string,
  ownerEmail?: (domain: string) => string,
): Promise<Directory> => {
  const domain = `${label}-${unique()}.test`;
  const owner = await signInHuman(
    ownerEmail?.(domain) ?? `scim-owner-${unique()}@stella.dev`,
  );
  const organizationId = brandPersistedOrganizationId(
    (await createOrganization(owner, label)).id,
  );
  await rootDb.insert(organizationSsoDomain).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    domain,
    verificationToken: `stella-sso-verify=${unique()}`,
    verifiedAt: new Date(clock.now()),
  });
  const created = await createOrganizationScimToken({
    organizationId,
    actorId: owner.userId,
    recordAuditEvent: auditRecorderDouble(),
  });
  const token = Result.isOk(created)
    ? created.value.bearerToken
    : panic(created.error.message);
  const [connection] = await rootDb
    .select({ connectionId: scimManagedConnection.connectionId })
    .from(scimManagedConnection)
    .where(
      and(
        eq(scimManagedConnection.provisioningDomainId, organizationId),
        eq(scimManagedConnection.status, "active"),
      ),
    );
  return {
    owner,
    organizationId,
    domain,
    token,
    connectionId:
      connection?.connectionId ?? panic("The SCIM token has no connection"),
  };
};

type ScimMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A SCIM client that hands its requests to `send`. */
export const scimClient =
  (send: (request: Request) => Promise<Response>) =>
  async (token: string, method: ScimMethod, path: string, body?: unknown) =>
    await send(
      new Request(getAuthEndpointUrl(`scim/v2/${path}`), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/scim+json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

/** Straight to the Better Auth handler. */
export const scimRequest = scimClient(
  async (request) => await sendAuthRequest(getAuth(), request),
);

export const userResource = (
  email: string,
  options: { active?: boolean; externalId?: string } = {},
) => ({
  schemas: [SCIM_USER_SCHEMA],
  userName: email,
  emails: [{ value: email, primary: true, type: "work" }],
  name: { givenName: "Fixture", familyName: "Person" },
  active: options.active ?? true,
  ...(options.externalId === undefined
    ? {}
    : { externalId: options.externalId }),
});
