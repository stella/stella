import { Result } from "better-result";

import type { SbirkaSend } from "@/api/lib/business-registries/sbirka-access";

/** Send a register request through the process fetch a test replay installs. */
export const sbirkaGlobalFetch: SbirkaSend = async (request, signal) => {
  const response = await fetch(request.url, { signal, redirect: "manual" });
  return Result.ok({
    status: response.status,
    headers: response.headers,
    body: new Uint8Array(await response.arrayBuffer()),
  });
};
