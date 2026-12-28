/**
 * What a route declares (`staticData.appFrame`) about the frame around it;
 * the nearest declaration from the leaf up wins.
 *
 * - `auth`: the sign-in frame.
 * - `none`: the page is one of its own, and draws its main landmark in every
 *   state.
 * - `shell`: the layout draws the workspace shell, which has the main landmark.
 * - `member`: signed-in pages.
 * - `knowledge`: pages that depend on who is visiting, so the server sends
 *   only their loading view.
 * - `published`: Knowledge pages that show the same to every visitor. The
 *   server sends them in full. A route may declare it only if nothing its
 *   server render shows depends on the session.
 */
export const APP_FRAME_SCOPE = {
  auth: "auth",
  none: "none",
  shell: "shell",
  member: "member",
  knowledge: "knowledge",
  published: "published",
} as const;

export type AppFrameScope =
  (typeof APP_FRAME_SCOPE)[keyof typeof APP_FRAME_SCOPE];

export const PROVIDER_SCOPE = {
  auth: "auth",
  ai: "ai",
  composer: "composer",
} as const;
export type ProviderScope =
  (typeof PROVIDER_SCOPE)[keyof typeof PROVIDER_SCOPE];
export const MEMBER_PROVIDER_SCOPES = Object.values(PROVIDER_SCOPE);

export const matchedAppFrameScope = (
  matches: readonly { staticData: { appFrame?: AppFrameScope } }[],
): AppFrameScope => {
  for (const {
    staticData: { appFrame },
  } of matches.toReversed()) {
    if (appFrame !== undefined) {
      return appFrame;
    }
  }
  return APP_FRAME_SCOPE.none;
};
