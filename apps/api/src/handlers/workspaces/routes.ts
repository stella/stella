import { Result } from "better-result";
import * as v from "valibot";

import createWorkspaceAnonymizationAllowlistEntry from "@/api/handlers/workspaces/anonymization-allowlist/create";
import deleteWorkspaceAnonymizationAllowlistEntry from "@/api/handlers/workspaces/anonymization-allowlist/delete";
import readWorkspaceAnonymizationAllowlist from "@/api/handlers/workspaces/anonymization-allowlist/list";
import createWorkspaceAnonymizationTerms from "@/api/handlers/workspaces/anonymization-terms/create";
import deleteWorkspaceAnonymizationTerm from "@/api/handlers/workspaces/anonymization-terms/delete";
import readWorkspaceAnonymizationTerms from "@/api/handlers/workspaces/anonymization-terms/list";
import archiveWorkspace from "@/api/handlers/workspaces/archive";
import cellRetry from "@/api/handlers/workspaces/cells/retry";
import cellsTranslate from "@/api/handlers/workspaces/cells/translate";
import createWorkspaceContact from "@/api/handlers/workspaces/contacts/create";
import deleteWorkspaceContact from "@/api/handlers/workspaces/contacts/delete";
import readWorkspaceContacts from "@/api/handlers/workspaces/contacts/list";
import createMatterInboundAddress from "@/api/handlers/workspaces/correspondence/address/create";
import deleteMatterInboundAddress from "@/api/handlers/workspaces/correspondence/address/delete";
import getMatterInboundAddress from "@/api/handlers/workspaces/correspondence/address/get";
import listCorrespondenceDrops from "@/api/handlers/workspaces/correspondence/drops/list";
import getCorrespondence from "@/api/handlers/workspaces/correspondence/get";
import listCorrespondence from "@/api/handlers/workspaces/correspondence/list";
import updateCorrespondence from "@/api/handlers/workspaces/correspondence/update";
import countOverviewActivityExport from "@/api/handlers/workspaces/count-overview-activity";
import createWorkspaces from "@/api/handlers/workspaces/create";
import confirmMatterDeadline from "@/api/handlers/workspaces/deadlines/confirmations/create";
import createMatterDeadline from "@/api/handlers/workspaces/deadlines/create";
import dismissMatterDeadline from "@/api/handlers/workspaces/deadlines/dismissals/create";
import readMatterDeadlines from "@/api/handlers/workspaces/deadlines/list";
import previewMatterDeadline from "@/api/handlers/workspaces/deadlines/preview";
import deleteWorkspace from "@/api/handlers/workspaces/delete";
import duplicateWorkspace from "@/api/handlers/workspaces/duplicate";
import exportOverviewActivity from "@/api/handlers/workspaces/export-overview-activity";
import generateBoundingBoxes from "@/api/handlers/workspaces/generate-bounding-boxes";
import readWorkspace from "@/api/handlers/workspaces/get";
import infosoudCourts from "@/api/handlers/workspaces/infosoud-courts";
import infosoudImportAgenda from "@/api/handlers/workspaces/infosoud-import-agenda";
import infosoudLookup from "@/api/handlers/workspaces/infosoud-lookup";
import readJustifications from "@/api/handlers/workspaces/justifications/list";
import placeMatterLegalHold from "@/api/handlers/workspaces/legal-holds/place";
import releaseMatterLegalHold from "@/api/handlers/workspaces/legal-holds/release";
import readWorkspaces from "@/api/handlers/workspaces/list";
import readMatterNumbering from "@/api/handlers/workspaces/matter-numbering/get";
import listWorkspaceMemberCandidates from "@/api/handlers/workspaces/member-candidates/list";
import listWorkspaceMemberPreviews from "@/api/handlers/workspaces/member-previews/list";
import addWorkspaceMember from "@/api/handlers/workspaces/members/add";
import readWorkspaceMembers from "@/api/handlers/workspaces/members/list";
import removeWorkspaceMember from "@/api/handlers/workspaces/members/remove";
import readActiveWorkspace from "@/api/handlers/workspaces/read-active";
import readWorkspaceActivity from "@/api/handlers/workspaces/read-activity";
import readWorkspaceNavigation from "@/api/handlers/workspaces/read-navigation";
import { readOverviewHandler } from "@/api/handlers/workspaces/read-overview";
import readOverviewActivity from "@/api/handlers/workspaces/read-overview-activity";
import readOverviewActivityActors from "@/api/handlers/workspaces/read-overview-activity-actors";
import readSearchPreview from "@/api/handlers/workspaces/search-preview/get";
import unarchiveWorkspace from "@/api/handlers/workspaces/unarchive";
import updateWorkspace from "@/api/handlers/workspaces/update";
import updateActiveWorkspace from "@/api/handlers/workspaces/update-active";
import readVocabulary from "@/api/handlers/workspaces/vocabulary/get";
import readWorkflow from "@/api/handlers/workspaces/workflow/get";
import workflowStart from "@/api/handlers/workspaces/workflow/start";
import workflowTargetCount from "@/api/handlers/workspaces/workflow/targets/count";
import { mount, routes } from "@/api/http/route";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";
import { MATTER_DEADLINES_FEATURE_ID } from "@/api/lib/feature-access/registry";

const readOverview = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "covered", by: "list_matters" },
    query: v.object({}),
  } satisfies WorkspaceHandlerConfig,
  async function* ({ safeDb, workspaceId }) {
    const response = yield* Result.await(
      readOverviewHandler({
        workspaceId,
        safeDb,
      }),
    );

    return Result.ok(response);
  },
);

export const workspacesRoute = mount(
  [
    routes({
      "/": { GET: readWorkspaces, PUT: createWorkspaces },
      "/matter-numbering": { GET: readMatterNumbering },
      "/member-candidates": { GET: listWorkspaceMemberCandidates },
      "/member-previews": { GET: listWorkspaceMemberPreviews },
      "/navigation": { GET: readWorkspaceNavigation },
      "/active": { GET: readActiveWorkspace },
    }),
    routes(
      {
        "/": {
          GET: readWorkspace,
          POST: updateWorkspace,
          DELETE: deleteWorkspace,
        },
        "/legal-holds": { POST: placeMatterLegalHold },
        "/legal-holds/:holdId/release": { POST: releaseMatterLegalHold },
        "/vocabulary": { GET: readVocabulary },
        "/workflow": { GET: readWorkflow },
        "/workflow/start": { POST: workflowStart },
        "/workflow/target-count": { POST: workflowTargetCount },
        "/cell-retry": { POST: cellRetry },
        "/cells/translate": { POST: cellsTranslate },
        "/justifications/query": { POST: readJustifications },
        "/bounding-boxes": { POST: generateBoundingBoxes },
        "/infosoud/courts": { GET: infosoudCourts },
        "/infosoud/lookup": { POST: infosoudLookup },
        "/infosoud/import-agenda": { POST: infosoudImportAgenda },
        "/activity": { GET: readWorkspaceActivity },
        "/overview": { GET: readOverview },
        "/search-preview": { GET: readSearchPreview },
        "/correspondence/drops": { GET: listCorrespondenceDrops },
        "/overview/activity": { GET: readOverviewActivity },
        "/overview/activity/actors": { GET: readOverviewActivityActors },
        "/overview/activity/export": { GET: exportOverviewActivity },
        "/overview/activity/export/count": {
          GET: countOverviewActivityExport,
        },
        "/duplicate": { POST: duplicateWorkspace },
        "/active": { POST: updateActiveWorkspace },
        "/archive": { POST: archiveWorkspace },
        "/contacts": {
          GET: readWorkspaceContacts,
          PUT: createWorkspaceContact,
        },
        "/contacts/:workspaceContactId": { DELETE: deleteWorkspaceContact },
        "/anonymization-terms": {
          GET: readWorkspaceAnonymizationTerms,
          PUT: createWorkspaceAnonymizationTerms,
        },
        "/anonymization-terms/:entryId": {
          DELETE: deleteWorkspaceAnonymizationTerm,
        },
        "/anonymization-allowlist": {
          GET: readWorkspaceAnonymizationAllowlist,
          PUT: createWorkspaceAnonymizationAllowlistEntry,
        },
        "/anonymization-allowlist/:entryId": {
          DELETE: deleteWorkspaceAnonymizationAllowlistEntry,
        },
        "/correspondence": { GET: listCorrespondence },
        "/correspondence/address": {
          GET: getMatterInboundAddress,
          POST: createMatterInboundAddress,
          DELETE: deleteMatterInboundAddress,
        },
        "/correspondence/:correspondenceId": {
          GET: getCorrespondence,
          PATCH: updateCorrespondence,
        },
        "/members": { GET: readWorkspaceMembers, PUT: addWorkspaceMember },
        "/members/:userId": { DELETE: removeWorkspaceMember },
      },
      { prefix: "/:workspaceId" },
    ),
    routes({
      "/:workspaceId/unarchive": { POST: unarchiveWorkspace },
    }),
    routes(
      {
        "/": { GET: readMatterDeadlines, POST: createMatterDeadline },
        "/preview": { POST: previewMatterDeadline },
        "/:deadlineId/confirmations": { POST: confirmMatterDeadline },
        "/:deadlineId/dismissals": { POST: dismissMatterDeadline },
      },
      {
        prefix: "/:workspaceId/deadlines",
        deployment: { type: "flag", flag: "FEATURE_MATTER_DEADLINES" },
        middleware: [featureAccessGate(MATTER_DEADLINES_FEATURE_ID)],
      },
    ),
  ],
  { prefix: "/workspaces" },
);
