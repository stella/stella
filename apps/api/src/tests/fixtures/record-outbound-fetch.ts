import { writeSync } from "node:fs";

import { installTestFetch } from "@/api/tests/helpers/test-fetch";

const STDERR = 2;

/**
 * Preload for a script under test: reports each request on stderr and sends
 * none. The write is synchronous, so an exit right after keeps it.
 */
const recordFetch = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  writeSync(STDERR, `outbound request: ${url}\n`);
  return await Promise.resolve(new Response(null, { status: 404 }));
};

installTestFetch(Object.assign(recordFetch, { preconnect: globalThis.fetch.preconnect }));
