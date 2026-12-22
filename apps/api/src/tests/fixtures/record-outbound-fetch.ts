import { panic } from "better-result";
import { appendFileSync } from "node:fs";

import { installTestFetch } from "@/api/tests/helpers/test-fetch";

/** Preload for a script under test: records each request and sends none. */
const logPath =
  process.env["OUTBOUND_FETCH_LOG"] ?? panic("OUTBOUND_FETCH_LOG is required");

const recordFetch = async (
  input: Parameters<typeof fetch>[0],
): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  appendFileSync(logPath, `${url}\n`);
  return await Promise.resolve(new Response(null, { status: 404 }));
};

installTestFetch(
  Object.assign(recordFetch, { preconnect: globalThis.fetch.preconnect }),
);
