import { panic } from "better-result";

import {
  listOrgSsoProvidersForMember,
  listRecentSecurityEmailsForUser,
  readUserSsoSignIn,
  rootDb,
} from "@/api/db/root";
import { readMemberOrganizationSsoProviders } from "@/api/handlers/auth/routes";
import { readBillingDraftSettings } from "@/api/handlers/desktop-time-entries/billing-draft-settings";
import resolveDesktopMatters from "@/api/handlers/desktop-time-entries/resolve";
import readFilesystemTree from "@/api/handlers/entities/filesystem-tree/get";
import readEntities from "@/api/handlers/entities/list";
import readVersions from "@/api/handlers/entities/versions/list";
import listSecurityEmails from "@/api/handlers/me/security-emails";
import readSsoSignIn from "@/api/handlers/me/sso-sign-in";
import readTwoFactorRequirement from "@/api/handlers/me/two-factor-requirement";
import {
  listBillingKnowledgeFiles,
  readBillingKnowledgeFile,
} from "@/api/handlers/organization-settings/billing-drafts";
import readBillingDraftConfiguration from "@/api/handlers/organization-settings/billing-drafts/get";
import readOrganizationSsoHandler from "@/api/handlers/organization-settings/sso/get";
import readOrganizationTwoFactorHandler from "@/api/handlers/organization-settings/two-factor/get";
import readMatterNumbering from "@/api/handlers/workspaces/matter-numbering/get";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { resolveMemberAuthorization } from "@/api/lib/auth";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { measureDesktopBillingDraftSettings } from "@/api/tests/read-scaling/desktop-billing-drafts";
import { measureDesktopMatterResolve } from "@/api/tests/read-scaling/desktop-matter-resolve";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";
import { measureReadFilesystemTree } from "@/api/tests/read-scaling/filesystem-tree";
import {
  measureBillingDraftConfiguration,
  measureBillingKnowledgeFile,
  measureBillingKnowledgeFiles,
} from "@/api/tests/read-scaling/organization-billing-drafts";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

/** The same endpoint definitions are mounted by the API and exercised by the harness. */
export const readScalingScenarios = [
  {
    name: "entity list",
    expectedRows: 10,
    definition: readEntities,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await readEntities.handler(
          asTestRaw<Parameters<typeof readEntities.handler>[0]>({
            workspaceId: fixture.workspaceId,
            user: { id: fixture.userId },
            session: { activeOrganizationId: fixture.organizationId },
            memberRole: sessionMemberRole("owner"),
            body: { limit: 10, fieldIds: fixture.propertyIds.slice(0, 1) },
            safeDb: fixture.safeDb,
            request: new Request("https://example.test/v1/entities/query"),
            route: "/v1/entities/:workspaceId/query" satisfies ApiRoutePath,
          }),
        );
        if (response instanceof HttpStatusResponse) {
          panic("Entity list scaling requires a successful handler response");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: response.items.length,
        };
      }),
  },
  {
    name: "filesystem tree",
    expectedRows: 10,
    definition: readFilesystemTree,
    measure: measureReadFilesystemTree,
  },
  {
    name: "version history",
    expectedRows: 10,
    definition: readVersions,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await readVersions.handler(
          asTestRaw<Parameters<typeof readVersions.handler>[0]>({
            workspaceId: fixture.workspaceId,
            user: { id: fixture.userId },
            session: { activeOrganizationId: fixture.organizationId },
            memberRole: sessionMemberRole("owner"),
            params: { entityId: fixture.versionEntityId },
            query: {},
            safeDb: fixture.safeDb,
            request: new Request("https://example.test/v1/entities/versions"),
            route:
              "/v1/entities/:workspaceId/entity/:entityId/versions" satisfies ApiRoutePath,
          }),
        );
        if (response instanceof HttpStatusResponse) {
          panic("Version scaling requires a successful handler response");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: response.versions.length,
        };
      }),
  },
  {
    name: "desktop billing draft settings",
    expectedRows: 1,
    definition: readBillingDraftSettings,
    measure: measureDesktopBillingDraftSettings,
  },
  {
    name: "desktop matter resolve",
    expectedRows: 10,
    definition: resolveDesktopMatters,
    measure: measureDesktopMatterResolve,
  },
  {
    name: "organization billing draft configuration",
    expectedRows: 1,
    definition: readBillingDraftConfiguration,
    measure: measureBillingDraftConfiguration,
  },
  {
    name: "billing knowledge file page",
    expectedRows: 20,
    definition: listBillingKnowledgeFiles,
    measure: measureBillingKnowledgeFiles,
  },
  {
    name: "billing knowledge file content",
    expectedRows: 1,
    definition: readBillingKnowledgeFile,
    measure: measureBillingKnowledgeFile,
  },
  {
    name: "matter-number convention",
    expectedRows: 1,
    definition: readMatterNumbering,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await readMatterNumbering.handler(
          asTestRaw<Parameters<typeof readMatterNumbering.handler>[0]>({
            safeDb: fixture.safeDb,
            user: { id: fixture.userId },
            session: { activeOrganizationId: fixture.organizationId },
            memberRole: sessionMemberRole("member"),
            request: new Request(
              "https://example.test/v1/workspaces/matter-numbering",
            ),
            route: "/v1/workspaces/matter-numbering" satisfies ApiRoutePath,
          }),
        );
        if (response instanceof HttpStatusResponse) {
          return panic(
            "Matter numbering scaling requires a successful handler response",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: 1,
        };
      }),
  },
  {
    name: "organization sso settings",
    expectedRows: 1,
    definition: readOrganizationSsoHandler,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await readOrganizationSsoHandler.handler(
          asTestRaw<Parameters<typeof readOrganizationSsoHandler.handler>[0]>({
            safeDb: fixture.safeDb,
            user: { id: fixture.userId },
            session: { activeOrganizationId: fixture.organizationId },
            memberRole: sessionMemberRole("owner"),
            request: new Request(
              "https://example.test/v1/organization-settings/sso",
            ),
            route: "/v1/organization-settings/sso" satisfies ApiRoutePath,
          }),
        );
        if (response instanceof HttpStatusResponse) {
          return panic(
            "Organization SSO settings scaling requires a successful handler response",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: 1,
        };
      }),
  },
  {
    name: "organization two-factor settings",
    expectedRows: 1,
    definition: readOrganizationTwoFactorHandler,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await readOrganizationTwoFactorHandler.handler(
          asTestRaw<
            Parameters<typeof readOrganizationTwoFactorHandler.handler>[0]
          >({
            safeDb: fixture.safeDb,
            user: { id: fixture.userId },
            session: { activeOrganizationId: fixture.organizationId },
            memberRole: sessionMemberRole("owner"),
            request: new Request(
              "https://example.test/v1/organization-settings/two-factor",
            ),
            route:
              "/v1/organization-settings/two-factor" satisfies ApiRoutePath,
          }),
        );
        if (response instanceof HttpStatusResponse) {
          return panic(
            "Organization two-factor settings scaling requires a successful handler response",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: 1,
        };
      }),
  },
  {
    // The route's database work is the member lookup it decides with; the
    // session it reads first is the auth library's own.
    name: "account two-factor requirement",
    expectedRows: 1,
    // One member lookup outside any transaction, as the route makes it.
    opensNoTransaction: true,
    definition: readTwoFactorRequirement,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const authorization = await resolveMemberAuthorization(
          {
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            authentication: {
              kind: "browser_session",
              sessionId: Bun.randomUUIDv7(),
            },
          },
          rootDb,
        );
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(
            JSON.stringify({ status: authorization?.twoFactorAccess.status }),
          ),
          rows: 1,
        };
      }),
  },
  {
    name: "member organization sso providers",
    expectedRows: 1,
    definition: readMemberOrganizationSsoProviders,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const providers = await listOrgSsoProvidersForMember({
          organizationId: fixture.organizationId,
          userId: fixture.userId,
        });
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify({ providers })),
          rows: 1,
        };
      }),
  },
  {
    name: "account sso sign-in",
    expectedRows: 1,
    definition: readSsoSignIn,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const signIn = await readUserSsoSignIn({ userId: fixture.userId });
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(signIn)),
          rows: 1,
        };
      }),
  },
  {
    name: "account security emails",
    expectedRows: 1,
    definition: listSecurityEmails,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const items = await listRecentSecurityEmailsForUser(fixture.userId);
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify({ items })),
          rows: 1,
        };
      }),
  },
];
