/**
 * What a matter's access rules mean for files brought in from SharePoint.
 * SharePoint decides who can open a file there; once the file is a document
 * in a matter, the matter decides who can read it here. The organization
 * chooses whether bringing a file in asks the member to confirm who will be
 * able to read it:
 *
 * - `off`: nothing is asked.
 * - `warn`: importing files, or starting to keep a document up to date with
 *   its file, needs the member's confirmation whenever anyone besides them
 *   can open the matter.
 */
export const SHAREPOINT_ACCESS_POLICIES = ["off", "warn"] as const;

export type SharepointAccessPolicy =
  (typeof SHAREPOINT_ACCESS_POLICIES)[number];

export const SHAREPOINT_ACCESS_POLICY = {
  off: "off",
  warn: "warn",
} as const satisfies Record<string, SharepointAccessPolicy>;

/** What an organization without a stored choice gets. */
export const DEFAULT_SHAREPOINT_ACCESS_POLICY = SHAREPOINT_ACCESS_POLICY.off;

/**
 * A file was brought in, or a document started following its file, without
 * the confirmation the organization asks for. Nothing was written.
 */
export const SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE =
  "sharepoint_access_warning_unconfirmed";
