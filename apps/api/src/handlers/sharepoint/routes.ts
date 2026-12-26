import listSharepointConflicts from "@/api/handlers/sharepoint/conflicts/list";
import resolveSharepointConflict from "@/api/handlers/sharepoint/conflicts/resolve";
import connectSharepoint from "@/api/handlers/sharepoint/connect";
import disconnectSharepoint from "@/api/handlers/sharepoint/disconnect";
import listSharepointDriveItems from "@/api/handlers/sharepoint/drives/items/list";
import listSharepointDrives from "@/api/handlers/sharepoint/drives/list";
import importSharepointFiles from "@/api/handlers/sharepoint/imports/create";
import createSharepointLink from "@/api/handlers/sharepoint/links/create";
import deleteSharepointLink from "@/api/handlers/sharepoint/links/delete";
import getSharepointLink from "@/api/handlers/sharepoint/links/get";
import pushSharepointLink from "@/api/handlers/sharepoint/links/push";
import syncSharepointLink from "@/api/handlers/sharepoint/links/sync";
import updateSharepointLink from "@/api/handlers/sharepoint/links/update";
import sharepointOAuthCallback from "@/api/handlers/sharepoint/oauth-callback";
import listSharepointMatterReaders from "@/api/handlers/sharepoint/readers/list";
import setSharepointAccessPolicy from "@/api/handlers/sharepoint/set-access-policy";
import setSharepointCapabilities from "@/api/handlers/sharepoint/set-capabilities";
import setSharepointEnablement from "@/api/handlers/sharepoint/set-enablement";
import listSharepointSites from "@/api/handlers/sharepoint/sites/list";
import sharepointConnectionStatus from "@/api/handlers/sharepoint/status";
import getSharepointWriteRun from "@/api/handlers/sharepoint/write-runs/get";
import { mount, routes } from "@/api/http/route";

export const sharepointRoute = mount(
  [
    routes({
      "/oauth/callback": { GET: sharepointOAuthCallback },
      "/enablement": { PUT: setSharepointEnablement },
      "/connect": { POST: connectSharepoint },
      "/connection": {
        GET: sharepointConnectionStatus,
        DELETE: disconnectSharepoint,
      },
    }),
    // Capability policy, browsing, import and links answer as an absent
    // route while the deployment flag is off; each handler still checks the
    // organization's opt-in. `/enablement` stays the always-available
    // whole-org kill.
    routes(
      {
        "/capabilities": { PUT: setSharepointCapabilities },
        "/access-policy": { PUT: setSharepointAccessPolicy },
        "/sites": { GET: listSharepointSites },
        "/drives": { GET: listSharepointDrives },
        "/drives/:driveId/items/:itemId/children": {
          GET: listSharepointDriveItems,
        },
        "/imports/:workspaceId": { POST: importSharepointFiles },
        "/readers/:workspaceId": { GET: listSharepointMatterReaders },
        // Making a link synced, saving a document as a new file, pulling a
        // file and pushing to it also need FEATURE_SHAREPOINT_SYNC, which
        // those handlers check themselves so the capability path refuses the
        // same way.
        "/links/:workspaceId/:entityId": {
          GET: getSharepointLink,
          POST: createSharepointLink,
          PATCH: updateSharepointLink,
          DELETE: deleteSharepointLink,
        },
        "/links/:workspaceId/:entityId/sync": { POST: syncSharepointLink },
        "/links/:workspaceId/:entityId/push": { POST: pushSharepointLink },
        "/write-runs/:workspaceId/:runId": { GET: getSharepointWriteRun },
        "/conflicts/:workspaceId/:entityId": { GET: listSharepointConflicts },
        "/conflicts/:workspaceId/:entityId/:conflictId/resolve": {
          POST: resolveSharepointConflict,
        },
      },
      { deployment: { type: "flag", flag: "FEATURE_SHAREPOINT" } },
    ),
  ],
  { prefix: "/sharepoint" },
);
