import type getMessages from "@/api/handlers/chat/messages/list";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// Test handler contexts require every collaborator choice.
// @ts-expect-error audit choice is required
createTestHandlerContext({ safeDb: NO_DB, scopedDb: NO_DB });
// @ts-expect-error safeDb choice is required
createTestHandlerContext({ audit: NO_AUDIT, scopedDb: NO_DB });
// @ts-expect-error scopedDb choice is required
createTestHandlerContext({ audit: NO_AUDIT, safeDb: NO_DB });
// @ts-expect-error collaborator choices cannot all be omitted
createTestHandlerContext();
createTestHandlerContext({
  audit: NO_AUDIT,
  safeDb: NO_DB,
  scopedDb: NO_DB,
  // @ts-expect-error the direct recorder is derived from the audit choice
  recordAuditEvent: auditRecorderDouble(),
});

// Raw fixture casts cannot erase a handler's scope contract.
declare const request: Request;
type Invocation = Parameters<typeof getMessages.handler>[0];
const withoutRoute = { request };
// @ts-expect-error Raw handler fixtures must supply a declared route.
asTestRaw<Invocation>(withoutRoute);
// @ts-expect-error Raw handler fixtures must supply their request too.
asTestRaw<Invocation>({ route: "/v1/chat/threads/:threadId/messages" });
asTestRaw<Invocation>({
  request,
  route: "/v1/chat/threads/:threadId/messages",
});
// @ts-expect-error A never target cannot forge a handler context either.
asTestRaw<never>({});
const generated = createTestHandlerContext<Record<string, unknown>>({
  audit: NO_AUDIT,
  safeDb: NO_DB,
  scopedDb: NO_DB,
});
({
  request: generated.request,
  route: generated.route,
}) satisfies SafeHandlerLogContext;
const invoke = (_context: Invocation) => undefined;
// @ts-expect-error Contextual inference cannot bypass the scope requirement.
invoke(asTestRaw(withoutRoute));
