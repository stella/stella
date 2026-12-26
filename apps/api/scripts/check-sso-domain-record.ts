import { panic } from "better-result";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { readOrgSsoDomain, recordOrgSsoDomainCheck } from "@/api/db/root";
import { verifyDomainTxtRecord } from "@/api/lib/auth/sso-domain-verify";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { requireLocalDevOpen } from "@/api/runtime-mode";

// Checks a domain of a local stack against one TXT record, as if its owner
// had published exactly that record. No public DNS server can answer for a
// journey's domain.
//
// Usage: bun scripts/check-sso-domain-record.ts
//   <organization id> <domain id> <record name> <record value>
requireLocalDevOpen("Checking a domain record");

await runScriptWithErrorOutput(async () => {
  const [organization, domainId, recordName, recordValue] =
    process.argv.slice(2);
  if (!organization || !domainId || !recordName || !recordValue) {
    panic("Name the organization, the domain and the record");
  }
  const organizationId = brandPersistedOrganizationId(organization);
  const domain =
    (await readOrgSsoDomain({ organizationId, domainId })) ??
    panic("The organization has no such domain");
  const outcome = (
    await verifyDomainTxtRecord({
      domain: domain.domain,
      expectedToken: domain.verificationToken,
      resolveTxt: async (hostname) =>
        await Promise.resolve(hostname === recordName ? [[recordValue]] : []),
    })
  ).unwrap("Checking the given TXT record failed");
  const verified = outcome.status === "verified";
  (
    await recordOrgSsoDomainCheck({
      organizationId,
      domainId,
      verified,
      checkedAt: new Date(),
      // A local stack's check, made by no signed-in person.
      recordAuditEvent: async () => await Promise.resolve(),
    })
  ).unwrap("Recording the domain check failed");
  process.stdout.write(`${outcome.status}\n`);
});
// Open database connections would keep the process alive.
process.exit();
