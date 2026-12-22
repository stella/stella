const CLIENT_ERROR_STATUS = 400;
const REQUEST_TIMEOUT_STATUS = 408;
const SERVER_ERROR_STATUS = 500;

/**
 * Whether a request that failed may still have done what it asked, by the
 * HTTP status it ended with: `undefined`, or a client's own marker below 100,
 * when no response came. The server says it did nothing only by refusing it
 * (4xx); a lost or unreadable response, a request that timed out on the way
 * (408), or a server that broke off says nothing either way.
 */
export const mayHaveReachedServer = (status: number | undefined): boolean =>
  status === undefined ||
  status < CLIENT_ERROR_STATUS ||
  status === REQUEST_TIMEOUT_STATUS ||
  status >= SERVER_ERROR_STATUS;
