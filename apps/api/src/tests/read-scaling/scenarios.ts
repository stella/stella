import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION } from "@stll/api-contract/auto-connect";

import {
  listOrgSsoProvidersForMember,
  listRecentSecurityEmailsForUser,
  readUserSsoSignIn,
} from "@/api/db/root";
import { organizationSettings, usageEvents } from "@/api/db/schema";
import { readMemberOrganizationSsoProviders } from "@/api/handlers/auth/routes";
import { readBillingDraftSettings } from "@/api/handlers/desktop-time-entries/billing-draft-settings";
import resolveDesktopMatters from "@/api/handlers/desktop-time-entries/resolve";
import listEntityCitations from "@/api/handlers/entities/citations/list";
import readFilesystemTree from "@/api/handlers/entities/filesystem-tree/get";
import readEntities from "@/api/handlers/entities/list";
import readGroupCounts from "@/api/handlers/entities/read-group-counts";
import readVersions from "@/api/handlers/entities/versions/list";
import invoiceAiActivity from "@/api/handlers/invoices/ai-activity";
import readNotificationPreferences from "@/api/handlers/me/notification-preferences/get";
import listSecurityEmails from "@/api/handlers/me/security-emails";
import readSsoSignIn from "@/api/handlers/me/sso-sign-in";
import readTwoFactorRequirement from "@/api/handlers/me/two-factor-requirement";
import readOrganizationAiClientsHandler from "@/api/handlers/organization-settings/ai-clients/get";
import readOrganizationAutoConnectHandler from "@/api/handlers/organization-settings/auto-connect/get";
import {
  listBillingKnowledgeFiles,
  readBillingKnowledgeFile,
} from "@/api/handlers/organization-settings/billing-drafts";
import readBillingDraftConfiguration from "@/api/handlers/organization-settings/billing-drafts/get";
import getDesigns from "@/api/handlers/organization-settings/document-designs/get";
import getLetterhead from "@/api/handlers/organization-settings/letterhead/get";
import readToolServices from "@/api/handlers/organization-settings/read-tool-services";
import readOrganizationSsoHandler from "@/api/handlers/organization-settings/sso/get";
import { ssoProviderUrls } from "@/api/handlers/organization-settings/sso/sso-urls";
import readOrganizationTwoFactorHandler from "@/api/handlers/organization-settings/two-factor/get";
import readMatterNumbering from "@/api/handlers/workspaces/matter-numbering/get";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { resolveMemberAuthorization } from "@/api/lib/auth";
import { listOrganizationScimTokens } from "@/api/lib/auth/scim-management";
import { createSafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { readOrganizationAiClientSettings } from "@/api/lib/db/ai-client-policy";
import type { AiClientPolicyDb } from "@/api/lib/db/ai-client-policy";
import { readOrganizationSsoSettings } from "@/api/lib/db/sso-management";
import type { SsoManagementDb } from "@/api/lib/db/sso-management";
import { readOrganizationAutoConnectSettings } from "@/api/lib/db/trusted-issuers";
import type { TrustedIssuerDb } from "@/api/lib/db/trusted-issuers";
import { readOrganizationTwoFactorSettings } from "@/api/lib/db/two-factor-policy";
import type { TwoFactorPolicyDb } from "@/api/lib/db/two-factor-policy";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { letterheadTemplate } from "@/api/tests/helpers/template-stories";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import { measureDesktopBillingDraftSettings } from "@/api/tests/read-scaling/desktop-billing-drafts";
import { measureDesktopMatterResolve } from "@/api/tests/read-scaling/desktop-matter-resolve";
import { measureDocumentCitations } from "@/api/tests/read-scaling/document-citations";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";
import { measureReadFilesystemTree } from "@/api/tests/read-scaling/filesystem-tree";
import {
  measureBillingDraftConfiguration,
  measureBillingKnowledgeFile,
  measureBillingKnowledgeFiles,
} from "@/api/tests/read-scaling/organization-billing-drafts";
import {
  seedMemberSession,
  seedOrganizationMembers,
} from "@/api/tests/read-scaling/organization-members";
import { seedOrganizationTrustedIssuers } from "@/api/tests/read-scaling/organization-trusted-issuers";

import { monthlyActivityScenarios } from "./monthly-activity";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

/** The same endpoint definitions are mounted by the API and exercised by the harness. */
export const readScalingScenarios = [
  ...monthlyActivityScenarios,
  {
    name: "draft invoice AI activity",
    definition: invoiceAiActivity,
    expectedRows: 1,
    measure: async ({
      db,
      workspaceId,
      userId,
      organizationId,
      size,
      safeDb,
    }: ReadFixture) => {
      await db.insert(usageEvents).values(
        Array.from({ length: size }, () => ({
          workspaceId,
          userId,
          organizationId,
          periodStart: new Date("2026-03-01T00:00:00Z"),
          periodEnd: new Date("2026-04-01T00:00:00Z"),
          createdAt: new Date("2026-03-15T00:00:00Z"),
          actionType: "chat" as const,
          modelRole: "chat",
          serviceTier: "standard" as const,
          unitsConsumed: 1,
        })),
      );
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await invoiceAiActivity.handler(
          asTestRaw<Parameters<typeof invoiceAiActivity.handler>[0]>({
            workspaceId,
            user: { id: userId },
            session: { activeOrganizationId: organizationId },
            memberRole: sessionMemberRole("owner"),
            safeDb,
            featureAccessSnapshot: enrolledTimeBillingSnapshot({
              organizationId,
              userId,
            }),
            body: { months: ["2026-03"] },
            request: new Request(
              "https://example.test/v1/invoices/draft/ai-activity",
              { method: "POST" },
            ),
            route:
              "/v1/invoices/:workspaceId/ai-activity" satisfies ApiRoutePath,
          }),
        );
        if (
          response instanceof HttpStatusResponse ||
          response.at(0)?.uses !== size
        ) {
          return panic(
            "Expected one activity total for the selected invoice month",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: response.length,
        };
      });
    },
  },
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
    name: "entity group counts",
    expectedRows: 1,
    definition: readGroupCounts,
    budget: { maxTransactionRoundTrips: 2 },
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await readGroupCounts.handler(
          asTestRaw<Parameters<typeof readGroupCounts.handler>[0]>({
            workspaceId: fixture.workspaceId,
            user: { id: fixture.userId },
            session: { activeOrganizationId: fixture.organizationId },
            memberRole: sessionMemberRole("owner"),
            body: { groupByPropertyId: "_kind" },
            safeDb: fixture.safeDb,
            request: new Request(
              "https://example.test/v1/entities/group-counts",
            ),
            route:
              "/v1/entities/:workspaceId/group-counts" satisfies ApiRoutePath,
          }),
        );
        if (response instanceof HttpStatusResponse) {
          panic(
            "Entity group counts scaling requires a successful handler response",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: response.counts.length,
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
    name: "document citations",
    expectedRows: 10,
    definition: listEntityCitations,
    measure: measureDocumentCitations,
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
    name: "document design catalog",
    expectedRows: 1,
    definition: getDesigns,
    measure: async (fixture: ReadFixture) => {
      const id = createSafeId<"organizationSettings">();
      const revision = Bun.randomUUIDv7();
      await fixture.db.insert(organizationSettings).values({
        id,
        organizationId: fixture.organizationId,
        letterheadRevision: revision,
        letterheadDocx: Buffer.from(await letterheadTemplate("Stationery")),
      });
      try {
        return await runWithMeasuredQueryCounter(async (counter) => {
          const response = await getDesigns.handler(
            asTestRaw<Parameters<typeof getDesigns.handler>[0]>({
              safeDb: fixture.safeDb,
              user: { id: fixture.userId },
              session: { activeOrganizationId: fixture.organizationId },
              memberRole: sessionMemberRole("member"),
              request: new Request(
                "https://example.test/v1/organization-settings/document-designs",
              ),
              route:
                "/v1/organization-settings/document-designs" satisfies ApiRoutePath,
            }),
          );
          if (
            response instanceof HttpStatusResponse ||
            !response.configured ||
            response.letterheads.length !== 0 ||
            response.designs.length !== 0 ||
            JSON.stringify(response).includes(revision)
          ) {
            return panic("Design catalog must reflect the active organization");
          }
          return {
            statements: counter.count,
            transactionRoundTrips: counter.transactions,
            responseBytes: Buffer.byteLength(JSON.stringify(response)),
            rows: 1,
          };
        });
      } finally {
        await fixture.db
          .delete(organizationSettings)
          .where(eq(organizationSettings.id, id));
      }
    },
  },
  {
    name: "organization letterhead status",
    expectedRows: 1,
    definition: getLetterhead,
    measure: async (fixture: ReadFixture) => {
      const id = createSafeId<"organizationSettings">();
      const revision = Bun.randomUUIDv7();
      await fixture.db.insert(organizationSettings).values({
        id,
        organizationId: fixture.organizationId,
        letterheadRevision: revision,
        letterheadDocx: Buffer.from(await letterheadTemplate("Stationery")),
      });
      try {
        return await runWithMeasuredQueryCounter(async (counter) => {
          const response = await getLetterhead.handler(
            asTestRaw<Parameters<typeof getLetterhead.handler>[0]>({
              safeDb: fixture.safeDb,
              user: { id: fixture.userId },
              session: { activeOrganizationId: fixture.organizationId },
              memberRole: sessionMemberRole("member"),
              request: new Request(
                "https://example.test/v1/organization-settings/letterhead",
              ),
              route:
                "/v1/organization-settings/letterhead" satisfies ApiRoutePath,
            }),
          );
          if (
            response instanceof HttpStatusResponse ||
            !response.configured ||
            response.revision !== revision
          ) {
            return panic(
              "Letterhead status must reflect the active organization",
            );
          }
          return {
            statements: counter.count,
            transactionRoundTrips: counter.transactions,
            responseBytes: Buffer.byteLength(JSON.stringify(response)),
            rows: 1,
          };
        });
      } finally {
        await fixture.db
          .delete(organizationSettings)
          .where(eq(organizationSettings.id, id));
      }
    },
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
    // The route reads the settings and the SCIM tokens; the settings are
    // read on the fixture's connection, where its members live.
    name: "organization sso settings",
    expectedRows: 1,
    definition: readOrganizationSsoHandler,
    measure: async (fixture: ReadFixture) => {
      await seedOrganizationMembers(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const [settings, scimTokens] = await Promise.all([
          readOrganizationSsoSettings(
            asTestRaw<SsoManagementDb>(fixture.db),
            fixture.organizationId,
            ssoProviderUrls,
          ),
          listOrganizationScimTokens(fixture.organizationId),
        ]);
        if (scimTokens.isErr() || settings.membersWithoutSsoCount === 0) {
          return panic(
            "Organization SSO settings scaling requires the seeded members and the SCIM tokens",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(
            JSON.stringify({ ...settings, scimTokens: scimTokens.value }),
          ),
          rows: 1,
        };
      });
    },
  },
  {
    // Every issuer an organization may trust, so the read is measured at
    // the bound every insert holds.
    name: "organization auto-connect settings",
    expectedRows: 1,
    // One issuer list read outside any transaction, as the route makes it.
    opensNoTransaction: true,
    definition: readOrganizationAutoConnectHandler,
    measure: async (fixture: ReadFixture) => {
      await seedOrganizationTrustedIssuers(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const settings = await readOrganizationAutoConnectSettings(
          asTestRaw<TrustedIssuerDb>(fixture.db),
          fixture.organizationId,
        );
        if (
          settings.issuers.length !== MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION
        ) {
          return panic(
            "Organization auto-connect settings scaling requires the seeded issuers",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(settings)),
          rows: 1,
        };
      });
    },
  },
  {
    name: "organization tool services",
    expectedRows: 1,
    definition: readToolServices,
    measure: async (fixture: ReadFixture) => {
      await seedOrganizationMembers(fixture);
      const id = createSafeId<"organizationSettings">();
      const organizationId = fixture.organizationId;
      const { ciphertext, iv } = await encryptContent(
        organizationId,
        "scaling fixture",
      );
      await fixture.db.insert(organizationSettings).values({
        id,
        organizationId,
        translateService: "deepl",
        deeplApiKeyEncrypted: ciphertext,
        deeplApiKeyIv: iv,
      });
      try {
        return await runWithMeasuredQueryCounter(async (counter) => {
          const route =
            "/v1/organization-settings/tool-services" satisfies ApiRoutePath;
          const response = await readToolServices.handler(
            asTestRaw<Parameters<typeof readToolServices.handler>[0]>({
              safeDb: fixture.safeDb,
              user: { id: fixture.userId },
              session: { activeOrganizationId: organizationId },
              memberRole: sessionMemberRole("owner"),
              request: new Request(`https://example.test${route}`),
              route,
            }),
          );
          if (
            response instanceof HttpStatusResponse ||
            !response.translate.options.some((option) => option.hasFirmKey) ||
            !response.translate.available
          ) {
            return panic(
              "Tool settings must reflect the organization's saved translation key",
            );
          }
          return {
            statements: counter.count,
            transactionRoundTrips: counter.transactions,
            responseBytes: Buffer.byteLength(JSON.stringify(response)),
            rows: 1,
          };
        });
      } finally {
        await fixture.db
          .delete(organizationSettings)
          .where(eq(organizationSettings.id, id));
      }
    },
  },
  {
    name: "organization AI assistant settings",
    expectedRows: 1,
    definition: readOrganizationAiClientsHandler,
    measure: async (fixture: ReadFixture) => {
      await seedOrganizationMembers(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const settings = await readOrganizationAiClientSettings(
          asTestRaw<AiClientPolicyDb>(fixture.db),
          { organizationId: fixture.organizationId, exemptClientIds: [] },
        );
        // The seeded members were never allowed one by one.
        if (settings.allowedMemberIds.length !== 0) {
          return panic(
            "Organization AI assistant settings scaling requires members nobody allowed",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(settings)),
          rows: 1,
        };
      });
    },
  },
  {
    // Two bounded lookups of the caller's own rows, whatever the firm's size.
    name: "account notification preferences",
    expectedRows: 1,
    definition: readNotificationPreferences,
    measure: async (fixture: ReadFixture) => {
      await seedOrganizationMembers(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await readNotificationPreferences.handler(
          asTestRaw<Parameters<typeof readNotificationPreferences.handler>[0]>({
            user: { id: fixture.userId },
            session: { activeOrganizationId: fixture.organizationId },
            memberRole: sessionMemberRole("owner"),
            safeDb: fixture.safeDb,
            request: new Request(
              "https://example.test/v1/me/notification-preferences",
            ),
            route: "/v1/me/notification-preferences" satisfies ApiRoutePath,
          }),
        );
        if (response instanceof HttpStatusResponse) {
          return panic(
            "Notification preferences scaling requires a successful handler response",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: 1,
        };
      });
    },
  },
  {
    name: "organization two-factor settings",
    expectedRows: 1,
    definition: readOrganizationTwoFactorHandler,
    measure: async (fixture: ReadFixture) => {
      await seedOrganizationMembers(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const settings = await readOrganizationTwoFactorSettings(
          asTestRaw<TwoFactorPolicyDb>(fixture.db),
          fixture.organizationId,
        );
        // Everyone the fixture seeded has yet to set two-factor up.
        if (settings.memberCounts.not_set_up !== fixture.size + 1) {
          return panic(
            "Organization two-factor settings scaling requires the seeded members",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(settings)),
          rows: 1,
        };
      });
    },
  },
  {
    // The route's database work is the member lookup it decides with; the
    // session it reads first is the auth library's own.
    name: "account two-factor requirement",
    expectedRows: 1,
    // One member lookup outside any transaction, as the route makes it.
    opensNoTransaction: true,
    definition: readTwoFactorRequirement,
    measure: async (fixture: ReadFixture) => {
      await seedOrganizationMembers(fixture);
      const sessionId = await seedMemberSession(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const authorization = await resolveMemberAuthorization(
          {
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            authentication: { kind: "browser_session", sessionId },
          },
          asTestRaw<Parameters<typeof resolveMemberAuthorization>[1]>(
            fixture.db,
          ),
        );
        if (authorization === null) {
          return panic(
            "Account two-factor requirement scaling requires the fixture's membership",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(
            JSON.stringify({ status: authorization.twoFactorAccess.status }),
          ),
          rows: 1,
        };
      });
    },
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
