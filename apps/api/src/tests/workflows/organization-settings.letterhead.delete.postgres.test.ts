import { deepStrictEqual, notStrictEqual, ok } from "node:assert";

import remove from "@/api/handlers/organization-settings/letterhead/delete";
import update from "@/api/handlers/organization-settings/letterhead/update";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  donor,
  initialHeader,
  letterheadWorkflow,
} from "@/api/tests/helpers/letterhead-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "only an administrator can clear the current letterhead and a stale removal cannot clear its replacement",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (fixture) => {
      const { settings, read, status, upload, initial, content } =
        letterheadWorkflow(fixture);
      const file = await donor(initialHeader);
      deepStrictEqual(await update.handler(upload(file, await initial())), {
        configured: true,
      });
      const { revision } = await status();
      const request = (role: "owner" | "member") =>
        createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
          ...settings("DELETE"),
          memberRole: sessionMemberRole(role),
          body: { revision },
        });
      await verify({
        read,
        before: { headers: [initialHeader], writes: 1 },
        refused: request("member"),
        refusal: {
          code: 403,
          response: { code: "forbidden", message: "Forbidden" },
        },
        retry: () => request("owner"),
        success: { configured: false },
        after: { headers: [], writes: 2 },
        replay: {
          code: 409,
          response: {
            code: "version_conflict",
            message:
              "The letterhead changed or was already removed. Reload the current setting.",
          },
        },
      });
      const cleared = await status();
      notStrictEqual(cleared.revision, revision);
      notStrictEqual(cleared.revision, "none");
      deepStrictEqual(await content(cleared.revision), { docxBase64: null });
      deepStrictEqual(await update.handler(upload(file, cleared.revision)), {
        configured: true,
      });
      const stale = await remove.handler(request("owner"));
      ok("code" in stale && stale.code === 409);
      deepStrictEqual(await read(), { headers: [initialHeader], writes: 3 });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
