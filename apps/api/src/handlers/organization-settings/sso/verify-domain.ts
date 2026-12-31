import { Result } from "better-result";
import * as v from "valibot";

import { readOrgSsoDomain, recordOrgSsoDomainCheck } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { verifyDomainTxtRecord } from "@/api/lib/auth/sso-domain-verify";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { mapSsoDomainDnsError, mapSsoManagementError } from "./sso-error-map";
import { ssoDomainParam } from "./sso-params";

const paramsSchema = v.strictObject({
  domainId: ssoDomainParam,
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
  params: paramsSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization; a unique index keeps a verified domain to one organization.",
  },
} satisfies HandlerConfig;

const verifyOrganizationSsoDomainHandler = createSafeRootHandler(
  config,
  async function* ({ session, params, recordAuditEvent }) {
    const record = await readOrgSsoDomain({
      organizationId: session.activeOrganizationId,
      domainId: params.domainId,
    });
    if (record === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "domain_not_found",
          message: "Domain not found",
        }),
      );
    }

    const dnsResult = await verifyDomainTxtRecord({
      domain: record.domain,
      expectedToken: record.verificationToken,
    });
    if (dnsResult.isErr()) {
      return Result.err(mapSsoDomainDnsError(dnsResult.error));
    }

    const verified = dnsResult.value.status === "verified";
    const updated = yield* Result.await(
      recordOrgSsoDomainCheck({
        organizationId: session.activeOrganizationId,
        domainId: record.id,
        verified,
        checkedAt: new Date(),
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapSsoManagementError)),
    );

    return Result.ok({ domain: updated, verified });
  },
);

export default verifyOrganizationSsoDomainHandler;
