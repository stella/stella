import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { mapInfoSoudResult } from "@/api/lib/infosoud/result";

import {
  getInfoSoudClient,
  infosoudLookupBodySchema,
  toInfoSoudLookupError,
} from "./infosoud-common";

const config = {
  effect: "unverified",
  contract: "patch",
  body: infosoudLookupBodySchema,
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "native_tool_ui" },
  access: "read",
} satisfies WorkspaceHandlerConfig;

const infosoudLookup = createSafeHandler(
  config,
  async function* ({ body, request }) {
    const result = yield* Result.await(
      Result.tryPromise({
        try: async () => {
          const client = getInfoSoudClient();
          const lookupResult = await client.searchCaseWithHearings({
            courtCode: body.courtCode,
            signal: request.signal,
            spisZn: body.spisZn,
          });

          return mapInfoSoudResult({
            lookupResult,
            selectedCourtCode: body.courtCode,
          });
        },
        catch: toInfoSoudLookupError,
      }),
    );

    return Result.ok(result);
  },
);

export default infosoudLookup;
