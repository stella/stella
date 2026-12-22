import { Result } from "better-result";
import * as v from "valibot";

import {
  designName,
  designOptionsSchema,
} from "@stll/api-contract/document-design";

import { resultTx } from "@/api/db/safe-db";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";

import { letterheadUpdates } from "../letterhead/common";
import { changeDesigns } from "./storage";

export default createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Save document design choices for new documents in this organization.",
    permissions: { organizationSettings: ["update"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["organizationSettings"],
    },
    realtime: letterheadUpdates,
    mcp: { type: "internal", reason: "native_tool_ui" },
    body: v.strictObject({
      name: designName,
      options: designOptionsSchema,
      isDefault: v.boolean(),
    }),
  },
  async function* ({ body, safeDb, session, recordAuditEvent }) {
    const result = yield* Result.await(
      resultTx(
        safeDb,
        async (tx) =>
          await changeDesigns({
            tx,
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            change: { type: "save", ...body },
          }),
      ),
    );
    return Result.ok(result);
  },
);
