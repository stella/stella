/**
 * On an answer that refused a request for its session before anything ran, and
 * on a session read whose session is no longer stored. A client whose session
 * was replaced meanwhile may send the same request again.
 */
export const SESSION_REFUSED_HEADER = "x-stella-session-refused";
export const SESSION_REFUSED = "1";

/**
 * The same header on a refusal under `PAGE_MEMBER_CHANGED_CODE`. It stands:
 * the request belongs to a page the session has left, so it is not sent again.
 */
export const SESSION_REFUSED_FOR_PAGE = "page-member";
/** The same on a route that only reads, whatever its method: nothing was to be saved. */
export const SESSION_REFUSED_FOR_PAGE_READ = "page-member-read";
