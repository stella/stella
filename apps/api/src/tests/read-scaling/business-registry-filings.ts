import { panic, Result } from "better-result";

import { sha256Hex } from "@stll/sha256/bun";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createSbirkaClient,
  createSbirkaFilingsCache,
} from "@/api/lib/business-registries/sbirka-access";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import {
  handleListBusinessRegistryFilings,
  handleReadBusinessRegistryFiling,
} from "@/api/mcp/business-registry-filing-tools";
import type { McpRequestContext } from "@/api/mcp/context";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

const RETRIEVED_AT = new Date(Date.UTC(2026, 11, 2, 10));
const DELIVERY_LINK_LIFETIME_MS = 60 * 60 * 1000;

const upstreamFixtureContext = (
  fixture: ReadFixture,
  testDependencies: NonNullable<McpRequestContext["testDependencies"]>,
) =>
  authorizedMcpContextForTest({
    accessibleWorkspaceIds: [fixture.workspaceId],
    accessibleWorkspaceIdSet: new Set([fixture.workspaceId]),
    accessibleWorkspaceStatusById: new Map([[fixture.workspaceId, "active"]]),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: fixture.organizationId,
    userId: fixture.userId,
    userEmail: "fixture@example.test",
    recordAuditEvent: async () => {
      await Promise.resolve();
    },
    safeDb: fixture.safeDb,
    scopedDb: async (run) => (await fixture.safeDb(run)).unwrap(),
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    testDependencies,
  });

export const measureBusinessRegistryFilings = async (fixture: ReadFixture) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    // Both cardinalities cross the fixed response page boundary.
    const filings = Array.from({ length: fixture.size * 4 }, (_, index) => {
      const document = 92_142_348 + index;
      return {
        id: `cz-sbirka:${document}:10001:70001`,
        reference: `B 99999/SL${315 + index}/MSPH`,
        types: ["účetní závěrka"],
        note: null,
        createdOn: "2026-03-10",
        receivedOn: "2026-03-31",
        filedOn: "2026-04-04",
        pages: 28,
        hasDigitalCopy: true,
        sourceUrl: `https://or.justice.cz/ias/ui/vypis-sl-detail?dokument=${document}&subjektId=10001&spis=70001`,
      };
    });
    let upstreamRequests = 0;
    const context = upstreamFixtureContext(fixture, {
      listSbirkaFilings: createSbirkaFilingsCache({
        now: () => 0,
        createClient: () => ({
          findSubject: async () => {
            upstreamRequests += 1;
            return await Promise.resolve(Result.ok("10001"));
          },
          listFilings: async () => {
            upstreamRequests += 1;
            return await Promise.resolve(Result.ok(filings));
          },
        }),
      }),
    });
    const response = await handleListBusinessRegistryFilings({
      args: {
        registry: "cz-sbirka-listin",
        query: "99000008",
        type: "účetní závěrka",
        year: 2026,
      },
      context,
    });
    if (
      isMcpEgressPlan(response) ||
      response.status !== "success" ||
      response.data.nextCursor === null
    ) {
      return panic(
        "A Czech business registry scaling fixture must return a page with a continuation",
      );
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(response.data)),
      rows: response.data.filings.length,
      upstreamRequests,
    };
  });

const filingId = "cz-sbirka:90000001:10001:70001";
const sourceUrl =
  "https://or.justice.cz/ias/ui/vypis-sl-detail?dokument=90000001&subjektId=10001&spis=70001";
const contentType = "application/xhtml+xml";

export const measureBusinessRegistryFilingRead = async (fixture: ReadFixture) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    // Select the last attachment so a growth-dependent retry or fetch would be visible.
    const attachments = Array.from({ length: fixture.size }, (_, index) => ({
      id: `cz-sbirka-attachment:${index.toString(16).padStart(64, "0")}`,
      filename: `priloha-${index}.xhtml`,
      pages: null,
      advertisedSizeBytes: null,
      downloadUrl: `https://or.justice.cz/ias/content/download?id=${index.toString(16).padStart(32, "0")}`,
    }));
    const selected =
      attachments.at(-1) ?? panic("The filing has no attachments");
    const bytes = new TextEncoder().encode(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Výroční zpráva</p></body></html>',
    );
    const digest = sha256Hex(bytes);
    let upstreamRequests = 0;
    let sharedDeliveries = 0;
    const context = upstreamFixtureContext(fixture, {
      sbirkaClientForActor: () => ({
        ...createSbirkaClient({
          sha256Hex,
          send: () => panic("Unexpected filing transport in scaling fixture"),
          reserveRequest: () =>
            panic("Unexpected filing lookup in scaling fixture"),
        }),
        resolveFiling: async () => {
          upstreamRequests += 1;
          return await Promise.resolve(
            Result.ok({
              id: filingId,
              reference: "B 99999/SL315/MSPH",
              sourceUrl,
              attachments,
            }),
          );
        },
        download: async (attachment) => {
          if (attachment.id !== selected.id) {
            return panic("The read did not download the selected attachment");
          }
          upstreamRequests += 1;
          return await Promise.resolve(
            Result.ok({
              bytes,
              filename: selected.filename,
              contentType,
              sha256: digest,
              retrievedAt: RETRIEVED_AT.toISOString(),
            }),
          );
        },
      }),
      // Measure how often selection delegates delivery. The shared store owns its own DB admission.
      storeFileDelivery: async ({
        bytes: scannedBytes,
        sourceUrl: deliveredSourceUrl,
      }) => {
        sharedDeliveries += 1;
        return await Promise.resolve(
          Result.ok({
            delivery: {
              fileName: selected.filename,
              contentType,
              sizeBytes: scannedBytes.byteLength,
              sha256: digest,
              downloadUrl: "https://files.example.test/delivered-filing",
              expiresAt: new Date(
                RETRIEVED_AT.getTime() + DELIVERY_LINK_LIFETIME_MS,
              ).toISOString(),
              ...(deliveredSourceUrl === undefined
                ? {}
                : { source_url: deliveredSourceUrl }),
            },
            uploadId: toSafeId<"fileComparisonUpload">(
              "019c4000-0000-7000-8000-000000000001",
            ),
          }),
        );
      },
    });
    const response = await handleReadBusinessRegistryFiling({
      args: {
        filing_id: filingId,
        attachment_id: selected.id,
        include_text: false,
      },
      context,
    });
    if (isMcpEgressPlan(response) || response.status !== "success") {
      return panic(
        "A Czech business registry scaling fixture must deliver the requested filing",
      );
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(response.data)),
      rows: 1,
      upstreamRequests,
      sharedDeliveries,
    };
  });
