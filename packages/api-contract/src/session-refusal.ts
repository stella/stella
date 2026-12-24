/**
 * On an answer that refused a request for its session before anything ran, and
 * on a session read whose session is no longer stored. A client whose session
 * was replaced meanwhile may send the same request again.
 */
export const SESSION_REFUSED_HEADER = "x-stella-session-refused";
export const SESSION_REFUSED = "1";
