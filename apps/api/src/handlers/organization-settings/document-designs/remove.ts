import { Result } from "better-result";
import * as v from "valibot";

import { designId } from "@stll/api-contract/document-design";

import { resultTx } from "@/api/db/safe-db";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";

import { letterheadUpdates } from "../letterhead/common";
import { changeDesigns } from "./storage";

export default createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    description: "Remove a saved design or an unused named letterhead.",
    permissions: { organizationSettings: ["update"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["organizationSettings"],
    },
    realtime: letterheadUpdates,
    mcp: { type: "internal", reason: "native_tool_ui" },
    body: v.strictObject({
      type: v.picklist(["design", "letterhead"]),
      id: designId,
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
            change: { type: "remove", item: body },
          }),
      ),
    );
    return Result.ok(result);
  },
);
