import { panic, Result } from "better-result";
import {
  afterAll,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK, JWTPayload } from "jose";
import * as v from "valibot";

import { systemClock } from "@stll/test-kit";
import { dbClock } from "@stll/test-kit/db";

import {
  sendAuthRequest,
  testClientAddress,
} from "@/api/tests/helpers/auth-request";

/**
 * Claude auto-connect, driven through the real token endpoint: a Claude
 * organization's issuer, local here (a jose key pair whose discovery
 * document and key set a stubbed fetch serves), asserts a member, and the
 * endpoint answers an MCP access token or refuses.
 *
 * The client is a metadata-document client shaped like Claude's, served at
 * the discovery's own seam (`@better-auth/cimd/node`), as
 * `oauth-client-id-metadata-document.db.test.ts` does.
 */

const CLIENT_ID =
  "https://assistant.example.com/oauth/mcp-oauth-client-metadata";
const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";

await mock.module("@better-auth/cimd/node", () => ({
  fetchClientMetadataResource: (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== CLIENT_ID) {
      return new Response("not found", { status: 404 });
    }
    return Response.json({
      client_id: CLIENT_ID,
      client_name: "Assistant",
      grant_types: ["authorization_code", "refresh_token", JWT_BEARER],
      redirect_uris: ["https://assistant.example.com/api/mcp/auth_callback"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  },
}));

const {
  AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
  AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
} = await import("@stll/api-contract/ai-client-access");
const { AUDIT_ACTION } = await import("@stll/api-contract/audit-log");
const { TWO_FACTOR_ACCESS_STATUS } =
  await import("@stll/api-contract/two-factor-policy");
const {
  AUTO_CONNECT_SETTINGS_REFUSAL_CODE,
  MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION,
} = await import("@stll/api-contract/auto-connect");
const { createTestState } = await import("@stll/test-state");
const { AGENT_AUTH_JWKS_CACHE_MIN_MS } =
  await import("@/api/agent-auth/constants");
const {
  member,
  organizationAiClientPolicy,
  session,
  organizationSsoDomain,
  organizationSsoPendingMember,
  organizationSsoPolicy,
  organizationTrustedIssuer,
  organizationTwoFactorPolicy,
  user,
} = await import("@/api/db/auth-schema");
const {
  readOrgAutoConnectSettings,
  removeOrgAutoConnectIssuer,
  rootDb,
  trustOrgAutoConnectIssuer,
} = await import("@/api/db/root");
const { auditLogs } = await import("@/api/db/schema");
const { env } = await import("@/api/env");
const { createAuditRecorder } = await import("@/api/lib/audit-log");
const { getAuth, resolveCredentialMemberAdmission } =
  await import("@/api/lib/auth");
const { extractMcpSession } =
  await import("@/api/lib/auth/oauth-grant-admission");
const { AUTO_CONNECT_ISSUER_CLAIM } =
  await import("@/api/lib/auth/oauth-grant-identity");
const { oauthClientAiClientLookup } =
  await import("@/api/lib/auth/ai-client-connection");
const { admitAutoConnectGrant, organizationGrantRules } =
  await import("@/api/lib/auth/organization-grant-guard");
const { getAuthEndpointUrl, getAuthIssuerUrl } =
  await import("@/api/lib/auth/auth-paths");
const { toSafeId } = await import("@/api/lib/branded-types");
const { AUTH_CLIENT_ADDRESS_HEADER } = await import("@/api/lib/client-ip");
const { approveOrganizationSsoPendingMember } =
  await import("@/api/lib/db/sso-provisioning");
const { authenticateMcpRequest } = await import("@/api/mcp/auth");
const { getMcpResourceUrl } = await import("@/api/mcp/constants");
const { resolveMcpSessionContext } = await import("@/api/mcp/context");
const { McpOrganizationAccessError } = await import("@/api/mcp/errors");
const { auditRecorderDouble } =
  await import("@/api/tests/helpers/audit-recorder-double");
const { signInHuman } = await import("@/api/tests/helpers/human-session");
const { verifyWithLocalJwks } = await import("@/api/tests/helpers/local-jwks");
const { initAgentAuthTestDb, releaseAgentAuthTestDb } =
  await import("@/api/tests/helpers/mock-agent-auth-db");
const { createOrganization, unique } =
  await import("@/api/tests/helpers/sso-identity-provider");
const { answerOutboundStreams } =
  await import("@/api/tests/helpers/outbound-stream-answers");

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: every case signs people in and walks the token endpoint on an
// in-process database.
setDefaultTimeout(120_000);

const ISSUER_ORIGIN = "https://identity.anthropic.com";

type IssuerKeys = { privateKey: CryptoKey; publicJwk: JWK };

/** Issuer URL to its key set; the stubbed request serves each one's documents. */
const issuers = new Map<string, IssuerKeys>();

/** Issuers whose discovery document names a key set on another origin. */
const jwksElsewhere = new Set<string>();

/** Issuers whose discovery document answers a server error. */
const failingDiscovery = new Set<string>();

/** Issuers whose discovery document names another issuer. */
const discoveryNamingAnotherIssuer = new Set<string>();

/** Issuers whose key set answers a body that is not JSON. */
const garbledJwks = new Set<string>();

/** How often each issuer's discovery document was fetched. */
const discoveryFetches = new Map<string, number>();

/** How often each issuer's key set was fetched. */
const jwksFetches = new Map<string, number>();

const answerIssuer = (url: string): Response | undefined => {
  for (const [issuer, keys] of issuers) {
    if (url === `${issuer}/.well-known/openid-configuration`) {
      discoveryFetches.set(issuer, (discoveryFetches.get(issuer) ?? 0) + 1);
      if (failingDiscovery.has(issuer)) {
        return new Response("unavailable", { status: 503 });
      }
      return Response.json({
        issuer: discoveryNamingAnotherIssuer.has(issuer)
          ? `${issuer}-moved`
          : issuer,
        jwks_uri: jwksElsewhere.has(issuer)
          ? "https://keys.harbrook.example/jwks"
          : `${issuer}/jwks`,
      });
    }
    if (url === `${issuer}/jwks`) {
      jwksFetches.set(issuer, (jwksFetches.get(issuer) ?? 0) + 1);
      if (garbledJwks.has(issuer)) {
        return new Response("<html>maintenance</html>", { status: 200 });
      }
      return Response.json({ keys: [keys.publicJwk] });
    }
  }
  return undefined;
};

let restoreOutbound: () => void;

const newIssuer = async (): Promise<string> => {
  const issuer = `${ISSUER_ORIGIN}/issuers/${unique()}`;
  const { privateKey, publicKey } = await generateKeyPair("ES256", {
    extractable: true,
  });
  issuers.set(issuer, {
    privateKey,
    publicJwk: {
      ...(await exportJWK(publicKey)),
      kid: "issuer-key",
      alg: "ES256",
    },
  });
  return issuer;
};

testState.beforeAll(async () => {
  restoreOutbound = answerOutboundStreams(answerIssuer);
  await initAgentAuthTestDb();
});

afterAll(async () => {
  restoreOutbound();
  await releaseAgentAuthTestDb();
});

const ADMIN_REQUEST = () =>
  new Request(getAuthEndpointUrl("oauth2/token"), {
    headers: { "x-forwarded-for": testClientAddress() },
  });

type Organization = {
  organizationId: string;
  adminUserId: string;
  domain: string;
  issuer: string;
};

const userIdOf = async (email: string): Promise<string> =>
  (
    await rootDb
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email))
      .limit(1)
  ).at(0)?.id ?? panic(`no account for ${email}`);

/**
 * An organization with a DNS-verified domain that trusts a fresh issuer,
 * its owner signed in with an address on that domain.
 */
const organizationTrustingIssuer = async (): Promise<Organization> => {
  const domain = `t${unique()}.harbrook.example`;
  const adminEmail = `marketa.dvorakova@${domain}`;
  const admin = await signInHuman(adminEmail);
  const created = await createOrganization(admin, `harbrook-${unique()}`);
  const organizationId = created.id;
  const adminUserId = await userIdOf(adminEmail);
  await rootDb.insert(organizationSsoDomain).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    domain,
    verificationToken: `stella-sso-verify=${unique()}`,
    verifiedAt: dbClock.now(),
    createdBy: adminUserId,
  });
  const issuer = await newIssuer();
  const trusted = await trustOrgAutoConnectIssuer({
    organizationId: toSafeId<"organization">(organizationId),
    issuer,
    actorUserId: toSafeId<"user">(adminUserId),
    recordAuditEvent: createAuditRecorder({
      organizationId: toSafeId<"organization">(organizationId),
      workspaceId: null,
      userId: toSafeId<"user">(adminUserId),
      request: ADMIN_REQUEST(),
      server: null,
    }),
  });
  if (trusted.isErr()) {
    return panic(trusted.error.message);
  }
  return { organizationId, adminUserId, domain, issuer };
};

const addMember = async (organizationId: string, email: string) => {
  await signInHuman(email);
  await rootDb.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId: await userIdOf(email),
    role: "member",
    createdAt: dbClock.now(),
  });
};

// The endpoint checks an assertion against the real clock.
const nowSeconds = () => Math.floor(systemClock.now() / 1000);

type AssertionOptions = {
  issuer: string;
  claims: JWTPayload;
  header?: Record<string, unknown>;
  /** Sign with another issuer's key, under this issuer's key id. */
  signingIssuer?: string;
};

const assertion = async ({
  issuer,
  claims,
  header = {},
  signingIssuer = issuer,
}: AssertionOptions): Promise<string> => {
  const keys = issuers.get(signingIssuer) ?? panic("unknown issuer");
  return await new SignJWT(claims)
    .setProtectedHeader({
      alg: "ES256",
      typ: "oauth-id-jag+jwt",
      kid: "issuer-key",
      ...header,
    })
    .sign(keys.privateKey);
};

/** The claims Claude asserts for `email`, for `organization`. */
const claudeClaims = (
  { issuer, organizationId }: Organization,
  email: string,
  overrides: JWTPayload = {},
): JWTPayload => {
  // One clock reading: two could straddle a second and outlive the limit.
  const issuedAt = nowSeconds();
  return {
    iss: issuer,
    sub: `user_${unique()}`,
    aud: getAuthIssuerUrl(),
    aud_tenant: organizationId,
    client_id: CLIENT_ID,
    email,
    jti: Bun.randomUUIDv7(),
    iat: issuedAt,
    exp: issuedAt + 300,
    resource: getMcpResourceUrl(),
    ...overrides,
  };
};

const requestToken = async (
  signed: string,
  extra: Record<string, string> = {},
): Promise<Response> => {
  const address = testClientAddress();
  return await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("oauth2/token"), {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-for": address,
        [AUTH_CLIENT_ADDRESS_HEADER]: address,
      },
      body: new URLSearchParams({
        grant_type: JWT_BEARER,
        assertion: signed,
        client_id: CLIENT_ID,
        ...extra,
      }),
    }),
  );
};

const errorSchema = v.looseObject({
  error: v.string(),
  error_description: v.optional(v.string()),
});

const tokenSchema = v.looseObject({
  access_token: v.pipe(v.string(), v.minLength(1)),
  token_type: v.string(),
  expires_in: v.number(),
});

const readError = async (response: Response) => {
  expect(response.status).toBe(400);
  return v.parse(errorSchema, await response.json());
};

/** The one answer every refused assertion gets, whichever check refused it. */
const ASSERTION_REFUSAL = {
  error: "invalid_grant",
  error_description: "The assertion is not valid for this server.",
};

const auditActions = async (organizationId: string) =>
  (
    await rootDb
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(
        eq(auditLogs.organizationId, toSafeId<"organization">(organizationId)),
      )
  ).map((row) => row.action);

let org: Organization;
let otherOrg: Organization;

testState.beforeAll(async () => {
  org = await organizationTrustingIssuer();
  otherOrg = await organizationTrustingIssuer();
});

describe("a valid assertion for a member", () => {
  test("answers a short-lived MCP access token and no refresh token", async () => {
    const email = `jan.koudelka@${org.domain}`;
    await addMember(org.organizationId, email);

    const response = await requestToken(
      await assertion({
        issuer: org.issuer,
        claims: claudeClaims(org, email),
      }),
      { scope: "stella:search stella:read offline_access" },
    );

    expect(response.status).toBe(200);
    const body = v.parse(tokenSchema, await response.json());
    expect(body).not.toHaveProperty("refresh_token", expect.any(String));
    expect(body.token_type.toLowerCase()).toBe("bearer");
    expect(body.expires_in).toBeGreaterThan(0);
    expect(body.expires_in).toBeLessThanOrEqual(3600);
    const verify = await verifyWithLocalJwks();
    const claims = await verify(body.access_token, {
      verifyOptions: { audience: getMcpResourceUrl() },
    });
    expect(claims.sub).toBe(await userIdOf(email));
    expect(claims["org_id"]).toBe(org.organizationId);
    expect(String(claims["scope"]).split(" ").toSorted()).toEqual([
      "stella:read",
      "stella:search",
    ]);
    expect(await auditActions(org.organizationId)).toContain(
      AUDIT_ACTION.AUTO_CONNECT_TOKEN_ISSUED,
    );
  });

  test("drops a requested scope the client is not offered, as an interactive sign-in does", async () => {
    const email = `hana.dolezalova@${org.domain}`;
    await addMember(org.organizationId, email);

    const response = await requestToken(
      await assertion({
        issuer: org.issuer,
        claims: claudeClaims(org, email),
      }),
      { scope: "stella:read stella:admin_read" },
    );

    expect(response.status).toBe(200);
    const body = v.parse(tokenSchema, await response.json());
    const verify = await verifyWithLocalJwks();
    const claims = await verify(body.access_token, {
      verifyOptions: { audience: getMcpResourceUrl() },
    });
    expect(String(claims["scope"]).split(" ")).toEqual(["stella:read"]);
  });

  test("never carries a scope beyond the assertion's, even one the client is offered", async () => {
    const email = `radek.cerny@${org.domain}`;
    await addMember(org.organizationId, email);

    const response = await requestToken(
      await assertion({
        issuer: org.issuer,
        claims: claudeClaims(org, email, {
          scope: "stella:read stella:admin_read",
        }),
      }),
    );

    expect(response.status).toBe(200);
    const body = v.parse(tokenSchema, await response.json());
    const verify = await verifyWithLocalJwks();
    const claims = await verify(body.access_token, {
      verifyOptions: { audience: getMcpResourceUrl() },
    });
    expect(String(claims["scope"]).split(" ")).toEqual(["stella:read"]);
  });

  test("is refused when nothing the assertion grants is offered to the client", async () => {
    const email = `iveta.kralova@${org.domain}`;
    await addMember(org.organizationId, email);

    const body = await readError(
      await requestToken(
        await assertion({
          issuer: org.issuer,
          claims: claudeClaims(org, email, { scope: "stella:admin_read" }),
        }),
      ),
    );

    expect(body.error).toBe("invalid_scope");
  });

  test("is refused when nothing the request names is offered, not given every offered scope", async () => {
    const email = `ondrej.havlik@${org.domain}`;
    await addMember(org.organizationId, email);

    const body = await readError(
      await requestToken(
        await assertion({
          issuer: org.issuer,
          claims: claudeClaims(org, email),
        }),
        { scope: "stella:admin_read" },
      ),
    );

    expect(body.error).toBe("invalid_scope");
  });

  test("spends its jti per issuer: another issuer's assertion with the same jti passes", async () => {
    const email = `zdenek.marek@${org.domain}`;
    const otherEmail = `zdenek.marek@${otherOrg.domain}`;
    await addMember(org.organizationId, email);
    await addMember(otherOrg.organizationId, otherEmail);
    const jti = Bun.randomUUIDv7();

    const first = await requestToken(
      await assertion({
        issuer: org.issuer,
        claims: claudeClaims(org, email, { jti }),
      }),
    );
    const second = await requestToken(
      await assertion({
        issuer: otherOrg.issuer,
        claims: claudeClaims(otherOrg, otherEmail, { jti }),
      }),
    );

    expect([first.status, second.status]).toEqual([200, 200]);
  });

  test("matches the account whatever the address's case", async () => {
    const email = `ondrej.hruby@${org.domain}`;
    await addMember(org.organizationId, email);

    const response = await requestToken(
      await assertion({
        issuer: org.issuer,
        claims: claudeClaims(org, email.toUpperCase()),
      }),
    );

    expect(response.status).toBe(200);
  });

  test("accepts the resource spelled with a trailing slash and an upper-case host", async () => {
    const email = `lucie.berankova@${org.domain}`;
    await addMember(org.organizationId, email);
    const resource = new URL(getMcpResourceUrl());
    const respelled = `${resource.protocol}//${resource.host.toUpperCase()}${resource.pathname}/`;

    const response = await requestToken(
      await assertion({
        issuer: org.issuer,
        claims: claudeClaims(org, email, { resource: respelled }),
      }),
      { resource: respelled },
    );

    expect(response.status).toBe(200);
  });
});

describe("a refused assertion", () => {
  const memberEmail = () => `vojtech.salek@${org.domain}`;

  testState.beforeAll(async () => {
    await addMember(org.organizationId, memberEmail());
  });

  const refusedWith = async (options: AssertionOptions) => {
    const body = await readError(await requestToken(await assertion(options)));
    expect(body).toEqual(ASSERTION_REFUSAL);
  };

  test("from an issuer no organization trusts", async () => {
    const stranger = await newIssuer();
    await refusedWith({
      issuer: stranger,
      claims: claudeClaims({ ...org, issuer: stranger }, memberEmail()),
    });
  });

  test("from another organization's issuer, naming this organization", async () => {
    await refusedWith({
      issuer: otherOrg.issuer,
      claims: claudeClaims({ ...org, issuer: otherOrg.issuer }, memberEmail()),
    });
  });

  test("signed with a key the issuer does not publish", async () => {
    await refusedWith({
      issuer: org.issuer,
      signingIssuer: otherOrg.issuer,
      claims: claudeClaims(org, memberEmail()),
    });
  });

  test("for another audience", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), {
        aud: "https://other-server.harbrook.example",
      }),
    });
  });

  test("for several audiences", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), {
        aud: [getAuthIssuerUrl(), "https://other-server.harbrook.example"],
      }),
    });
  });

  test("without a tenant", async () => {
    const { aud_tenant: _omitted, ...claims } = claudeClaims(
      org,
      memberEmail(),
    );
    await refusedWith({ issuer: org.issuer, claims });
  });

  test("for another tenant", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), {
        aud_tenant: otherOrg.organizationId,
      }),
    });
  });

  test("living longer than an assertion may", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), {
        iat: nowSeconds(),
        exp: nowSeconds() + 600,
      }),
    });
  });

  test("whose address the issuer says is not verified", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), { email_verified: false }),
    });
  });

  test("whose address verification is not a boolean", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), { email_verified: "false" }),
    });
  });

  test("whose scope claim names no scope", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), { scope: "   " }),
    });
  });

  test("from an issuer whose key set is on another origin", async () => {
    const elsewhere = await organizationTrustingIssuer();
    jwksElsewhere.add(elsewhere.issuer);
    const email = `petra.urbanova@${elsewhere.domain}`;
    await addMember(elsewhere.organizationId, email);

    await refusedWith({
      issuer: elsewhere.issuer,
      claims: claudeClaims(elsewhere, email),
    });
  });

  test("of another type", async () => {
    await refusedWith({
      issuer: org.issuer,
      header: { typ: "JWT" },
      claims: claudeClaims(org, memberEmail()),
    });
  });

  test("expired", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), {
        iat: nowSeconds() - 600,
        exp: nowSeconds() - 120,
      }),
    });
  });

  test("issued further in the future than the clock skew", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), {
        iat: nowSeconds() + 300,
        exp: nowSeconds() + 600,
      }),
    });
  });

  test("for another client", async () => {
    await refusedWith({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail(), {
        client_id: "https://other-client.harbrook.example/metadata",
      }),
    });
  });

  test("without a jti", async () => {
    const { jti: _omitted, ...claims } = claudeClaims(org, memberEmail());
    await refusedWith({ issuer: org.issuer, claims });
  });

  test("signed with a shared secret (HS256)", async () => {
    const hmac = await new SignJWT(claudeClaims(org, memberEmail()))
      .setProtectedHeader({ alg: "HS256", typ: "oauth-id-jag+jwt" })
      .sign(new TextEncoder().encode("a-shared-secret-of-thirty-two-bytes!"));
    expect(await readError(await requestToken(hmac))).toEqual(
      ASSERTION_REFUSAL,
    );
  });

  test("presented a second time", async () => {
    const signed = await assertion({
      issuer: org.issuer,
      claims: claudeClaims(org, memberEmail()),
    });
    expect((await requestToken(signed)).status).toBe(200);
    expect(await readError(await requestToken(signed))).toEqual(
      ASSERTION_REFUSAL,
    );
  });

  test("whose issuer the organization removed", async () => {
    const removable = await organizationTrustingIssuer();
    const email = `radek.mares@${removable.domain}`;
    await addMember(removable.organizationId, email);
    const issuerRow =
      (
        await readOrgAutoConnectSettings(
          toSafeId<"organization">(removable.organizationId),
        )
      ).issuers.at(0) ?? panic("issuer not trusted");
    const removed = await removeOrgAutoConnectIssuer({
      organizationId: toSafeId<"organization">(removable.organizationId),
      issuerId: issuerRow.id,
      recordAuditEvent: createAuditRecorder({
        organizationId: toSafeId<"organization">(removable.organizationId),
        workspaceId: null,
        userId: toSafeId<"user">(removable.adminUserId),
        request: ADMIN_REQUEST(),
        server: null,
      }),
    });
    expect(removed.isOk()).toBe(true);

    await refusedWith({
      issuer: removable.issuer,
      claims: claudeClaims(removable, email),
    });
  });
});

describe("a valid assertion naming a resource", () => {
  test("stella does not serve is refused as an invalid target", async () => {
    const email = `petra.zemanova@${org.domain}`;
    await addMember(org.organizationId, email);

    const body = await readError(
      await requestToken(
        await assertion({
          issuer: org.issuer,
          claims: claudeClaims(org, email, {
            resource: "https://other-server.harbrook.example/mcp",
          }),
        }),
      ),
    );

    expect(body.error).toBe("invalid_target");
  });

  test("other than the request's is refused as an invalid target", async () => {
    const email = `tomas.kriz@${org.domain}`;
    await addMember(org.organizationId, email);

    const body = await readError(
      await requestToken(
        await assertion({
          issuer: org.issuer,
          claims: claudeClaims(org, email),
        }),
        { resource: "https://other-server.harbrook.example/mcp" },
      ),
    );

    expect(body.error).toBe("invalid_target");
  });
});

describe("a valid assertion for someone who is not a member", () => {
  const setProvisioningMode = async (
    organizationId: string,
    provisioningMode: "invite_only" | "admin_approval" | "jit_active",
  ) => {
    await rootDb
      .insert(organizationSsoPolicy)
      .values({ organizationId, requirement: "optional", provisioningMode })
      .onConflictDoUpdate({
        target: organizationSsoPolicy.organizationId,
        set: { provisioningMode },
      });
  };

  test("outside the organization's verified domains is refused, naming the domain", async () => {
    const body = await readError(
      await requestToken(
        await assertion({
          issuer: org.issuer,
          claims: claudeClaims(org, "jana.vlckova@elsewhere.harbrook.example"),
        }),
      ),
    );

    expect(body.error).toBe("access_denied");
    expect(body.error_description).toContain("verified");
  });

  test("of an invite-only organization is refused and no account is created", async () => {
    const invited = await organizationTrustingIssuer();
    await setProvisioningMode(invited.organizationId, "invite_only");
    const email = `karel.novotny@${invited.domain}`;

    const body = await readError(
      await requestToken(
        await assertion({
          issuer: invited.issuer,
          claims: claudeClaims(invited, email),
        }),
      ),
    );

    expect(body.error).toBe("access_denied");
    expect(body.error_description).toContain("administrator");
    const accounts = await rootDb
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email));
    expect(accounts).toEqual([]);
  });

  test("who was removed from an invite-only organization is refused", async () => {
    const leaving = await organizationTrustingIssuer();
    const email = `eva.prochazkova@${leaving.domain}`;
    await addMember(leaving.organizationId, email);
    await rootDb
      .delete(member)
      .where(
        and(
          eq(member.organizationId, leaving.organizationId),
          eq(member.userId, await userIdOf(email)),
        ),
      );

    const body = await readError(
      await requestToken(
        await assertion({
          issuer: leaving.issuer,
          claims: claudeClaims(leaving, email),
        }),
      ),
    );

    expect(body.error).toBe("access_denied");
  });

  test("of an organization that approves new members waits for approval", async () => {
    const approving = await organizationTrustingIssuer();
    await setProvisioningMode(approving.organizationId, "admin_approval");
    const email = `filip.kovar@${approving.domain}`;

    const body = await readError(
      await requestToken(
        await assertion({
          issuer: approving.issuer,
          claims: claudeClaims(approving, email),
        }),
      ),
    );

    expect(body.error).toBe("access_denied");
    expect(body.error_description).toContain("approval");
    const pending = await rootDb
      .select({ status: organizationSsoPendingMember.status })
      .from(organizationSsoPendingMember)
      .where(
        eq(
          organizationSsoPendingMember.organizationId,
          approving.organizationId,
        ),
      );
    expect(pending).toEqual([{ status: "pending" }]);
  });

  test("who was approved once and later removed waits for approval again", async () => {
    const approving = await organizationTrustingIssuer();
    await setProvisioningMode(approving.organizationId, "admin_approval");
    const email = `returning.member@${approving.domain}`;
    const signIn = async () =>
      await requestToken(
        await assertion({
          issuer: approving.issuer,
          claims: claudeClaims(approving, email),
        }),
      );
    const requests = async () =>
      await rootDb
        .select({
          id: organizationSsoPendingMember.id,
          status: organizationSsoPendingMember.status,
        })
        .from(organizationSsoPendingMember)
        .where(
          eq(
            organizationSsoPendingMember.organizationId,
            approving.organizationId,
          ),
        );
    expect((await readError(await signIn())).error).toBe("access_denied");
    const { id: pendingId } =
      (await requests()).at(0) ?? panic("the sign-in left no request");
    (
      await approveOrganizationSsoPendingMember(rootDb, {
        organizationId: toSafeId<"organization">(approving.organizationId),
        pendingId,
        reviewedBy: toSafeId<"user">(approving.adminUserId),
        recordAuditEvent: auditRecorderDouble(),
      })
    ).unwrap();
    expect((await signIn()).status).toBe(200);
    const membership = and(
      eq(member.organizationId, approving.organizationId),
      eq(member.userId, await userIdOf(email)),
    );
    await rootDb.delete(member).where(membership);

    const again = await readError(await signIn());
    expect(again.error).toBe("access_denied");
    expect(again.error_description).toContain("approval");
    expect(
      await rootDb.select({ id: member.id }).from(member).where(membership),
    ).toEqual([]);
    const waiting = await requests();
    expect(waiting.map(({ status }) => status)).toEqual(["pending"]);
    expect(waiting.at(0)?.id).not.toBe(pendingId);
  });

  test("of an organization that admits new members joins it and gets a token", async () => {
    const open = await organizationTrustingIssuer();
    await setProvisioningMode(open.organizationId, "jit_active");
    const email = `adela.svobodova@${open.domain}`;

    const response = await requestToken(
      await assertion({
        issuer: open.issuer,
        claims: claudeClaims(open, email),
      }),
    );

    expect(response.status).toBe(200);
    const userId = await userIdOf(email);
    const memberships = await rootDb
      .select({ role: member.role })
      .from(member)
      .where(
        and(
          eq(member.organizationId, open.organizationId),
          eq(member.userId, userId),
        ),
      );
    expect(memberships).toEqual([{ role: "member" }]);
    const account = (
      await rootDb
        .select({ emailVerified: user.emailVerified })
        .from(user)
        .where(eq(user.id, userId))
    ).at(0);
    expect(account?.emailVerified).toBe(true);
    expect(await auditActions(open.organizationId)).toEqual(
      expect.arrayContaining([
        AUDIT_ACTION.AUTO_CONNECT_ACCOUNT_CREATED,
        AUDIT_ACTION.AUTO_CONNECT_MEMBER_ACTIVATED,
        AUDIT_ACTION.AUTO_CONNECT_TOKEN_ISSUED,
      ]),
    );
  });

  test("asserted twice at once for a new address creates one account and connects both", async () => {
    const open = await organizationTrustingIssuer();
    await setProvisioningMode(open.organizationId, "jit_active");
    const email = `bohumil.vesely@${open.domain}`;

    const responses = await Promise.all(
      [0, 1].map(
        async () =>
          await requestToken(
            await assertion({
              issuer: open.issuer,
              claims: claudeClaims(open, email),
            }),
          ),
      ),
    );

    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    const accounts = await rootDb
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email));
    expect(accounts).toHaveLength(1);
    expect(
      (await auditActions(open.organizationId)).filter(
        (action) => action === AUDIT_ACTION.AUTO_CONNECT_ACCOUNT_CREATED,
      ),
    ).toHaveLength(1);
  });

  test("whose existing account never confirmed its address is reset before it is connected", async () => {
    const open = await organizationTrustingIssuer();
    await setProvisioningMode(open.organizationId, "jit_active");
    const email = `alena.mala@${open.domain}`;
    await signInHuman(email);
    const userId = await userIdOf(email);
    await rootDb
      .update(user)
      .set({ emailVerified: false })
      .where(eq(user.id, userId));
    const sessionsOf = async () =>
      await rootDb
        .select({ id: session.id })
        .from(session)
        .where(eq(session.userId, userId));
    expect(await sessionsOf()).not.toEqual([]);

    const response = await requestToken(
      await assertion({
        issuer: open.issuer,
        claims: claudeClaims(open, email),
      }),
    );

    expect(response.status).toBe(200);
    expect(await sessionsOf()).toEqual([]);
    const account = (
      await rootDb
        .select({ emailVerified: user.emailVerified })
        .from(user)
        .where(eq(user.id, userId))
    ).at(0);
    expect(account?.emailVerified).toBe(true);
  });

  test("whose existing unconfirmed account stores its address in another case is reset too", async () => {
    const open = await organizationTrustingIssuer();
    await setProvisioningMode(open.organizationId, "jit_active");
    const email = `bohumil.stastny@${open.domain}`;
    await signInHuman(email);
    const userId = await userIdOf(email);
    await rootDb
      .update(user)
      .set({ emailVerified: false, email: `Bohumil.Stastny@${open.domain}` })
      .where(eq(user.id, userId));
    const sessionsOf = async () =>
      await rootDb
        .select({ id: session.id })
        .from(session)
        .where(eq(session.userId, userId));
    expect(await sessionsOf()).not.toEqual([]);

    const response = await requestToken(
      await assertion({
        issuer: open.issuer,
        claims: claudeClaims(open, email),
      }),
    );

    expect(response.status).toBe(200);
    expect(await sessionsOf()).toEqual([]);
  });

  test("whose existing unconfirmed account the organization would refuse is left as it was", async () => {
    const invited = await organizationTrustingIssuer();
    await setProvisioningMode(invited.organizationId, "invite_only");
    const email = `stanislav.dusek@${invited.domain}`;
    await signInHuman(email);
    const userId = await userIdOf(email);
    await rootDb
      .update(user)
      .set({ emailVerified: false })
      .where(eq(user.id, userId));

    const body = await readError(
      await requestToken(
        await assertion({
          issuer: invited.issuer,
          claims: claudeClaims(invited, email),
        }),
      ),
    );

    expect(body.error).toBe("access_denied");
    const sessions = await rootDb
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, userId));
    expect(sessions).not.toEqual([]);
  });
});

describe("the organization's SSO and two-factor rules", () => {
  const trustedIssuerIdOf = async (organization: Organization) =>
    (
      await readOrgAutoConnectSettings(
        toSafeId<"organization">(organization.organizationId),
      )
    ).issuers.at(0)?.id ?? panic("issuer not trusted");

  test("do not hold back a member the trusted issuer vouches for, while it is trusted", async () => {
    const strict = await organizationTrustingIssuer();
    const email = `simona.horakova@${strict.domain}`;
    await addMember(strict.organizationId, email);
    await rootDb.insert(organizationTwoFactorPolicy).values({
      organizationId: strict.organizationId,
      requirement: "required",
    });
    const trustedIssuerId = await trustedIssuerIdOf(strict);

    const response = await requestToken(
      await assertion({
        issuer: strict.issuer,
        claims: claudeClaims(strict, email),
      }),
    );

    expect(response.status).toBe(200);
    const body = v.parse(tokenSchema, await response.json());
    const verify = await verifyWithLocalJwks();
    const claims = await verify(body.access_token, {
      verifyOptions: { audience: getMcpResourceUrl() },
    });
    expect(claims[AUTO_CONNECT_ISSUER_CLAIM]).toBe(trustedIssuerId);

    // Each request with the token is decided against the issuer's trust.
    const extracted = extractMcpSession(claims);
    const tokenSession = extracted.isOk()
      ? extracted.value
      : panic(extracted.error.message);
    const credential =
      tokenSession.credential?.type === "oauth_client"
        ? tokenSession.credential
        : panic("an app token");
    const admission = async () =>
      (
        await resolveCredentialMemberAdmission({
          userId: toSafeId<"user">(tokenSession.userId),
          organizationId: toSafeId<"organization">(strict.organizationId),
          appGrant: {
            sessionId: credential.grantSessionId ?? null,
            grantId: credential.grantId ?? null,
            autoConnectIssuerId: credential.autoConnectIssuerId ?? null,
          },
          aiClient: oauthClientAiClientLookup(credential.clientId),
        })
      )?.twoFactorAccess.status;
    expect(await admission()).toBe(TWO_FACTOR_ACCESS_STATUS.autoConnect);

    const removed = await removeOrgAutoConnectIssuer({
      organizationId: toSafeId<"organization">(strict.organizationId),
      issuerId: trustedIssuerId,
      recordAuditEvent: createAuditRecorder({
        organizationId: toSafeId<"organization">(strict.organizationId),
        workspaceId: null,
        userId: toSafeId<"user">(strict.adminUserId),
        request: ADMIN_REQUEST(),
        server: null,
      }),
    });
    expect(removed.isOk()).toBe(true);
    expect(await admission()).toBe(TWO_FACTOR_ACCESS_STATUS.setupRequired);
  });

  test("do not hold back a member of an organization that requires SSO", async () => {
    const sso = await organizationTrustingIssuer();
    const email = `vaclav.kubat@${sso.domain}`;
    await addMember(sso.organizationId, email);
    await rootDb
      .insert(organizationSsoPolicy)
      .values({
        organizationId: sso.organizationId,
        requirement: "required",
        provisioningMode: "invite_only",
      })
      .onConflictDoUpdate({
        target: organizationSsoPolicy.organizationId,
        set: { requirement: "required" },
      });

    const response = await requestToken(
      await assertion({
        issuer: sso.issuer,
        claims: claudeClaims(sso, email),
      }),
    );

    expect(response.status).toBe(200);
  });

  test("are waived for the auto-connect grant's own admission only", () => {
    const organizationId = toSafeId<"organization">(org.organizationId);
    const userId = toSafeId<"user">(org.adminUserId);
    const admitted = {};
    admitAutoConnectGrant(admitted, {
      organizationId,
      userId,
      trustedIssuerId: "trusted-issuer",
    });
    const rules = (
      endpoint: object,
      grantType: string | undefined,
      who?: { organizationId: typeof organizationId; userId: typeof userId },
    ) =>
      organizationGrantRules({
        endpoint,
        grantType,
        organizationId: who?.organizationId ?? organizationId,
        userId: who?.userId ?? userId,
      }).kind;

    expect(rules(admitted, JWT_BEARER)).toBe("auto_connect_exempt");
    // Every other grant on the same admitted request is held to the rules.
    for (const grantType of [
      "authorization_code",
      "refresh_token",
      "client_credentials",
      "urn:ietf:params:oauth:grant-type:device_code",
      undefined,
    ]) {
      expect(rules(admitted, grantType)).toBe("enforced");
    }
    // The grant itself, on a request it did not admit, or for anyone else.
    expect(rules({}, JWT_BEARER)).toBe("enforced");
    expect(
      rules(admitted, JWT_BEARER, {
        organizationId: toSafeId<"organization">(otherOrg.organizationId),
        userId,
      }),
    ).toBe("enforced");
    expect(
      rules(admitted, JWT_BEARER, {
        organizationId,
        userId: toSafeId<"user">(otherOrg.adminUserId),
      }),
    ).toBe("enforced");
  });
});

describe("the organization's AI assistant policy", () => {
  /**
   * An organization that requires two-factor, which auto-connect waives,
   * and lets only the members an administrator chose connect an AI
   * assistant, which it does not.
   */
  const limitedOrganization = async (): Promise<Organization> => {
    const limited = await organizationTrustingIssuer();
    await rootDb.insert(organizationTwoFactorPolicy).values({
      organizationId: limited.organizationId,
      requirement: "required",
    });
    return limited;
  };

  const limitToSelectedMembers = async (organizationId: string) => {
    await rootDb
      .insert(organizationAiClientPolicy)
      .values({ organizationId, mode: "allowed_members" });
  };

  const allowMember = async (organizationId: string, email: string) => {
    await rootDb
      .update(member)
      .set({ aiClientAccess: true })
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, await userIdOf(email)),
        ),
      );
  };

  const connect = async (organization: Organization, email: string) =>
    await requestToken(
      await assertion({
        issuer: organization.issuer,
        claims: claudeClaims(organization, email),
      }),
    );

  const accessTokenOf = async (response: Response): Promise<string> => {
    expect(response.status).toBe(200);
    return v.parse(tokenSchema, await response.json()).access_token;
  };

  /** An MCP request with the token, through the real token check. */
  const mcpWithToken = async (accessToken: string) => {
    const authenticated = await authenticateMcpRequest(accessToken, {
      resolveApiKeySession: async () =>
        panic("an auto-connect token is not an API key"),
    });
    if (Result.isError(authenticated)) {
      return authenticated;
    }
    return await Result.tryPromise({
      try: async () =>
        await resolveMcpSessionContext(authenticated.value, {
          request: new Request("https://harbrook.example/mcp"),
        }),
      catch: (cause) => cause,
    });
  };

  const refusedAtMcp = (outcome: Result<unknown, unknown>) =>
    Result.isError(outcome) &&
    outcome.error instanceof McpOrganizationAccessError &&
    outcome.error.refusal === AI_CLIENT_ACCESS_NOT_ALLOWED_CODE;

  test("refuses a member it does not allow, at the grant and on MCP", async () => {
    const limited = await limitedOrganization();
    const email = `radek.pospisil@${limited.domain}`;
    await addMember(limited.organizationId, email);
    // Connected while every member may connect one.
    const earlier = await accessTokenOf(await connect(limited, email));
    expect(Result.isOk(await mcpWithToken(earlier))).toBe(true);

    await limitToSelectedMembers(limited.organizationId);

    expect(await readError(await connect(limited, email))).toEqual({
      error: "invalid_grant",
      error_description: AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
      refusal: AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
    });
    expect(refusedAtMcp(await mcpWithToken(earlier))).toBe(true);
    const actions = await auditActions(limited.organizationId);
    expect(actions).toContain(AUDIT_ACTION.AI_CLIENT_ACCESS_REFUSED);
    // Only the token issued before the limit was ever issued.
    expect(
      actions.filter(
        (action) => action === AUDIT_ACTION.AUTO_CONNECT_TOKEN_ISSUED,
      ),
    ).toHaveLength(1);
  });

  test("connects a member it allows", async () => {
    const limited = await limitedOrganization();
    const email = `iveta.sedlackova@${limited.domain}`;
    await addMember(limited.organizationId, email);
    await limitToSelectedMembers(limited.organizationId);
    await allowMember(limited.organizationId, email);

    const token = await accessTokenOf(await connect(limited, email));

    expect(Result.isOk(await mcpWithToken(token))).toBe(true);
  });
});

describe("an issuer's documents", () => {
  test("are fetched once however many requests arrive together", async () => {
    const busy = await organizationTrustingIssuer();
    const email = `martin.blaha@${busy.domain}`;
    await addMember(busy.organizationId, email);

    const responses = await Promise.all(
      Array.from(
        { length: 5 },
        async () =>
          await requestToken(
            await assertion({
              issuer: busy.issuer,
              claims: claudeClaims(busy, email),
            }),
          ),
      ),
    );

    expect(responses.map(({ status }) => status)).toEqual([
      200, 200, 200, 200, 200,
    ]);
    expect(discoveryFetches.get(busy.issuer)).toBe(1);
  });

  test("are not fetched again right after a failure", async () => {
    const down = await organizationTrustingIssuer();
    failingDiscovery.add(down.issuer);
    const email = `renata.kolarova@${down.domain}`;
    await addMember(down.organizationId, email);
    const attempt = async () =>
      await readError(
        await requestToken(
          await assertion({
            issuer: down.issuer,
            claims: claudeClaims(down, email),
          }),
        ),
      );

    expect(await attempt()).toEqual(ASSERTION_REFUSAL);
    expect(await attempt()).toEqual(ASSERTION_REFUSAL);
    expect(discoveryFetches.get(down.issuer)).toBe(1);
  });

  test("a key set that is not JSON is not fetched again right after", async () => {
    const garbled = await organizationTrustingIssuer();
    garbledJwks.add(garbled.issuer);
    const email = `dusan.kopecky@${garbled.domain}`;
    await addMember(garbled.organizationId, email);
    const attempt = async () =>
      await readError(
        await requestToken(
          await assertion({
            issuer: garbled.issuer,
            claims: claudeClaims(garbled, email),
          }),
        ),
      );

    expect(await attempt()).toEqual(ASSERTION_REFUSAL);
    expect(await attempt()).toEqual(ASSERTION_REFUSAL);
    expect(jwksFetches.get(garbled.issuer)).toBe(1);
  });

  test("once they name another issuer, the cached key set no longer verifies", async () => {
    const moved = await organizationTrustingIssuer();
    const email = `lenka.vesela@${moved.domain}`;
    await addMember(moved.organizationId, email);
    const attempt = async () =>
      await requestToken(
        await assertion({
          issuer: moved.issuer,
          claims: claudeClaims(moved, email),
        }),
      );
    expect((await attempt()).status).toBe(200);

    discoveryNamingAnotherIssuer.add(moved.issuer);
    // Past the cache window, so the next request reads the document again.
    setSystemTime(
      new Date(systemClock.now() + AGENT_AUTH_JWKS_CACHE_MIN_MS + 1000),
    );
    try {
      expect(await readError(await attempt())).toEqual(ASSERTION_REFUSAL);
      // And while the failure is remembered, without reading it again.
      expect(await readError(await attempt())).toEqual(ASSERTION_REFUSAL);
      expect(discoveryFetches.get(moved.issuer)).toBe(2);
    } finally {
      setSystemTime();
    }
  });
});

describe("trusting issuers", () => {
  const recorder = (organization: Organization) =>
    createAuditRecorder({
      organizationId: toSafeId<"organization">(organization.organizationId),
      workspaceId: null,
      userId: toSafeId<"user">(organization.adminUserId),
      request: ADMIN_REQUEST(),
      server: null,
    });

  test("several organizations may trust one issuer, each reached only through its own tenant", async () => {
    const sharing = await organizationTrustingIssuer();
    const trusted = await trustOrgAutoConnectIssuer({
      organizationId: toSafeId<"organization">(sharing.organizationId),
      issuer: otherOrg.issuer,
      actorUserId: toSafeId<"user">(sharing.adminUserId),
      recordAuditEvent: recorder(sharing),
    });
    expect(trusted.isOk()).toBe(true);
    const email = `jiri.pokorny@${sharing.domain}`;
    await addMember(sharing.organizationId, email);

    const response = await requestToken(
      await assertion({
        issuer: otherOrg.issuer,
        claims: claudeClaims({ ...sharing, issuer: otherOrg.issuer }, email),
      }),
    );

    expect(response.status).toBe(200);
    const body = v.parse(tokenSchema, await response.json());
    const verify = await verifyWithLocalJwks();
    const claims = await verify(body.access_token, {
      verifyOptions: { audience: getMcpResourceUrl() },
    });
    expect(claims["org_id"]).toBe(sharing.organizationId);
    // The organization that first trusted it is not told of the second.
    expect(
      (
        await readOrgAutoConnectSettings(
          toSafeId<"organization">(otherOrg.organizationId),
        )
      ).issuers.map(({ issuer }) => issuer),
    ).toEqual([otherOrg.issuer]);
  });

  test("trusting the same issuer again converges on one row and one record", async () => {
    const again = await trustOrgAutoConnectIssuer({
      organizationId: toSafeId<"organization">(org.organizationId),
      issuer: org.issuer,
      actorUserId: toSafeId<"user">(org.adminUserId),
      recordAuditEvent: recorder(org),
    });

    expect(again.isOk()).toBe(true);
    const rows = await rootDb
      .select({ id: organizationTrustedIssuer.id })
      .from(organizationTrustedIssuer)
      .where(
        and(
          eq(organizationTrustedIssuer.organizationId, org.organizationId),
          eq(organizationTrustedIssuer.issuer, org.issuer),
        ),
      );
    expect(rows).toHaveLength(1);
    expect(
      (await auditActions(org.organizationId)).filter(
        (action) => action === AUDIT_ACTION.AUTO_CONNECT_ISSUER_TRUSTED,
      ),
    ).toHaveLength(1);
  });

  test("an organization trusts at most the limit", async () => {
    const full = await organizationTrustingIssuer();
    for (
      let index = 1;
      index < MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION;
      index += 1
    ) {
      const added = await trustOrgAutoConnectIssuer({
        organizationId: toSafeId<"organization">(full.organizationId),
        issuer: await newIssuer(),
        actorUserId: toSafeId<"user">(full.adminUserId),
        recordAuditEvent: recorder(full),
      });
      expect(added.isOk()).toBe(true);
    }

    const over = await trustOrgAutoConnectIssuer({
      organizationId: toSafeId<"organization">(full.organizationId),
      issuer: await newIssuer(),
      actorUserId: toSafeId<"user">(full.adminUserId),
      recordAuditEvent: recorder(full),
    });

    expect(over.isErr() && over.error.reason).toBe(
      AUTO_CONNECT_SETTINGS_REFUSAL_CODE.issuerLimitReached,
    );
  });

  test("removing an issuer of another organization finds nothing", async () => {
    const otherIssuer =
      (
        await readOrgAutoConnectSettings(
          toSafeId<"organization">(otherOrg.organizationId),
        )
      ).issuers.at(0) ?? panic("issuer not trusted");

    const removed = await removeOrgAutoConnectIssuer({
      organizationId: toSafeId<"organization">(org.organizationId),
      issuerId: otherIssuer.id,
      recordAuditEvent: recorder(org),
    });

    expect(removed.isErr() && removed.error.reason).toBe(
      AUTO_CONNECT_SETTINGS_REFUSAL_CODE.issuerNotFound,
    );
  });

  test("the settings name the organization's id as the tenant ID", async () => {
    const settings = await readOrgAutoConnectSettings(
      toSafeId<"organization">(org.organizationId),
    );

    expect(settings.tenantId).toBe(org.organizationId);
    expect(settings.issuers.map(({ issuer }) => issuer)).toEqual([org.issuer]);
  });
});
