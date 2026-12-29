import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import {
  AUTH_EMAIL_CODE_LENGTH,
  AUTH_SIGN_IN_CODE_UNAVAILABLE_ERROR_CODE,
} from "@stll/auth-model";
import { compareCodeUnit } from "@stll/collation";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

// Constants only: safe to load before the fixture's environment is read.
import { SETTING_USER_ID } from "@/api/db/rls";

import { API_TEST_PRELOADS } from "../../../scripts/test-preloads";

const email = process.env["APP_REVIEW_ACCOUNT_EMAIL"];
const organizationId = process.env["APP_REVIEW_ORGANIZATION_ID"];

test("provisions one verified owner, rotates credentials, and refuses HTTP creation", async () => {
  if (!email || !organizationId) {
    panic("Isolated review account fixture is not configured");
  }
  const { getAuth, AUTH_REJECTION_BODY } = await import("@/api/lib/auth");
  const { readTwoFactorAccessOf } =
    await import("@/api/tests/helpers/two-factor-access");
  const { env } = await import("@/api/env");
  const { rootDb } = await import("@/api/db/root");
  const { user, verification, oauthResource } =
    await import("@/api/db/auth-schema");
  const { accountAuditLogs, auditLogs, userProfessionalUseAcceptances } =
    await import("@/api/db/schema");
  const { TENANT_SYSTEM_ACTOR } = await import("@/api/lib/system-audit/actors");
  const { brandPersistedOrganizationId, brandPersistedUserId } =
    await import("@/api/lib/safe-id-boundaries");
  const { getBetterAuthOAuthResources } =
    await import("@/api/lib/oauth-resource-policy");
  const { getAuthEndpointUrl } = await import("@/api/lib/auth/auth-paths");
  const { hashStoredCode } = await import("@/api/lib/auth/email-otp-storage");
  const { REVIEW_ACCOUNT_REFUSAL_MESSAGE } =
    await import("@/api/lib/auth/review-account-policy");
  const { MCP_DEFAULT_RESOURCE_SCOPES } = await import("@stll/api-contract");
  const { getMcpResourceUrl } = await import("@/api/mcp/constants");
  const { OAUTH_CONSENT_PAGE_PATH, readOAuthRedirect, registerOAuthClient } =
    await import("@/api/tests/helpers/oauth-grant");
  const { sendAuthRequest } = await import("@/api/tests/helpers/auth-request");
  const auth = getAuth();
  const context = await auth.$context;
  const config = {
    email: env.APP_REVIEW_ACCOUNT_EMAIL,
    organizationId: env.APP_REVIEW_ORGANIZATION_ID,
  };
  expect(config).toEqual({ email, organizationId });
  // Assert every audience before creating auth data, including audiences that
  // this account's OAuth grant does not request.
  const configuredResources = getBetterAuthOAuthResources();
  const storedResources = await rootDb
    .select({
      identifier: oauthResource.identifier,
      name: oauthResource.name,
      allowedScopes: oauthResource.allowedScopes,
      disabled: oauthResource.disabled,
    })
    .from(oauthResource);
  const normalizedResources = storedResources.map((stored) => {
    if (stored.allowedScopes === null) {
      return panic("Configured OAuth resource has no allowed scopes");
    }
    return {
      ...stored,
      allowedScopes: stored.allowedScopes.toSorted(compareCodeUnit),
    };
  });
  expect(storedResources).toHaveLength(configuredResources.length);
  for (const resource of configuredResources) {
    expect(normalizedResources).toContainEqual({
      ...resource,
      allowedScopes: resource.allowedScopes.toSorted(compareCodeUnit),
      disabled: false,
    });
  }
  const runCommand = async (
    command: "provision" | "set-password",
    secret = "",
  ) => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--preload",
        API_TEST_PRELOADS.environment,
        `${import.meta.dir}/../../scripts/review-account.ts`,
        command,
      ],
      env: process.env,
      // `set-password` reads the password and its repetition.
      stdin: new TextEncoder().encode(`${secret}\n${secret}\n`),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
      expect(child.signalCode, `${stdout}\n${stderr}`).toBeNull();
      return stdout.trim();
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  };
  const post = async (path: string, body: Record<string, unknown>) =>
    await sendAuthRequest(auth,
      new Request(getAuthEndpointUrl(path.slice(1)), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: env.FRONTEND_URL,
        },
        body: JSON.stringify(body),
      }),
    );
  const password = "review database fixture password";
  const rotatedPassword = "rotated review database fixture password";
  const ordinaryEmail = `ordinary-${Bun.randomUUIDv7()}@stella.dev`;
  try {
    const refused = await Result.tryPromise({
      try: async () =>
        await auth.api.createReviewAccountUser({
          body: { email: ordinaryEmail },
        }),
      catch: (cause) => cause,
    });
    expect(refused.isErr()).toBe(true);
    if (refused.isErr()) {
      expect(refused.error).toMatchObject({
        status: "FORBIDDEN",
        body: {
          code: "account_access_unavailable",
          message: REVIEW_ACCOUNT_REFUSAL_MESSAGE,
        },
      });
    }
    expect(
      await context.internalAdapter.findUserByEmail(ordinaryEmail),
    ).toBeNull();
    const httpCreationPaths = [
      {
        path: "/sign-up/email",
        status: 400,
        body: { message: "Self-host bootstrap is not available." },
      },
      {
        path: "/sign-in/email-otp",
        status: 403,
        body: {
          code: "account_access_unavailable",
          message: REVIEW_ACCOUNT_REFUSAL_MESSAGE,
        },
      },
    ];
    // No sign-in code is issued for the address; the one redeemed below
    // stands for a code stored before the account was restricted.
    const codeRequest = await post("/email-otp/send-verification-otp", {
      email,
      type: "sign-in",
    });
    expect(codeRequest.status).toBe(409);
    expect(await codeRequest.json()).toMatchObject({
      code: AUTH_SIGN_IN_CODE_UNAVAILABLE_ERROR_CODE,
    });
    const otp = "4".repeat(AUTH_EMAIL_CODE_LENGTH);
    await context.internalAdapter.createVerificationValue({
      identifier: `sign-in-otp-${email}`,
      value: `${hashStoredCode(otp)}:0`,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    });
    for (const { path, status, body } of httpCreationPaths) {
      const response = await post(path, {
        email,
        password,
        name: "Reviewer",
        otp,
      });
      expect(response.status, `${path}: ${await response.clone().text()}`).toBe(
        status,
      );
      expect(await response.json()).toMatchObject(body);
    }
    expect((await post("/review-account/create-user", { email })).status).toBe(
      404,
    );
    expect(await context.internalAdapter.findUserByEmail(email)).toBeNull();

    expect(await runCommand("provision")).toBe(
      JSON.stringify({
        outcome: "provisioned",
        user: "created",
        organization: "created",
        membership: "created",
        verificationsRevoked: 0,
        invitationsCanceled: 0,
      }),
    );
    const created = await rootDb.query.user.findFirst({
      where: { email: { eq: email } },
    });
    if (!created) {
      panic("Provision did not persist the fixture user");
    }
    expect(created.emailVerified).toBe(true);
    const memberships = await rootDb.query.member.findMany({
      where: { userId: { eq: created.id } },
    });
    expect(memberships).toHaveLength(1);
    expect(memberships.at(0)).toMatchObject({
      organizationId,
      role: "owner",
    });
    expect(
      await rootDb.query.member.findMany({
        where: { organizationId: { eq: organizationId } },
      }),
    ).toEqual(memberships);
    // FORCE RLS binds even owner reads of account history to the account.
    const creationHistory = await rootDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('${sql.raw(SETTING_USER_ID)}', ${created.id}, true)`,
      );
      return await tx
        .select({
          eventType: accountAuditLogs.eventType,
          resourceId: accountAuditLogs.resourceId,
        })
        .from(accountAuditLogs)
        .where(eq(accountAuditLogs.userId, brandPersistedUserId(created.id)));
    });
    expect(creationHistory).toContainEqual({
      eventType: "organization.created",
      resourceId: organizationId,
    });
    const firstAcceptances = await rootDb
      .select()
      .from(userProfessionalUseAcceptances)
      .where(eq(userProfessionalUseAcceptances.userId, created.id));
    expect(firstAcceptances.map((row) => row.source)).toEqual([
      "operator_provisioning",
    ]);

    await runCommand("set-password", password);
    const accounts = await context.internalAdapter.findAccounts(created.id);
    expect(accounts).toHaveLength(1);
    const credential = accounts.at(0);
    expect(credential).toMatchObject({
      providerId: "credential",
      accountId: created.id,
      userId: created.id,
    });
    if (!credential?.password) {
      panic("Set-password did not persist a credential hash");
    }
    expect(
      await context.password.verify({ hash: credential.password, password }),
    ).toBe(true);
    expect(credential.password).not.toBe(password);
    expect(await runCommand("provision")).toBe(
      JSON.stringify({
        outcome: "provisioned",
        user: "existing",
        organization: "existing",
        membership: "existing",
        verificationsRevoked: 0,
        invitationsCanceled: 0,
      }),
    );
    expect(
      await rootDb.query.user.findMany({ where: { email: { eq: email } } }),
    ).toEqual([created]);
    expect(
      await rootDb.query.member.findMany({
        where: { organizationId: { eq: organizationId } },
      }),
    ).toEqual(memberships);
    expect(
      await rootDb
        .select()
        .from(userProfessionalUseAcceptances)
        .where(eq(userProfessionalUseAcceptances.userId, created.id)),
    ).toEqual(firstAcceptances);
    expect(await context.internalAdapter.findAccounts(created.id)).toEqual(
      accounts,
    );

    const { default: requirement } =
      await import("@/api/handlers/me/two-factor-requirement");
    const { createHttpApp } = await import("@/api/http/app");
    const { routes } = await import("@/api/http/route");
    const { serveForTest } = await import("@/api/tests/helpers/test-server");
    const { errorBoundary } =
      await import("@/api/lib/observability/request-lifecycle");
    const path = "/v1/me/two-factor-requirement";
    await using server = serveForTest(
      createHttpApp({
        middleware: [errorBoundary],
        routes: routes({ [path]: { GET: requirement } }),
      }),
    );
    const headers = await Promise.all(
      [0, 1].map(async () => {
        const response = await post("/sign-in/email", { email, password });
        expect(response.status, await response.clone().text()).toBe(200);
        const cookie = response.headers
          .getSetCookie()
          .map((value) => value.split(";").at(0))
          .join("; ");
        const sessionHeaders = new Headers({ cookie });
        const active = await auth.api.getSession({
          headers: sessionHeaders,
          query: { disableCookieCache: true },
        });
        expect(active?.user.id).toBe(created.id);
        expect(active?.session.activeOrganizationId).toBe(organizationId);
        const access =
          (await readTwoFactorAccessOf(sessionHeaders)) ??
          panic("Expected a live review session before rotation");
        expect(access.role).toBe("owner");
        const before = await server.fetch(`http://localhost${path}`, {
          headers: sessionHeaders,
        });
        expect(before.status).toBe(200);
        expect(await before.json()).toMatchObject({ role: "owner" });
        return sessionHeaders;
      }),
    );
    expect(await context.internalAdapter.listSessions(created.id)).toHaveLength(
      2,
    );
    expect(await runCommand("set-password", rotatedPassword)).toBe(
      JSON.stringify({
        outcome: "password-set",
        sessionsRevoked: 2,
        verificationsRevoked: 0,
      }),
    );
    expect(await context.internalAdapter.listSessions(created.id)).toEqual([]);
    // Each password set leaves one audit event in the review organization,
    // stamped with the operator actor and carrying counts only.
    const passwordSetEvents = (
      await rootDb
        .select({
          userId: auditLogs.userId,
          performerId: auditLogs.performerId,
          metadata: auditLogs.metadata,
        })
        .from(auditLogs)
        .where(
          eq(
            auditLogs.organizationId,
            brandPersistedOrganizationId(organizationId),
          ),
        )
        .orderBy(auditLogs.createdAt, auditLogs.id)
    ).filter((row) => row.metadata?.["operation"] === "set-password");
    expect(passwordSetEvents).toEqual(
      [
        { sessionsRevoked: 0, verificationsRevoked: 0 },
        { sessionsRevoked: 2, verificationsRevoked: 0 },
      ].map((counts) => ({
        userId: TENANT_SYSTEM_ACTOR.reviewAccountOperator,
        performerId: TENANT_SYSTEM_ACTOR.reviewAccountOperator,
        metadata: { operation: "set-password", ...counts },
      })),
    );
    for (const sessionHeaders of headers) {
      expect(
        await auth.api.getSession({
          headers: sessionHeaders,
          query: { disableCookieCache: true },
        }),
      ).toBeNull();
      expect(await readTwoFactorAccessOf(sessionHeaders)).toBeNull();
      const afterRotation = await server.fetch(`http://localhost${path}`, {
        headers: sessionHeaders,
      });
      expect(afterRotation.status).toBe(401);
      expect(await afterRotation.json()).toEqual(AUTH_REJECTION_BODY[401]);
    }
    expect((await post("/sign-in/email", { email, password })).status).toBe(
      401,
    );
    const rotatedSignIn = await post("/sign-in/email", {
      email,
      password: rotatedPassword,
    });
    expect(rotatedSignIn.status).toBe(200);

    // The account authorizes an MCP client for its organization: the
    // provider's organization check must not trip the account's own rules.
    const client = await registerOAuthClient();
    const authorizeUrl = new URL(getAuthEndpointUrl("oauth2/authorize"));
    authorizeUrl.search = new URLSearchParams({
      client_id: client.clientId,
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      redirect_uri: "https://connector.example.test/oauth/callback",
      resource: getMcpResourceUrl(),
      response_type: "code",
      scope: MCP_DEFAULT_RESOURCE_SCOPES.join(" "),
      state: Bun.randomUUIDv7(),
    }).toString();
    const authorized = await sendAuthRequest(auth,
      new Request(authorizeUrl.href, {
        headers: {
          accept: "application/json",
          cookie: rotatedSignIn.headers
            .getSetCookie()
            .map((value) => value.split(";").at(0))
            .join("; "),
        },
      }),
    );
    expect(authorized.status, await authorized.clone().text()).toBe(200);
    expect((await readOAuthRedirect(authorized)).pathname).toBe(
      OAUTH_CONSENT_PAGE_PATH,
    );

    const rotatedAccounts = await context.internalAdapter.findAccounts(
      created.id,
    );
    expect(rotatedAccounts).toHaveLength(1);
    expect(rotatedAccounts.at(0)?.id).toBe(credential.id);
  } finally {
    await deleteOrganizationsForTest(rootDb, [organizationId]);
    // Account history is append-only and keeps the review account's row;
    // each run provisions its own random account.
    await rootDb.delete(user).where(eq(user.email, ordinaryEmail));
    await rootDb
      .delete(verification)
      .where(eq(verification.identifier, `sign-in-otp-${email}`));
  }
}, 75_000);
