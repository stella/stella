import { deepStrictEqual } from "node:assert";

import removeLogo from "@/api/handlers/seller-profiles/logo/delete";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSellerLogos } from "@/api/tests/helpers/seller-logo-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeLogo,
  "only an administrator can remove an issuer logo and retries preserve the other issuer and its object",
  async (verify, databaseUrl) => {
    await withSellerLogos(
      databaseUrl,
      async ({ target, other, profiles, context, read, userId, bucket }) => {
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof removeLogo.handler>[0]>({
            ...context("DELETE", role, {
              sellerProfileId: target.id,
              child: "/logo",
            }),
            params: { sellerProfileId: target.id },
          });
        const after = {
          profiles: new Set([
            { ...target, logoS3Key: null, logoFormat: null },
            other,
          ]),
          objects: new Set([`${bucket}/${other.logoS3Key}`]),
          events: [
            { action: AUDIT_ACTION.UPDATE, resourceId: target.id, userId },
          ],
        };
        await verify({
          read,
          before: {
            profiles: new Set(profiles),
            objects: new Set(
              profiles.map((issuer) => `${bucket}/${issuer.logoS3Key}`),
            ),
            events: [],
          },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: { removed: true },
          after,
        });
        deepStrictEqual(
          unwrapStatus(await removeLogo.handler(input("owner"))).value,
          { removed: false },
        );
        deepStrictEqual(await read(), after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
