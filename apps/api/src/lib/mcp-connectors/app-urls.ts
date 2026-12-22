/**
 * Links back into the web app.
 *
 * The deployment's frontend origin lives in one place so a link an API
 * response hands a person or an agent points at the same app as every other
 * one, on a self-hosted deployment as much as on the hosted one. It sits next
 * to the connector/native-tool catalogue metadata because the catalogue entry
 * page is what these links mostly name, and because the flat
 * `apps/api/src/lib` bucket only shrinks.
 */

import { env } from "@/api/env";
import type { SafeId } from "@/api/lib/branded-types";

/** The deployment's frontend origin, without a trailing slash. */
export const getAppBaseUrl = () => env.FRONTEND_URL.replace(/\/$/u, "");

/** The origins this deployment's own pages are served from. */
export const getAppOrigins = (): ReadonlySet<string> =>
  new Set([new URL(getAppBaseUrl()).origin]);

type BuildDocumentUrlOptions = {
  entityId: string;
  fieldId: string;
  workspaceId: SafeId<"workspace">;
};

export const buildDocumentUrl = ({
  entityId,
  fieldId,
  workspaceId,
}: BuildDocumentUrlOptions) =>
  `${getAppBaseUrl()}/workspaces/${workspaceId}/all/pdf?entity=${encodeURIComponent(entityId)}&field=${encodeURIComponent(fieldId)}`;
