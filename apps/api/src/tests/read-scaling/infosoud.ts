import { panic } from "better-result";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import {
  INFO_SOUD_LOOKUP_ARGS,
  infoSoudReplayBody,
  replayInfoSoudClient,
} from "@/api/mcp/__fixtures__/external-source/infosoud-replay";
import {
  COURT_PROCEEDING_DEFINITION,
  handleCourtProceedingTool,
} from "@/api/mcp/court-proceeding-tool";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { mcpToolArgs } from "@/api/tests/helpers/mcp-tool-args";

import type { seedEntityReadScaling } from "./entity-fixture";

export const measureInfoSoudLookup = async ({
  organizationId,
  safeDb,
  userId,
  workspaceId,
}: Awaited<ReturnType<typeof seedEntityReadScaling>>) => {
  const { client, requests } = replayInfoSoudClient(await infoSoudReplayBody());
  return await runWithMeasuredQueryCounter(async (counter) => {
    const result = await handleCourtProceedingTool(
      {
        args: mcpToolArgs(COURT_PROCEEDING_DEFINITION, INFO_SOUD_LOOKUP_ARGS),
        context: authorizedMcpContextForTest({
          accessibleWorkspaceIds: [workspaceId],
          accessibleWorkspaceIdSet: new Set([workspaceId]),
          accessibleWorkspaceStatusById: new Map(),
          accessibleWorkspaces: [],
          grantedScopes: [],
          memberRole: "owner",
          organizationId,
          userId,
          userEmail: "fixture@example.test",
          recordAuditEvent: () => panic("InfoSoud lookup does not mutate data"),
          safeDb,
          scopedDb: async (work) => (await safeDb(work)).unwrap(),
          thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
        }),
      },
      { infoSoudClient: client },
    );
    if (isMcpEgressPlan(result) || result.status !== "success") {
      return panic("InfoSoud scaling requires a successful lookup");
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(result.data)),
      rows: 1,
      requests: requests.length,
    };
  });
};
