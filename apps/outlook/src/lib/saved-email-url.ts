// Links into the stella web app. The document route
// (apps/web/src/routes/_protected.workspaces/$workspaceId/$viewId.document.tsx)
// needs both the entity and its file field; `all` is the matter's default view.

const DEFAULT_WORKSPACE_VIEW_ID = "all";

type BuildSavedEmailUrlOptions = {
  baseUrl: string;
  entityId: string;
  fieldId: string | null;
  workspaceId: string;
};

const matterPath = (workspaceId: string): string =>
  `/workspaces/${encodeURIComponent(workspaceId)}`;

/** The matter's own page. */
export const buildMatterUrl = ({
  baseUrl,
  workspaceId,
}: Pick<BuildSavedEmailUrlOptions, "baseUrl" | "workspaceId">): string =>
  new URL(matterPath(workspaceId), baseUrl).toString();

/** The filed email's document view, or the matter when the field is unknown. */
export const buildSavedEmailUrl = ({
  baseUrl,
  entityId,
  fieldId,
  workspaceId,
}: BuildSavedEmailUrlOptions): string => {
  if (fieldId === null) {
    return buildMatterUrl({ baseUrl, workspaceId });
  }
  const url = new URL(
    `${matterPath(workspaceId)}/${DEFAULT_WORKSPACE_VIEW_ID}/document`,
    baseUrl,
  );
  url.searchParams.set("entity", entityId);
  url.searchParams.set("field", fieldId);
  return url.toString();
};
