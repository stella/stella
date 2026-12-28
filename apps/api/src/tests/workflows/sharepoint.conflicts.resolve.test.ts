import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_REASON,
  SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT,
  SHAREPOINT_SYNC_CONFLICT_STATUS,
} from "@stll/api-contract/sharepoint";
import { withTestConfig } from "@stll/test-state";

import {
  entityVersions,
  organizationSettings,
  sharepointFileLinks,
  sharepointSyncConflicts,
} from "@/api/db/schema";
import { env } from "@/api/env";
import listConflicts from "@/api/handlers/sharepoint/conflicts/list";
import resolveConflict from "@/api/handlers/sharepoint/conflicts/resolve";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  expectNoChange,
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  resolveConflict,
  "a dismissed sync conflict leaves the document's open list, both of its versions and its other conflict stay, and dismissing it again says it was already decided",
  async (verify, fixture) => {
    const { people, request, eventsAbout, ids, testDb } =
      await rlsActors(fixture);
    await testDb
      .update(organizationSettings)
      .set({ sharepointConnectionEnabled: true });
    const linkId = createSafeId<"sharepointFileLink">();
    await testDb.insert(sharepointFileLinks).values({
      id: linkId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
      driveId: "b!matterDocuments",
      itemId: "01LEASE",
      webUrl: "https://contoso.sharepoint.com/lease",
      remoteEtag: '"{7A3C},1"',
      remoteContentHash: "0".repeat(64),
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      syncUserId: people.lawyer.userId,
      nextCheckAt: new Date("2026-03-10T09:00:00Z"),
      createdBy: people.lawyer.userId,
    });
    const refused = async (versionNumber: number) => {
      const localVersionId = createSafeId<"entityVersion">();
      const id = createSafeId<"sharepointSyncConflict">();
      const createdAt = new Date(`2026-03-0${versionNumber}T09:00:00Z`);
      await testDb.insert(entityVersions).values({
        id: localVersionId,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        versionNumber,
      });
      await testDb.insert(sharepointSyncConflicts).values({
        id,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        linkId,
        localVersionId,
        userId: people.lawyer.userId,
        reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged,
        createdAt,
      });
      return { id, localVersionId, createdAt };
    };
    const conflict = await refused(8);
    const other = await refused(9);
    const input = (
      by: keyof typeof people,
      resolution: (typeof SHAREPOINT_SYNC_CONFLICT_DECISION)[
        "compared" | "dismissed"] = SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
    ) => {
      const workspaceId = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(resolveConflict, {
        by,
        matter: workspaceId,
        method: "POST",
        route:
          "/v1/sharepoint/conflicts/:workspaceId/:entityId/:conflictId/resolve",
        params: {
          workspaceId,
          entityId: ids.entityA1,
          conflictId: conflict.id,
        },
        body: v.parse(resolveConflict.config.body, { resolution }),
      });
    };
    const listed = v.object({
      conflicts: v.array(v.object({ id: v.string() })),
    });
    const read = async () => {
      const { conflicts } = await shownBy(
        listConflicts,
        listed,
        request(listConflicts, {
          by: "owner",
          matter: ids.wsA1,
          method: "GET",
          route: "/v1/sharepoint/conflicts/:workspaceId/:entityId",
          params: { workspaceId: ids.wsA1, entityId: ids.entityA1 },
          query: {},
        }),
      );
      return {
        open: conflicts.map(({ id }) => id),
        decided: new Set(
          await testDb
            .select({
              id: sharepointSyncConflicts.id,
              status: sharepointSyncConflicts.status,
              resolution: sharepointSyncConflicts.resolution,
            })
            .from(sharepointSyncConflicts),
        ),
        versions: new Set(
          await testDb
            .select({ id: entityVersions.id })
            .from(entityVersions)
            .where(eq(entityVersions.entityId, ids.entityA1)),
        ),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.ENTITY),
      };
    };
    const versions = new Set(
      [ids.entityVersionA1, conflict.localVersionId, other.localVersionId].map(
        (id) => ({ id }),
      ),
    );
    const open = {
      status: SHAREPOINT_SYNC_CONFLICT_STATUS.open,
      resolution: null,
    };
    const closed = {
      status: SHAREPOINT_SYNC_CONFLICT_STATUS.resolved,
      resolution: SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
    };
    const answer = (
      result: (typeof SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT)[keyof typeof SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT],
    ) => ({
      result,
      conflict: {
        ...conflict,
        ...closed,
        reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged,
        remoteVersionId: null,
        filePropertyId: null,
        userId: people.lawyer.userId,
        decisions: [],
      },
      keptDocument: null,
    });
    await withTestConfig(env, async ({ setConfig }) => {
      setConfig("FEATURE_SHAREPOINT", true);
      setConfig("FEATURE_SHAREPOINT_SYNC", true);
      await expectRefusals(resolveConflict, read, [
        { input: input("intern"), refusal: FORBIDDEN },
        { input: input("stranger"), refusal: NOT_FOUND },
      ]);
      await verify({
        read,
        before: {
          open: [other.id, conflict.id],
          decided: new Set([
            { id: conflict.id, ...open },
            { id: other.id, ...open },
          ]),
          versions,
          events: new Set(),
        },
        refused: input("lawyer", SHAREPOINT_SYNC_CONFLICT_DECISION.compared),
        refusal: {
          code: 409,
          response: {
            code: SHAREPOINT_REFUSAL_CODE.conflictAwaitingPull,
            message:
              "SharePoint's file is not a version of the document yet, so there is nothing to compare",
            hint: "Keep both with resolution kept_both or close the conflict with resolution dismissed now; or compare once the next check brings SharePoint's file in.",
          },
        },
        retry: input("lawyer"),
        success: answer(SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.resolved),
        after: {
          open: [other.id],
          decided: new Set([
            { id: conflict.id, ...closed },
            { id: other.id, ...open },
          ]),
          versions,
          events: new Set([
            {
              userId: people.lawyer.userId,
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
              resourceId: ids.entityA1,
            },
          ]),
        },
      });
      await expectNoChange(resolveConflict, read, {
        input: input("owner"),
        value: answer(SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.alreadyResolved),
      });
    });
  },
);
