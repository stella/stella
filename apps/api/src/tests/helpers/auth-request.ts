// The constants module, not client-ip.ts: suites that build their own auth
// instance load no environment through this helper.
import { AUTH_CLIENT_ADDRESS_HEADER } from "@/api/lib/client-ip-config";

/** Anything that answers auth requests: `getAuth()` or a test's own instance. */
type AuthRequestHandler = {
  handler: (request: Request) => Promise<Response>;
};

const issued = new Set<string>();

/**
 * A client address no other request in the run is expected to share.
 *
 * The auth rate limits are keyed by client address, and suites running
 * against one rate-limit store share every bucket an address names. The
 * address is drawn from the IPv6 documentation prefix (RFC 3849); the auth
 * layer keys IPv6 addresses by their /64, so the random bits sit inside it.
 */
export const testClientAddress = (): string => {
  for (;;) {
    const [high = 0, low = 0] = crypto.getRandomValues(new Uint16Array(2));
    const address = `2001:db8:${high.toString(16)}:${low.toString(16)}::1`;
    if (!issued.has(address)) {
      issued.add(address);
      return address;
    }
  }
};

/**
 * Sends a request to an auth instance as the server does once it has
 * resolved the client: `server.ts` sets {@link AUTH_CLIENT_ADDRESS_HEADER},
 * the only address the auth layer and its rate limits read. A request
 * without one gets a fresh {@link testClientAddress}; a request that names
 * its address keeps it, for tests that hold one address on purpose.
 */
export const sendAuthRequest = async (
  auth: AuthRequestHandler,
  request: Request,
): Promise<Response> => {
  if (!request.headers.has(AUTH_CLIENT_ADDRESS_HEADER)) {
    request.headers.set(AUTH_CLIENT_ADDRESS_HEADER, testClientAddress());
  }
  return await auth.handler(request);
};
