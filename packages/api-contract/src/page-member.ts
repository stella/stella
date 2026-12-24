/**
 * The member a browser page was opened for. All tabs share one session, so the
 * organization open in it can change under a page that still shows the one
 * before. The page names its member with each request; the server refuses one
 * whose session has moved on, before anything runs. A request that names
 * nobody is judged by its session alone.
 */
export const PAGE_USER_HEADER = "x-stella-page-user";
export const PAGE_ORGANIZATION_HEADER = "x-stella-page-organization";

/**
 * The refusal, with status 412, of a request whose page shows another member
 * than the session. A status of its own: many callers read 409 as a conflict
 * over what they were saving.
 */
export const PAGE_MEMBER_CHANGED_CODE = "page_member_changed" as const;

/**
 * The auth endpoints that open another organization or end the session. The
 * page that calls one goes with it, so they run whatever organization it shows.
 */
export const PAGE_MOVE_ENDPOINTS = [
  "/organization/accept-invitation",
  "/organization/create",
  "/organization/set-active",
  "/sign-out",
] as const;

/** What a page shows. A page outside any organization names none. */
export type PageMember = {
  readonly userId: string;
  readonly organizationId: string | null;
};
