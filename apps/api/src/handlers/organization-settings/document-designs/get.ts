import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { requireInternalMember } from "@/api/lib/docx-authoring/letterhead-access";

import { readDesigns } from "./storage";

export default createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    access: "read",
    description:
      "List organization document designs and available letterhead names without file contents.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    mcp: { type: "internal", reason: "native_tool_ui" },
  },
  async function* ({ safeDb, session, memberRole }) {
    yield* requireInternalMember(memberRole);
    const catalog = yield* Result.await(
      safeDb(async (tx) => await readDesigns(tx, session.activeOrganizationId)),
    );
    return Result.ok(yield* catalog);
  },
);
