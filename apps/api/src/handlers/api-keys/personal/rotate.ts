import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { rotatePersonalApiKey } from "@/api/lib/machine-api-keys/personal-lifecycle";

import {
  personalApiKeyExpirySchema,
  personalApiKeyIdBodySchema,
} from "./schema";

// permissions-exempt: Members rotate only their own keys, bounded by their live role.
const config = {
  effect: "write",
  contract: "patch",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
  body: v.intersect([
    personalApiKeyIdBodySchema,
    v.object({ expiresInDays: personalApiKeyExpirySchema }),
  ]),
  aggregateMutation: {
    type: "independent",
    reason:
      "Rotates a single caller-owned personal API key row with no shared aggregate invariant.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ session, user, body, recordAuditEvent }) {
    const key = yield* Result.await(
      rotatePersonalApiKey({
        keyId: body.keyId,
        expiresInDays: body.expiresInDays,
        organizationId: session.activeOrganizationId,
        userId: user.id,
        sessionId: session.id,
        recordAuditEvent,
      }),
    );
    return Result.ok(key);
  },
);
