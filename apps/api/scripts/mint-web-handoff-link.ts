import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { MCP_DEFAULT_RESOURCE_SCOPES } from "@stll/api-contract/mcp";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { oauthClient, oauthConsent, user } from "@/api/db/auth-schema";
import { getWebHandoffService } from "@/api/lib/auth/mcp-web-handoff-service";
import { createSafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { openMaintenanceDb } from "@/api/lib/db/maintenance-db";
import { getAppBaseUrl } from "@/api/lib/mcp-connectors/app-urls";
import { requireLocalDevOpen } from "@/api/runtime-mode";

// Prints a sign-in link to one page, as an assistant hands it to its person,
// for a journey that opens it. Only a client whose published document is
// approved may hold every scope such a link needs, and a local stack has none,
// so this stores the client and the person's consent. The API's own service
// makes the link.
//
// Usage: bun scripts/mint-web-handoff-link.ts <email> <organization id> <path>
requireLocalDevOpen("Making a sign-in link");

await runScriptWithErrorOutput(async () => {
  const [email, organizationId, path] = process.argv.slice(2);
  if (!email || !organizationId || !path) {
    panic("Name the person, their organization and the page");
  }
  const clientId = Bun.randomUUIDv7();
  const scopes = [...MCP_DEFAULT_RESOURCE_SCOPES];
  const { userId } = await withAggregateTransaction(
    openMaintenanceDb({ readOnly: false }),
    async (tx) => {
      const [person] = await tx
        .select({ userId: user.id })
        .from(user)
        .where(eq(user.email, email));
      if (person === undefined) {
        panic("Nobody has this email");
      }
      await tx.insert(oauthClient).values({
        id: createSafeId<"mcpOAuthClient">(),
        clientId,
        registrationOrigin: "managed",
        name: "Journey assistant",
        redirectUris: [],
        scopes,
      });
      await tx.insert(oauthConsent).values({
        id: Bun.randomUUIDv7(),
        clientId,
        userId: person.userId,
        referenceId: organizationId,
        scopes,
      });
      return person;
    },
  );
  const code = await getWebHandoffService().mint(
    {
      credentialType: "oauth",
      grantedScopes: scopes,
      clientId,
      userId,
      organizationId,
    },
    [path],
    "click",
  );
  if (code === null) {
    panic("The service made no link");
  }
  process.stdout.write(`${getAppBaseUrl()}${path}#sh=${code}\n`);
});
// Open connections would keep the process alive.
process.exit();
