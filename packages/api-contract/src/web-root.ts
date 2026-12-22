/**
 * Where the web app's root `/` sends a signed-in visitor. The web server may
 * answer `/` with a redirect here, so a link that must arrive at a page (a
 * sign-in handoff bound to its path) names this path instead of the root.
 */
export const WEB_ROOT_SIGNED_IN_PATH = "/chat";

/** Anonymous probes need the rendered sign-in page because / can redirect before rendering. */
export const WEB_ROOT_SIGNED_OUT_PATH = "/auth";
